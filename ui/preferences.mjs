// Standalone, browser-compatible preferences & voice-memory confirmation UI.
// Mount via mountPreferences(root, callbacks) -> { update, setError, dispose }.
// Never accesses files or OS APIs directly; delegates all actions to callbacks.
import { lang as defaultLang } from './language.mjs'
import {
  MAX_APP_NOTES,
  MAX_GLOBAL_CHARS,
  MAX_GLOBAL_NOTES,
  MAX_NOTE_LEN,
  countGlobalChars,
  describePreferenceDisclosure,
  mentionsApprovalOverride,
  validateNoteText,
} from '../src/preference-intent.mjs'

const STYLE_ID = 'sd-preferences-style'
const COMPONENT_CSS = `
.sd-prefs {
  display: flex;
  flex-direction: column;
  gap: 10px;
  color: inherit;
  font-size: 13px;
  line-height: 1.45;
}
.sd-prefs-card {
  border: 1px solid var(--line, #dfe4eb);
  border-radius: 12px;
  background: var(--surface, #ffffff);
  padding: 10px 12px;
  box-shadow: var(--glass, 0 2px 7px rgba(23, 42, 71, 0.06));
}
.sd-prefs-proposal {
  border-color: var(--blue, #205de8);
  background: color-mix(in srgb, var(--blue, #205de8) 5%, var(--surface, #ffffff));
}
.sd-prefs-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.sd-prefs-title {
  font-weight: 600;
  font-size: 13px;
}
.sd-prefs-meta {
  font-size: 12px;
  color: var(--muted, #667388);
}
.sd-prefs-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 6px;
}
.sd-prefs-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: 999px;
  border: 1px solid var(--line, #dfe4eb);
  font-size: 12px;
  max-width: 100%;
  overflow-wrap: anywhere;
}
.sd-prefs-chip-tag {
  font-size: 11px;
  font-weight: 600;
  color: var(--blue, #205de8);
}
.sd-prefs-tabs {
  display: flex;
  gap: 6px;
  margin-bottom: 8px;
}
.sd-prefs-btn {
  padding: 4px 10px;
  border-radius: 8px;
  border: 1px solid var(--line, #dfe4eb);
  background: transparent;
  font-size: 12px;
  cursor: pointer;
}
.sd-prefs-btn[aria-selected="true"],
.sd-prefs-btn[aria-pressed="true"],
.sd-prefs-btn-primary {
  border-color: var(--blue, #205de8);
  color: var(--blue, #205de8);
  font-weight: 600;
}
.sd-prefs-btn-danger {
  color: #b42318;
  border-color: rgba(180, 35, 24, 0.35);
}
.sd-prefs-btn:focus-visible,
.sd-prefs-input:focus-visible,
.sd-prefs-select:focus-visible {
  outline: 2px solid var(--blue, #205de8);
  outline-offset: 2px;
}
.sd-prefs-input,
.sd-prefs-select {
  border: 1px solid var(--line, #dfe4eb);
  border-radius: 8px;
  padding: 5px 8px;
  background: var(--surface, #ffffff);
  font-size: 12px;
}
.sd-prefs-input {
  flex: 1 1 180px;
  min-width: 0;
}
.sd-prefs-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.sd-prefs-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 8px;
  border-radius: 8px;
  border: 1px solid var(--line, #dfe4eb);
}
.sd-prefs-item-text {
  flex: 1 1 auto;
  overflow-wrap: anywhere;
  user-select: text;
}
.sd-prefs-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.sd-prefs-notice {
  margin-top: 6px;
  padding: 6px 8px;
  border-radius: 8px;
  font-size: 12px;
  background: rgba(217, 119, 6, 0.1);
  color: #92400e;
}
.sd-prefs-error {
  padding: 6px 10px;
  border-radius: 8px;
  font-size: 12px;
  background: rgba(180, 35, 24, 0.1);
  color: #b42318;
}
@media (prefers-reduced-motion: reduce) {
  .sd-prefs, .sd-prefs * {
    transition: none !important;
    animation: none !important;
  }
}
`

function pickText(lang, en, zh) {
  return lang === 'zh' ? zh : en
}

function reasonLabel(reason, lang) {
  const zh = lang === 'zh'
  switch (reason) {
    case 'skipped-once':
      return zh ? '已选择「这次不用」' : 'Skipped for this request'
    case 'local-only':
      return zh ? '仅本地执行，不发往模型' : 'Local-only task; not sent to a model'
    case 'sharing-disabled':
      return zh ? '桌面共享已禁用' : 'Sharing is disabled'
    case 'app-excluded':
      return zh ? '当前应用在排除列表中' : 'Active app is excluded'
    case 'app-policy-unknown':
      return zh ? '应用共享策略未确认' : 'App sharing policy is unverified'
    case 'recipient-unconsented':
      return zh ? '当前模型接收方尚未同意' : 'Current model recipient is not consented'
    case 'no-recipient':
      return zh ? '未选择模型接收方' : 'No model recipient selected'
    case 'task-ineligible':
      return zh ? '当前任务类型不注入偏好' : 'Preferences are not injected for this task type'
    case 'corrupt':
      return zh ? '偏好文件损坏，本次已跳过' : 'Preferences file is corrupt; skipped'
    default:
      return zh ? '暂无将注入的偏好' : 'No preferences will be injected'
  }
}

export function buildPreferencesViewModel(state = {}, { lang = defaultLang } = {}) {
  const disclosure = describePreferenceDisclosure(state.binding)
  const appName = state.app?.name || disclosure.app || null
  const appNotes = Array.isArray(state.app?.notes) ? state.app.notes.slice() : []
  const globalNotes = Array.isArray(state.global) ? state.global.slice() : []
  const globalChars = typeof state.globalChars === 'number' ? state.globalChars : countGlobalChars(globalNotes)
  const appLimit = state.app?.limit ?? MAX_APP_NOTES
  const globalCountLimit = state.globalLimit?.count ?? MAX_GLOBAL_NOTES
  const globalCharLimit = state.globalLimit?.chars ?? MAX_GLOBAL_CHARS
  const skipOnce = Boolean(state.skipOnce || disclosure.skippedOnce)

  const recipientTarget = disclosure.recipientLabel || pickText(lang, 'selected model', '当前所选模型')
  const disclosureHeadline = disclosure.active
    ? pickText(
        lang,
        `Will send ${disclosure.notes.length} preference(s) to ${recipientTarget}`,
        `本次将向 ${recipientTarget} 发送 ${disclosure.notes.length} 条偏好`,
      )
    : pickText(
        lang,
        `Not sending preferences (${reasonLabel(disclosure.reason, lang)})`,
        `本次不发送偏好（${reasonLabel(disclosure.reason, lang)}）`,
      )

  const disclosureItems = [
    ...disclosure.appNotes.map((note) => ({ scope: 'app', tag: appName || pickText(lang, 'App', '应用'), note })),
    ...disclosure.globalNotes.map((note) => ({ scope: 'global', tag: pickText(lang, 'Global', '全局'), note })),
  ]

  return {
    lang,
    appName,
    appNotes,
    appLimit,
    globalNotes,
    globalChars,
    globalCountLimit,
    globalCharLimit,
    canUndo: Boolean(state.canUndo),
    undoSummary: state.undoSummary || '',
    corrupt: Boolean(state.corrupt || disclosure.corrupt),
    skipOnce,
    disclosure,
    disclosureHeadline,
    disclosureItems,
    precedenceNote: pickText(
      lang,
      'Current instruction takes priority · Preferences never change approvals',
      '当前指令优先 · 偏好不能改变审批',
    ),
    proposal: state.proposal || null,
  }
}

function ensureStyles(root) {
  const doc = root?.ownerDocument
  if (!doc || typeof doc.createElement !== 'function') return
  const host = typeof root.getRootNode === 'function' ? root.getRootNode() : doc
  const target = host && host !== doc && typeof host.append === 'function' ? host : doc.head || doc.documentElement
  if (!target) return
  if (typeof target.querySelector === 'function' && target.querySelector(`#${STYLE_ID}`)) return
  if (typeof doc.getElementById === 'function' && doc.getElementById(STYLE_ID)) return
  const style = doc.createElement('style')
  style.id = STYLE_ID
  style.textContent = COMPONENT_CSS
  target.append(style)
}

export function mountPreferences(root, callbacks = {}) {
  if (!root) throw Error('mountPreferences requires a root element')
  const doc = root.ownerDocument || globalThis.document
  if (!doc) throw Error('mountPreferences requires a document')
  ensureStyles(root)

  const lang = callbacks.lang || defaultLang
  const tr = (en, zh) => pickText(lang, en, zh)

  let currentState = {}
  let activeTab = 'app'
  let editing = null // { scope, index, value }
  let proposalDraft = { id: null, note: '', scope: 'global' }
  let errorMessage = ''
  let disposed = false
  let pending = false

  const container = doc.createElement('section')
  container.className = 'sd-prefs'
  container.setAttribute('aria-label', tr('Preferences and memory', '偏好与记忆'))
  root.append(container)

  function setError(message) {
    if (disposed) return
    errorMessage = message ? String(message) : ''
    render()
  }

  async function invoke(fn, ...args) {
    if (disposed || pending || typeof fn !== 'function') return
    pending = true
    errorMessage = ''
    try {
      const next = await fn(...args)
      if (!disposed && next && typeof next === 'object' && ('global' in next || 'app' in next || 'binding' in next)) {
        currentState = { ...currentState, ...next }
      }
    } catch (error) {
      errorMessage = error?.message || String(error)
    } finally {
      pending = false
      if (!disposed) render()
    }
  }

  function makeEl(tag, className, text) {
    const el = doc.createElement(tag)
    if (className) el.className = className
    if (text !== undefined) el.textContent = text
    return el
  }

  function renderDisclosure(vm) {
    const card = makeEl('div', 'sd-prefs-card')
    card.dataset.role = 'disclosure'

    const header = makeEl('div', 'sd-prefs-row')
    const title = makeEl('span', 'sd-prefs-title', vm.disclosureHeadline)
    title.dataset.role = 'disclosure-headline'

    const skipBtn = makeEl(
      'button',
      'sd-prefs-btn',
      vm.skipOnce ? tr('Use preferences again', '恢复本次使用') : tr('Skip this time', '这次不用'),
    )
    skipBtn.type = 'button'
    skipBtn.dataset.action = 'skip-once'
    skipBtn.setAttribute('aria-pressed', String(vm.skipOnce))
    skipBtn.disabled = pending
    skipBtn.addEventListener('click', () => invoke(callbacks.onToggleSkipOnce, !vm.skipOnce))

    header.append(title, skipBtn)
    card.append(header)

    const rule = makeEl('div', 'sd-prefs-meta', vm.precedenceNote)
    rule.dataset.role = 'precedence-note'
    card.append(rule)

    if (vm.disclosure.active && vm.disclosureItems.length) {
      const chips = makeEl('div', 'sd-prefs-chips')
      chips.dataset.role = 'disclosure-items'
      for (const item of vm.disclosureItems) {
        const chip = makeEl('span', 'sd-prefs-chip')
        const tag = makeEl('span', 'sd-prefs-chip-tag', item.tag)
        const text = makeEl('span', '', item.note)
        chip.append(tag, text)
        chips.append(chip)
      }
      card.append(chips)
    }

    return card
  }

  function renderProposal(vm) {
    const proposal = vm.proposal
    if (!proposal) return null

    const proposalKey = proposal.id || `${proposal.action}:${proposal.raw || proposal.note || ''}`
    if (proposalDraft.id !== proposalKey) {
      proposalDraft = {
        id: proposalKey,
        note: proposal.note || '',
        scope: proposal.scope || (vm.appName ? 'app' : 'global'),
      }
    }

    const card = makeEl('div', 'sd-prefs-card sd-prefs-proposal')
    card.dataset.role = 'proposal-card'
    card.setAttribute('role', 'region')
    card.setAttribute('aria-label', tr('Confirm preference memory', '记住偏好确认卡'))

    const heading =
      proposal.action === 'clear'
        ? tr(
            proposalDraft.scope === 'global' ? 'Clear all global preferences?' : `Clear preferences for ${vm.appName || 'this app'}?`,
            proposalDraft.scope === 'global' ? '确认清除全部全局偏好？' : `确认清除 ${vm.appName || '当前应用'} 的偏好？`,
          )
        : tr('Confirm preference to remember', '确认记住这条偏好？')
    card.append(makeEl('div', 'sd-prefs-title', heading))

    const liveNote = proposal.action === 'remember' ? proposalDraft.note : ''
    const validation = proposal.action === 'remember' ? validateNoteText(liveNote) : { ok: true }
    const blocked = Boolean(proposal.blocked || (proposal.action === 'remember' && !validation.ok))

    if (proposal.action === 'remember') {
      const row = makeEl('div', 'sd-prefs-row')
      const input = makeEl('input', 'sd-prefs-input')
      input.type = 'text'
      input.maxLength = MAX_NOTE_LEN
      input.value = proposalDraft.note
      input.dataset.role = 'proposal-input'
      input.setAttribute('aria-label', tr('Preference text', '偏好内容'))
      input.disabled = pending || Boolean(proposal.blocked)
      input.addEventListener('input', (event) => {
        proposalDraft.note = event.target.value
      })
      input.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' && !blocked) {
          event.preventDefault()
          confirmProposal()
        } else if (event.key === 'Escape') {
          event.preventDefault()
          dismissProposal()
        }
      })

      const scopeSelect = makeEl('select', 'sd-prefs-select')
      scopeSelect.dataset.role = 'proposal-scope'
      scopeSelect.setAttribute('aria-label', tr('Preference scope', '偏好范围'))
      const appOption = doc.createElement('option')
      appOption.value = 'app'
      appOption.textContent = vm.appName
        ? tr(`App · ${vm.appName}`, `当前应用 · ${vm.appName}`)
        : tr('Current app (unavailable)', '当前应用（未聚焦）')
      appOption.disabled = !vm.appName
      const globalOption = doc.createElement('option')
      globalOption.value = 'global'
      globalOption.textContent = tr('Global (all allowed apps)', '全局（所有允许的应用）')
      scopeSelect.append(appOption, globalOption)
      scopeSelect.value = vm.appName && proposalDraft.scope === 'app' ? 'app' : 'global'
      proposalDraft.scope = scopeSelect.value
      scopeSelect.disabled = pending || Boolean(proposal.blocked)
      scopeSelect.addEventListener('change', (event) => {
        proposalDraft.scope = event.target.value
      })

      row.append(input, scopeSelect)
      card.append(row)
    }

    if (proposal.blocked) {
      card.append(makeEl('div', 'sd-prefs-error', proposal.message || tr('Blocked sensitive preference', '检测到敏感信息，无法保存')))
    } else if (proposal.approvalNotice || mentionsApprovalOverride(liveNote)) {
      card.append(
        makeEl(
          'div',
          'sd-prefs-notice',
          tr(
            'Saved preferences are advisory only and can never skip approval or change safety rules.',
            '偏好仅作表达与操作参考，无法跳过审批或更改安全规则。',
          ),
        ),
      )
    }

    const actions = makeEl('div', 'sd-prefs-actions')
    const confirmBtn = makeEl(
      'button',
      'sd-prefs-btn sd-prefs-btn-primary',
      proposal.action === 'clear' ? tr('Confirm clear', '确认清除') : tr('Remember', '确认记住'),
    )
    confirmBtn.type = 'button'
    confirmBtn.dataset.action = 'proposal-confirm'
    confirmBtn.disabled = pending || Boolean(proposal.blocked)
    const confirmProposal = () => {
      if (proposal.action === 'remember') {
        const check = validateNoteText(proposalDraft.note)
        if (!check.ok) {
          setError(check.message)
          return
        }
      }
      invoke(callbacks.onConfirmProposal, {
        proposalId: proposal.id || null,
        proposal,
        scope: proposalDraft.scope,
        app: proposalDraft.scope === 'app' ? vm.appName : null,
        note: proposal.action === 'remember' ? proposalDraft.note.trim() : undefined,
      })
    }
    confirmBtn.addEventListener('click', confirmProposal)

    const cancelBtn = makeEl('button', 'sd-prefs-btn', tr('Cancel', '取消'))
    cancelBtn.type = 'button'
    cancelBtn.dataset.action = 'proposal-cancel'
    cancelBtn.disabled = pending
    const dismissProposal = () => invoke(callbacks.onDismissProposal, { proposalId: proposal.id || null, proposal })
    cancelBtn.addEventListener('click', dismissProposal)

    actions.append(confirmBtn, cancelBtn)
    card.append(actions)
    return card
  }

  function renderManager(vm) {
    const card = makeEl('div', 'sd-prefs-card')
    card.dataset.role = 'manager'

    const effectiveTab = activeTab === 'app' && !vm.appName ? 'global' : activeTab

    const tabs = makeEl('div', 'sd-prefs-tabs')
    tabs.setAttribute('role', 'tablist')

    const appTab = makeEl(
      'button',
      'sd-prefs-btn',
      vm.appName
        ? `${vm.appName} · ${vm.appNotes.length}/${vm.appLimit}`
        : tr('App (none)', '当前应用（未聚焦）'),
    )
    appTab.type = 'button'
    appTab.setAttribute('role', 'tab')
    appTab.dataset.tab = 'app'
    appTab.setAttribute('aria-selected', String(effectiveTab === 'app'))
    appTab.disabled = !vm.appName
    appTab.addEventListener('click', () => {
      activeTab = 'app'
      editing = null
      render()
    })

    const globalTab = makeEl(
      'button',
      'sd-prefs-btn',
      tr(
        `Global · ${vm.globalNotes.length}/${vm.globalCountLimit} (${vm.globalChars}/${vm.globalCharLimit})`,
        `全局 · ${vm.globalNotes.length}/${vm.globalCountLimit}（${vm.globalChars}/${vm.globalCharLimit} 字）`,
      ),
    )
    globalTab.type = 'button'
    globalTab.setAttribute('role', 'tab')
    globalTab.dataset.tab = 'global'
    globalTab.setAttribute('aria-selected', String(effectiveTab === 'global'))
    globalTab.addEventListener('click', () => {
      activeTab = 'global'
      editing = null
      render()
    })

    tabs.append(appTab, globalTab)
    card.append(tabs)

    const scope = effectiveTab === 'app' && vm.appName ? 'app' : 'global'
    const items = scope === 'app' ? vm.appNotes : vm.globalNotes

    const list = makeEl('ul', 'sd-prefs-list')
    list.dataset.role = 'prefs-list'
    if (!items.length) {
      const empty = makeEl(
        'li',
        'sd-prefs-meta',
        scope === 'app'
          ? tr('No app preferences yet.', '当前应用暂无偏好。')
          : tr('No global preferences yet.', '暂无全局偏好。'),
      )
      list.append(empty)
    } else {
      items.forEach((note, index) => {
        const li = makeEl('li', 'sd-prefs-item')
        li.dataset.index = String(index)
        const isEditing = editing && editing.scope === scope && editing.index === index

        if (isEditing) {
          const input = makeEl('input', 'sd-prefs-input')
          input.type = 'text'
          input.maxLength = MAX_NOTE_LEN
          input.value = editing.value
          input.dataset.role = 'edit-input'
          input.addEventListener('input', (event) => {
            editing.value = event.target.value
          })
          const saveEdit = () => {
            const check = validateNoteText(editing.value)
            if (!check.ok) {
              setError(check.message)
              return
            }
            const nextNote = check.text
            editing = null
            invoke(callbacks.onEdit, { scope, app: scope === 'app' ? vm.appName : null, index, note: nextNote })
          }
          const cancelEdit = () => {
            editing = null
            render()
          }
          input.addEventListener('keydown', (event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              saveEdit()
            } else if (event.key === 'Escape') {
              event.preventDefault()
              cancelEdit()
            }
          })
          const saveBtn = makeEl('button', 'sd-prefs-btn sd-prefs-btn-primary', tr('Save', '保存'))
          saveBtn.type = 'button'
          saveBtn.dataset.action = 'edit-save'
          saveBtn.addEventListener('click', saveEdit)
          const cancelBtn = makeEl('button', 'sd-prefs-btn', tr('Cancel', '取消'))
          cancelBtn.type = 'button'
          cancelBtn.dataset.action = 'edit-cancel'
          cancelBtn.addEventListener('click', cancelEdit)
          li.append(input, saveBtn, cancelBtn)
        } else {
          const text = makeEl('span', 'sd-prefs-item-text', note)
          const actions = makeEl('div', 'sd-prefs-actions')
          const editBtn = makeEl('button', 'sd-prefs-btn', tr('Edit', '编辑'))
          editBtn.type = 'button'
          editBtn.dataset.action = 'edit'
          editBtn.disabled = pending
          editBtn.addEventListener('click', () => {
            editing = { scope, index, value: note }
            render()
          })
          const removeBtn = makeEl('button', 'sd-prefs-btn sd-prefs-btn-danger', tr('Delete', '删除'))
          removeBtn.type = 'button'
          removeBtn.dataset.action = 'remove'
          removeBtn.disabled = pending
          removeBtn.addEventListener('click', () =>
            invoke(callbacks.onRemove, { scope, app: scope === 'app' ? vm.appName : null, index }),
          )
          actions.append(editBtn, removeBtn)
          li.append(text, actions)
        }
        list.append(li)
      })
    }
    card.append(list)

    // Add row
    const addRow = makeEl('div', 'sd-prefs-row')
    addRow.style.marginTop = '8px'
    const addInput = makeEl('input', 'sd-prefs-input')
    addInput.type = 'text'
    addInput.maxLength = MAX_NOTE_LEN
    addInput.dataset.role = 'add-input'
    addInput.placeholder =
      scope === 'app'
        ? tr(`Add preference for ${vm.appName}…`, `为 ${vm.appName} 添加偏好…`)
        : tr('Add global preference…', '添加全局偏好…')
    addInput.disabled = pending
    const submitAdd = () => {
      const check = validateNoteText(addInput.value)
      if (!check.ok) {
        setError(check.message)
        return
      }
      const nextNote = check.text
      addInput.value = ''
      invoke(callbacks.onAdd, { scope, app: scope === 'app' ? vm.appName : null, note: nextNote })
    }
    addInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault()
        submitAdd()
      }
    })
    const addBtn = makeEl('button', 'sd-prefs-btn sd-prefs-btn-primary', tr('Add', '添加'))
    addBtn.type = 'button'
    addBtn.dataset.action = 'add'
    addBtn.disabled = pending
    addBtn.addEventListener('click', submitAdd)
    addRow.append(addInput, addBtn)
    card.append(addRow)

    // Footer actions: Undo, Clear, Recover
    const footer = makeEl('div', 'sd-prefs-actions')
    footer.style.marginTop = '8px'

    const undoBtn = makeEl('button', 'sd-prefs-btn', tr('Undo', '撤销'))
    undoBtn.type = 'button'
    undoBtn.dataset.action = 'undo'
    undoBtn.disabled = pending || !vm.canUndo
    if (vm.undoSummary) undoBtn.title = vm.undoSummary
    undoBtn.addEventListener('click', () => invoke(callbacks.onUndo))

    const clearBtn = makeEl(
      'button',
      'sd-prefs-btn sd-prefs-btn-danger',
      scope === 'app' ? tr('Clear app', '清除本应用') : tr('Clear global', '清除全局'),
    )
    clearBtn.type = 'button'
    clearBtn.dataset.action = 'clear'
    clearBtn.disabled = pending || items.length === 0
    clearBtn.addEventListener('click', () =>
      invoke(callbacks.onClear, { scope, app: scope === 'app' ? vm.appName : null }),
    )

    footer.append(undoBtn, clearBtn)

    if (vm.corrupt) {
      const recoverBtn = makeEl('button', 'sd-prefs-btn sd-prefs-btn-danger', tr('Backup & reset', '备份并重置'))
      recoverBtn.type = 'button'
      recoverBtn.dataset.action = 'recover'
      recoverBtn.disabled = pending
      recoverBtn.addEventListener('click', () => invoke(callbacks.onRecover))
      footer.append(recoverBtn)
    }

    card.append(footer)
    return card
  }

  function render() {
    if (disposed) return
    const vm = buildPreferencesViewModel(currentState, { lang })
    const nodes = []
    if (errorMessage) {
      const err = makeEl('div', 'sd-prefs-error', errorMessage)
      err.dataset.role = 'error'
      err.setAttribute('role', 'alert')
      nodes.push(err)
    }
    nodes.push(renderDisclosure(vm))
    const proposalCard = renderProposal(vm)
    if (proposalCard) nodes.push(proposalCard)
    nodes.push(renderManager(vm))
    container.replaceChildren(...nodes)
  }

  function update(nextState = {}) {
    if (disposed) return
    currentState = nextState || {}
    if (!currentState.proposal) proposalDraft = { id: null, note: '', scope: 'global' }
    render()
  }

  function dispose() {
    if (disposed) return
    disposed = true
    container.remove()
  }

  render()
  return { update, setError, dispose }
}
