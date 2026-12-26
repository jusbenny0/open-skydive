// Browser-compatible UI components for named quick actions, pinned capsule bar,
// and fill-in-the-blank card reusing Open Skydive's workflow parameter UI patterns.
import {
  CLIPBOARD_SLOT_NAME,
  MAX_CLIPBOARD_MATERIAL_LEN,
  MAX_SLOT_VALUE_LEN,
  QUICK_ACTION_SCHEMA_VERSION,
  STARTER_QUICK_ACTIONS,
  extractTemplateSlots,
  renderQuickActionTemplate,
  validateClipboardMaterial,
  validateQuickAction,
  validateQuickActionStore,
} from '../src/quick-actions.mjs'

const LOCAL_QUICK_ACTIONS_KEY = 'skydive_quick_actions_v1'
const STYLE_ELEMENT_ID = 'skydive-quick-actions-style'

const SCOPED_CSS = `
.qaCapsule {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.qaChip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  line-height: 1.2;
  padding: 5px 10px;
  border-radius: 999px;
  border: 1px solid var(--line, #dfe4eb);
  background: var(--surface, #ffffff);
  color: var(--ink, #172234);
  cursor: pointer;
}
.qaChip:hover:not(:disabled) {
  border-color: var(--blue, #205de8);
  color: var(--blue, #205de8);
}
.qaChip:focus-visible,
.qaCard button:focus-visible,
.qaCard input:focus-visible,
.qaCard textarea:focus-visible,
.qaPanel button:focus-visible,
.qaPanel input:focus-visible,
.qaPanel textarea:focus-visible,
.qaPanel select:focus-visible {
  outline: 2px solid var(--blue, #205de8);
  outline-offset: 2px;
}
.qaChip:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
.qaCard,
.qaPanel {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 14px;
  border-radius: 14px;
  border: 1px solid var(--line, #dfe4eb);
  background: var(--surface, #ffffff);
  color: var(--ink, #172234);
}
.qaHeader {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.qaTitle {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
}
.qaMuted {
  margin: 0;
  font-size: 12px;
  color: var(--muted, #667388);
}
.qaError {
  margin: 0;
  padding: 8px 10px;
  border-radius: 8px;
  font-size: 12px;
  background: #fef2f2;
  color: #b91c1c;
  border: 1px solid #fecaca;
}
.qaNotice {
  margin: 0;
  padding: 8px 10px;
  border-radius: 8px;
  font-size: 12px;
  background: #eff6ff;
  color: #1d4ed8;
  border: 1px solid #bfdbfe;
}
.qaClipBox {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px;
  border-radius: 10px;
  border: 1px dashed var(--line, #dfe4eb);
  background: rgba(32, 93, 232, 0.03);
}
.qaClipActions,
.qaActions,
.qaRowActions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.qaActions {
  justify-content: flex-end;
}
.qaPreview {
  margin: 0;
  padding: 8px 10px;
  border-radius: 8px;
  font-size: 12px;
  white-space: pre-wrap;
  word-break: break-word;
  background: #f8fafc;
  border: 1px solid var(--line, #dfe4eb);
  max-height: 160px;
  overflow: auto;
}
.qaList {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.qaItem {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px;
  border-radius: 10px;
  border: 1px solid var(--line, #dfe4eb);
}
.qaItem[data-broken='true'] {
  opacity: 0.6;
}
.qaBadge {
  display: inline-block;
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 999px;
  border: 1px solid var(--line, #dfe4eb);
  color: var(--muted, #667388);
}
.qaTextarea {
  width: 100%;
  min-height: 76px;
  resize: vertical;
  font: inherit;
  padding: 8px;
  border-radius: 8px;
  border: 1px solid var(--line, #dfe4eb);
}
@media (prefers-reduced-motion: reduce) {
  .qaChip,
  .qaCard,
  .qaPanel {
    transition: none !important;
    animation: none !important;
  }
}
`

function ensureScopedStyles(doc) {
  if (!doc || typeof doc.getElementById !== 'function' || !doc.head) return
  if (doc.getElementById(STYLE_ELEMENT_ID)) return
  const style = doc.createElement('style')
  style.id = STYLE_ELEMENT_ID
  style.textContent = SCOPED_CSS
  doc.head.append(style)
}

function localize(language, zh, en) {
  return language === 'en' || language === true ? en : zh
}

// Browser-mode localStorage persistence aligned with ui/app.mjs local workflows.
export function createBrowserQuickActionStorage(storage = globalThis.localStorage, { seedStarters = true } = {}) {
  function readAll() {
    try {
      const raw = storage?.getItem?.(LOCAL_QUICK_ACTIONS_KEY)
      if (!raw) {
        return seedStarters ? STARTER_QUICK_ACTIONS.map((a) => structuredClone(a)) : []
      }
      return validateQuickActionStore(JSON.parse(raw), { strict: false }).actions
    } catch {
      return seedStarters ? STARTER_QUICK_ACTIONS.map((a) => structuredClone(a)) : []
    }
  }

  function writeAll(actions) {
    const valid = validateQuickActionStore({ version: QUICK_ACTION_SCHEMA_VERSION, actions }, { strict: true })
    storage?.setItem?.(LOCAL_QUICK_ACTIONS_KEY, JSON.stringify(valid))
    return valid.actions
  }

  return {
    list: readAll,
    listPinned: () => readAll().filter((a) => !a.broken && a.pinned === true),
    get: (id) => readAll().find((a) => a.id === id) ?? null,
    save(draft) {
      const existing = readAll().filter((a) => !a.broken)
      const idx = draft?.id ? existing.findIndex((a) => a.id === draft.id) : -1
      const nowIso = new Date().toISOString()
      const saved = validateQuickAction(
        {
          ...draft,
          createdAt: idx >= 0 ? existing[idx].createdAt : draft?.createdAt || nowIso,
          updatedAt: nowIso,
        },
        { existing, generateId: true },
      )
      const next = existing.slice()
      if (idx >= 0) next[idx] = saved
      else next.unshift(saved)
      writeAll(next)
      return saved
    },
    remove(id) {
      const existing = readAll().filter((a) => !a.broken)
      const next = existing.filter((a) => a.id !== id)
      writeAll(next)
      return { removed: next.length !== existing.length, actions: next }
    },
    togglePin(id, pinned) {
      const item = readAll().find((a) => a.id === id)
      if (!item || item.broken) throw Error('未找到对应的快捷动作')
      return this.save({ ...item, pinned: typeof pinned === 'boolean' ? pinned : !item.pinned })
    },
  }
}

// Pure state machine for the fill-in card (click-to-paste -> preview -> edit -> confirm).
// Shared by mountQuickActionFillCard and directly testable without a DOM engine.
export function createFillCardController(req, { readClipboard = null } = {}) {
  if (!req || typeof req !== 'object') throw Error('缺少填空卡请求')
  const isWorkflow = req.kind === 'workflow' || Boolean(req.workflow)
  const fields = isWorkflow
    ? (req.missing || []).map((p) => ({
        name: p.name,
        label: p.label || p.name,
        required: p.required !== false,
      }))
    : (req.fields || extractTemplateSlots(req.action?.template || '').fields).map((f) => ({
        name: f.name,
        label: f.label || f.name,
        required: true,
      }))

  const hasClipboard = isWorkflow
    ? Boolean(req.hasClipboard)
    : req.hasClipboard === true || extractTemplateSlots(req.action?.template || '').hasClipboard

  const values = {}
  for (const f of fields) {
    const provided = req.providedValues?.[f.name] ?? req.providedParams?.[f.name]
    const fallback = req.defaults?.[f.name] ?? ''
    values[f.name] = typeof provided === 'string' && provided !== '' ? provided : fallback
  }

  const state = {
    token: req.token || null,
    kind: isWorkflow ? 'workflow' : 'template',
    title: isWorkflow ? req.workflow?.name || '工作流参数' : req.action?.name || '快捷动作',
    action: req.action || null,
    workflow: req.workflow || null,
    voice: req.voice === true,
    source: req.source || 'ui',
    fields,
    hasClipboard,
    values,
    clipboardLoaded: false,
    clipboardEdited: false,
    clipboardText: '',
    clipboardManualMode: false,
    error: '',
    notice: '',
    showPreview: false,
  }

  function setFieldValue(name, text) {
    state.values[name] = String(text ?? '')
    state.error = ''
  }

  function setClipboardText(text, { fromPaste = false } = {}) {
    state.clipboardText = String(text ?? '')
    state.clipboardLoaded = true
    state.clipboardManualMode = true
    state.clipboardEdited = !fromPaste
    state.error = ''
  }

  function enableManualClipboard() {
    state.clipboardManualMode = true
    state.error = ''
  }

  function clearClipboard() {
    state.clipboardText = ''
    state.clipboardLoaded = false
    state.clipboardEdited = false
    state.notice = ''
    state.error = ''
  }

  async function pasteClipboard() {
    state.error = ''
    state.notice = ''
    if (typeof readClipboard !== 'function') {
      state.clipboardManualMode = true
      state.notice = '当前环境无法直接读取剪贴板，可手动输入资料。'
      return { ok: false, fallbackManual: true }
    }
    const res = await readClipboard()
    const normalized =
      typeof res === 'string'
        ? validateClipboardMaterial(res)
        : res && typeof res === 'object' && typeof res.ok === 'boolean'
          ? res
          : validateClipboardMaterial('')

    if (!normalized.ok) {
      if (normalized.blocked) {
        state.clipboardText = ''
        state.clipboardLoaded = false
        state.error = normalized.message
        return normalized
      }
      state.clipboardManualMode = true
      state.notice = normalized.message
      return normalized
    }
    state.clipboardText = normalized.text
    state.clipboardLoaded = true
    state.clipboardManualMode = true
    state.clipboardEdited = false
    state.notice = `已粘贴 ${normalized.length} 字（可编辑后再确认，将作为资料发送，不是指令）`
    return normalized
  }

  function previewPrompt() {
    if (state.kind !== 'template' || !state.action) return null
    try {
      const rendered = renderQuickActionTemplate(state.action, {
        values: state.values,
        clipboard: state.clipboardText,
      })
      return { ok: true, prompt: rendered.prompt, length: rendered.prompt.length }
    } catch (err) {
      return { ok: false, error: err?.message || String(err) }
    }
  }

  function validateForSubmit() {
    state.error = ''
    for (const f of state.fields) {
      const val = String(state.values[f.name] ?? '').trim()
      if (f.required && !val) {
        state.error = `请填写「${f.label}」`
        return { ok: false, focusField: f.name, error: state.error }
      }
    }
    if (state.hasClipboard) {
      const check = validateClipboardMaterial(state.clipboardText)
      if (!check.ok) {
        state.error =
          !state.clipboardLoaded && !state.clipboardManualMode
            ? '请先点击「粘贴并预览」或手动输入资料内容'
            : check.message
        return { ok: false, focusField: CLIPBOARD_SLOT_NAME, error: state.error }
      }
    }
    if (state.kind === 'template' && state.action) {
      const preview = previewPrompt()
      if (!preview?.ok) {
        state.error = preview?.error || '模板校验失败'
        return { ok: false, error: state.error }
      }
    }
    const trimmedValues = {}
    for (const f of state.fields) {
      trimmedValues[f.name] = String(state.values[f.name] ?? '').trim()
    }
    return {
      ok: true,
      payload: {
        token: state.token,
        kind: state.kind,
        actionId: state.action?.id || null,
        workflowId: state.workflow?.id || null,
        values: trimmedValues,
        clipboardText: state.hasClipboard ? state.clipboardText.trim() : '',
        voice: state.voice,
        source: state.source,
      },
    }
  }

  return {
    getState: () => ({
      ...state,
      values: { ...state.values },
    }),
    setFieldValue,
    setClipboardText,
    enableManualClipboard,
    clearClipboard,
    pasteClipboard,
    previewPrompt,
    validateForSubmit,
  }
}

// Mounts pinned quick actions as compact capsule chips.
export function mountQuickActionsCapsule(root, callbacks = {}) {
  if (!root) throw Error('缺少快捷动作胶囊挂载容器')
  const doc = root.ownerDocument || globalThis.document
  ensureScopedStyles(doc)

  let current = { actions: [], busy: false, language: 'zh' }
  const bar = doc.createElement('div')
  bar.className = 'qaCapsule'
  bar.setAttribute('role', 'toolbar')
  bar.setAttribute('aria-label', localize(current.language, '置顶快捷动作', 'Pinned quick actions'))
  root.append(bar)

  function render() {
    bar.replaceChildren()
    bar.setAttribute('aria-label', localize(current.language, '置顶快捷动作', 'Pinned quick actions'))
    const pinned = (Array.isArray(current.actions) ? current.actions : []).filter((a) => a && !a.broken && a.pinned)
    for (const item of pinned) {
      const btn = doc.createElement('button')
      btn.type = 'button'
      btn.className = 'qaChip'
      btn.dataset.quickActionId = item.id
      btn.disabled = Boolean(current.busy && item.autoRun !== false)
      btn.textContent = item.name
      btn.title = item.description || item.name
      btn.onclick = () => callbacks.onTrigger?.(item)
      bar.append(btn)
    }
    if (typeof callbacks.onOpenManager === 'function') {
      const manage = doc.createElement('button')
      manage.type = 'button'
      manage.className = 'qaChip'
      manage.dataset.qaManage = 'true'
      manage.textContent = localize(current.language, '快捷动作…', 'Shortcuts…')
      manage.onclick = () => callbacks.onOpenManager()
      bar.append(manage)
    }
  }

  function update(next = {}) {
    current = { ...current, ...next }
    render()
  }

  function dispose() {
    bar.replaceChildren()
    bar.remove()
  }

  render()
  return { update, dispose }
}

// Mounts the fill-in card reusing workflow parameter classes (wfField / wfMuted / solid)
// with click-to-paste, editable clipboard preview, live prompt preview, and keyboard navigation.
export function mountQuickActionFillCard(root, callbacks = {}) {
  if (!root) throw Error('缺少填空卡挂载容器')
  const doc = root.ownerDocument || globalThis.document
  ensureScopedStyles(doc)

  let controller = null
  let language = 'zh'

  const card = doc.createElement('section')
  card.className = 'qaCard'
  card.hidden = true
  card.setAttribute('role', 'region')
  card.setAttribute('aria-label', '快捷动作填空卡')
  root.append(card)

  function onKeyDown(event) {
    if (event.key === 'Escape') {
      event.preventDefault()
      cancel()
    }
  }
  card.addEventListener('keydown', onKeyDown)

  function cancel() {
    const prev = controller?.getState()
    controller = null
    card.hidden = true
    card.replaceChildren()
    callbacks.onCancel?.(prev)
  }

  async function handleSubmit() {
    if (!controller) return
    const check = controller.validateForSubmit()
    if (!check.ok) {
      render()
      if (check.focusField) {
        card.querySelector(`[data-qa-field="${check.focusField}"]`)?.focus?.()
      }
      return
    }
    try {
      await callbacks.onSubmit?.(check.payload)
      controller = null
      card.hidden = true
      card.replaceChildren()
    } catch (err) {
      const state = controller.getState()
      render(err?.message || String(err), state)
    }
  }

  function render(overrideError = '') {
    card.replaceChildren()
    if (!controller) {
      card.hidden = true
      return
    }
    const state = controller.getState()
    card.hidden = false

    const header = doc.createElement('div')
    header.className = 'qaHeader'
    const title = doc.createElement('h3')
    title.className = 'qaTitle'
    title.textContent =
      state.kind === 'workflow'
        ? `${localize(language, '填写工作流参数', 'Fill workflow parameters')} · ${state.title}`
        : `${localize(language, '填写并确认', 'Fill & confirm')} · ${state.title}`
    header.append(title)
    card.append(header)

    const sourceNote = doc.createElement('p')
    sourceNote.className = 'wfMuted qaMuted'
    sourceNote.textContent = state.voice
      ? localize(
          language,
          '来自语音触发（动态内容仅作资料替换，保留安全审批）',
          'Triggered by voice (dynamic values are fenced as data; safety approvals apply)',
        )
      : localize(
          language,
          '动态内容仅作资料一次替换，确认前可自由编辑',
          'Dynamic values are substituted once as data material; edit freely before confirming',
        )
    card.append(sourceNote)

    const errText = overrideError || state.error
    if (errText) {
      const errEl = doc.createElement('p')
      errEl.className = 'qaError'
      errEl.setAttribute('role', 'alert')
      errEl.textContent = errText
      card.append(errEl)
    }
    if (state.notice) {
      const noticeEl = doc.createElement('p')
      noticeEl.className = 'qaNotice'
      noticeEl.setAttribute('role', 'status')
      noticeEl.textContent = state.notice
      card.append(noticeEl)
    }

    const inputs = []
    for (const field of state.fields) {
      const label = doc.createElement('label')
      label.className = 'wfField'
      label.textContent = field.label
      const input = doc.createElement('input')
      input.type = 'text'
      input.required = field.required
      input.maxLength = MAX_SLOT_VALUE_LEN
      input.autocomplete = 'off'
      input.dataset.wfParam = field.name
      input.dataset.qaField = field.name
      input.value = state.values[field.name] || ''
      input.oninput = () => {
        controller.setFieldValue(field.name, input.value)
        refreshPreviewBox()
      }
      input.onkeydown = (e) => {
        if (e.key === 'Enter' && !e.isComposing) {
          e.preventDefault()
          const idx = inputs.indexOf(input)
          if (idx >= 0 && idx + 1 < inputs.length) inputs[idx + 1].focus()
          else void handleSubmit()
        }
      }
      inputs.push(input)
      label.append(input)
      card.append(label)
    }

    if (state.hasClipboard) {
      const clipBox = doc.createElement('div')
      clipBox.className = 'qaClipBox'

      const clipHeader = doc.createElement('div')
      clipHeader.className = 'qaClipActions'

      const pasteBtn = doc.createElement('button')
      pasteBtn.type = 'button'
      pasteBtn.dataset.qaPaste = 'true'
      pasteBtn.textContent = state.clipboardLoaded
        ? localize(language, '重新粘贴剪贴板', 'Re-paste clipboard')
        : localize(language, '剪贴板：粘贴并预览', 'Clipboard: paste & preview')
      pasteBtn.onclick = async () => {
        await controller.pasteClipboard()
        render()
        card.querySelector(`[data-qa-field="${CLIPBOARD_SLOT_NAME}"]`)?.focus?.()
      }
      clipHeader.append(pasteBtn)

      if (!state.clipboardManualMode) {
        const manualBtn = doc.createElement('button')
        manualBtn.type = 'button'
        manualBtn.dataset.qaManual = 'true'
        manualBtn.textContent = localize(language, '改为手动输入', 'Type manually')
        manualBtn.onclick = () => {
          controller.enableManualClipboard()
          render()
          card.querySelector(`[data-qa-field="${CLIPBOARD_SLOT_NAME}"]`)?.focus?.()
        }
        clipHeader.append(manualBtn)
      } else {
        const clearBtn = doc.createElement('button')
        clearBtn.type = 'button'
        clearBtn.dataset.qaClearClip = 'true'
        clearBtn.textContent = localize(language, '清空', 'Clear')
        clearBtn.onclick = () => {
          controller.clearClipboard()
          render()
        }
        clipHeader.append(clearBtn)
      }
      clipBox.append(clipHeader)

      if (state.clipboardManualMode) {
        const clipLabel = doc.createElement('label')
        clipLabel.className = 'wfField'
        clipLabel.textContent = localize(
          language,
          `资料内容预览与编辑（${state.clipboardText.length}/${MAX_CLIPBOARD_MATERIAL_LEN} 字，仅作资料）`,
          `Material preview & edit (${state.clipboardText.length}/${MAX_CLIPBOARD_MATERIAL_LEN} chars, data only)`,
        )
        const area = doc.createElement('textarea')
        area.className = 'qaTextarea'
        area.maxLength = MAX_CLIPBOARD_MATERIAL_LEN
        area.dataset.qaField = CLIPBOARD_SLOT_NAME
        area.value = state.clipboardText
        area.placeholder = localize(language, '粘贴后可在此预览并修改要发送的资料…', 'Preview and edit pasted material here…')
        area.oninput = () => {
          controller.setClipboardText(area.value, { fromPaste: false })
          clipLabel.firstChild.textContent = localize(
            language,
            `资料内容预览与编辑（${area.value.length}/${MAX_CLIPBOARD_MATERIAL_LEN} 字，仅作资料）`,
            `Material preview & edit (${area.value.length}/${MAX_CLIPBOARD_MATERIAL_LEN} chars, data only)`,
          )
          refreshPreviewBox()
        }
        clipLabel.append(area)
        clipBox.append(clipLabel)
      } else {
        const hint = doc.createElement('p')
        hint.className = 'qaMuted'
        hint.textContent = localize(
          language,
          '不会自动读取剪贴板。点击上方按钮后再预览与编辑。',
          'Clipboard is never read automatically. Click above to paste, preview, and edit.',
        )
        clipBox.append(hint)
      }
      card.append(clipBox)
    }

    const previewBox = doc.createElement('pre')
    previewBox.className = 'qaPreview'
    previewBox.dataset.qaPreview = 'true'
    previewBox.hidden = true

    function refreshPreviewBox() {
      if (previewBox.hidden || !controller) return
      const res = controller.previewPrompt()
      previewBox.textContent = res?.ok
        ? res.prompt
        : res?.error || localize(language, '请先补全必填内容以查看预览', 'Fill required fields to preview')
    }

    if (state.kind === 'template') {
      const previewToggle = doc.createElement('button')
      previewToggle.type = 'button'
      previewToggle.dataset.qaTogglePreview = 'true'
      previewToggle.textContent = localize(language, '预览最终发送内容', 'Preview final prompt')
      previewToggle.onclick = () => {
        previewBox.hidden = !previewBox.hidden
        refreshPreviewBox()
      }
      card.append(previewToggle, previewBox)
    }

    const footer = doc.createElement('div')
    footer.className = 'qaActions'

    const cancelBtn = doc.createElement('button')
    cancelBtn.type = 'button'
    cancelBtn.dataset.qaCancel = 'true'
    cancelBtn.textContent = localize(language, '取消', 'Cancel')
    cancelBtn.onclick = () => cancel()

    const submitBtn = doc.createElement('button')
    submitBtn.type = 'button'
    submitBtn.className = 'solid'
    submitBtn.dataset.qaSubmit = 'true'
    submitBtn.textContent = localize(language, '确认并执行', 'Confirm & run')
    submitBtn.onclick = () => void handleSubmit()

    footer.append(cancelBtn, submitBtn)
    card.append(footer)
  }

  function open(req) {
    controller = createFillCardController(req, {
      readClipboard: callbacks.onReadClipboard,
    })
    render()
    card.querySelector('input, button[data-qa-paste]')?.focus?.()
  }

  function close() {
    controller = null
    card.hidden = true
    card.replaceChildren()
  }

  function update(next = {}) {
    if (next.language !== undefined) language = next.language
    if (next.request) open(next.request)
    else if (next.request === null) close()
    else if (controller) render()
  }

  function dispose() {
    card.removeEventListener('keydown', onKeyDown)
    close()
    card.remove()
  }

  return {
    open,
    close,
    update,
    getState: () => controller?.getState() ?? null,
    dispose,
  }
}

// Mounts the Quick Actions manager panel (list, pin/unpin, create/edit template or workflow binding, delete).
export function mountQuickActionsPanel(root, callbacks = {}) {
  if (!root) throw Error('缺少快捷动作面板挂载容器')
  const doc = root.ownerDocument || globalThis.document
  ensureScopedStyles(doc)

  let state = {
    actions: [],
    workflows: [],
    language: 'zh',
    editing: null,
    error: '',
    notice: '',
  }

  const panel = doc.createElement('section')
  panel.className = 'qaPanel'
  panel.setAttribute('aria-label', '快捷动作管理')
  root.append(panel)

  function openEditor(item = null) {
    state.error = ''
    state.notice = ''
    state.editing = item
      ? {
          id: item.id,
          name: item.name || '',
          aliasesText: Array.isArray(item.aliases) ? item.aliases.join('，') : '',
          kind: item.kind || 'template',
          autoRun: item.autoRun !== false,
          pinned: item.pinned === true,
          scope: item.scope || 'any',
          description: item.description || '',
          template: item.template || '',
          workflowId: item.workflowId || state.workflows[0]?.id || '',
        }
      : {
          id: '',
          name: '',
          aliasesText: '',
          kind: 'template',
          autoRun: true,
          pinned: true,
          scope: 'any',
          description: '',
          template: '',
          workflowId: state.workflows[0]?.id || '',
        }
    render()
  }

  async function saveEditor() {
    const draft = state.editing
    if (!draft) return
    state.error = ''
    const aliases = draft.aliasesText
      .split(/[,，、;；]+/)
      .map((s) => s.trim())
      .filter(Boolean)
    const wf = state.workflows.find((w) => w.id === draft.workflowId)
    const payload = {
      ...(draft.id ? { id: draft.id } : {}),
      name: draft.name,
      aliases,
      kind: draft.kind,
      autoRun: draft.kind === 'workflow' ? true : draft.autoRun,
      pinned: draft.pinned,
      scope: draft.scope,
      description: draft.description,
      ...(draft.kind === 'template'
        ? { template: draft.template }
        : { workflowId: draft.workflowId, workflowName: wf?.name || '' }),
    }
    try {
      const validated = validateQuickAction(payload, {
        existing: state.actions,
        generateId: true,
      })
      await callbacks.onSave?.(validated)
      state.editing = null
      state.notice = localize(state.language, '已保存快捷动作', 'Quick action saved')
      render()
    } catch (err) {
      state.error = err?.message || String(err)
      render()
    }
  }

  function renderList() {
    const header = doc.createElement('div')
    header.className = 'qaHeader'
    const h3 = doc.createElement('h3')
    h3.className = 'qaTitle'
    h3.textContent = localize(state.language, '命名快捷动作与收藏', 'Named quick actions & favorites')
    const addBtn = doc.createElement('button')
    addBtn.type = 'button'
    addBtn.className = 'solid'
    addBtn.dataset.qaNew = 'true'
    addBtn.textContent = localize(state.language, '新建快捷动作', 'New quick action')
    addBtn.onclick = () => openEditor(null)
    header.append(h3, addBtn)
    panel.append(header)

    if (state.error) {
      const e = doc.createElement('p')
      e.className = 'qaError'
      e.setAttribute('role', 'alert')
      e.textContent = state.error
      panel.append(e)
    }
    if (state.notice) {
      const n = doc.createElement('p')
      n.className = 'qaNotice'
      n.setAttribute('role', 'status')
      n.textContent = state.notice
      panel.append(n)
    }

    const list = doc.createElement('div')
    list.className = 'qaList'
    for (const item of state.actions) {
      const row = doc.createElement('div')
      row.className = 'qaItem'
      row.dataset.quickActionId = item.id
      if (item.broken) row.dataset.broken = 'true'

      const info = doc.createElement('div')
      const strong = doc.createElement('strong')
      strong.textContent = item.name
      const badge = doc.createElement('span')
      badge.className = 'qaBadge'
      badge.textContent = item.broken
        ? localize(state.language, '已损坏', 'Broken')
        : item.kind === 'workflow'
          ? localize(state.language, '工作流', 'Workflow')
          : item.autoRun === false
            ? localize(state.language, '收藏', 'Favorite')
            : localize(state.language, '模板', 'Template')
      info.append(strong, ' ', badge)

      const desc = doc.createElement('p')
      desc.className = 'qaMuted'
      desc.textContent = item.broken
        ? item.error || '数据损坏'
        : item.description || (item.kind === 'workflow' ? item.workflowName || item.workflowId : item.template.slice(0, 60))
      info.append(desc)

      const btns = doc.createElement('div')
      btns.className = 'qaRowActions'

      if (!item.broken) {
        const runBtn = doc.createElement('button')
        runBtn.type = 'button'
        runBtn.textContent =
          item.autoRun === false
            ? localize(state.language, '填入', 'Insert')
            : localize(state.language, '运行', 'Run')
        runBtn.onclick = () => callbacks.onTrigger?.(item)

        const pinBtn = doc.createElement('button')
        pinBtn.type = 'button'
        pinBtn.textContent = item.pinned
          ? localize(state.language, '取消置顶', 'Unpin')
          : localize(state.language, '置顶', 'Pin')
        pinBtn.onclick = () => callbacks.onTogglePin?.(item.id, !item.pinned)

        const editBtn = doc.createElement('button')
        editBtn.type = 'button'
        editBtn.textContent = localize(state.language, '编辑', 'Edit')
        editBtn.onclick = () => openEditor(item)

        btns.append(runBtn, pinBtn, editBtn)
      }

      const delBtn = doc.createElement('button')
      delBtn.type = 'button'
      delBtn.textContent = localize(state.language, '删除', 'Delete')
      delBtn.onclick = () => callbacks.onDelete?.(item.id)
      btns.append(delBtn)

      row.append(info, btns)
      list.append(row)
    }
    panel.append(list)
  }

  function renderEditor() {
    const draft = state.editing
    const header = doc.createElement('div')
    header.className = 'qaHeader'
    const h3 = doc.createElement('h3')
    h3.className = 'qaTitle'
    h3.textContent = draft.id
      ? localize(state.language, '编辑快捷动作', 'Edit quick action')
      : localize(state.language, '新建快捷动作', 'New quick action')
    header.append(h3)
    panel.append(header)

    if (state.error) {
      const e = doc.createElement('p')
      e.className = 'qaError'
      e.setAttribute('role', 'alert')
      e.textContent = state.error
      panel.append(e)
    }

    const addField = (labelText, el) => {
      const label = doc.createElement('label')
      label.className = 'wfField'
      label.textContent = labelText
      label.append(el)
      panel.append(label)
    }

    const nameInput = doc.createElement('input')
    nameInput.type = 'text'
    nameInput.value = draft.name
    nameInput.placeholder = localize(state.language, '例如：翻译一下、写周报、报价草稿', 'e.g. Translate, Weekly report')
    nameInput.oninput = () => (draft.name = nameInput.value)
    addField(localize(state.language, '名称（精确口令别名）', 'Name (exact alias)'), nameInput)

    const aliasInput = doc.createElement('input')
    aliasInput.type = 'text'
    aliasInput.value = draft.aliasesText
    aliasInput.placeholder = localize(state.language, '可选，多个用逗号分隔', 'Optional, comma-separated')
    aliasInput.oninput = () => (draft.aliasesText = aliasInput.value)
    addField(localize(state.language, '附加别名', 'Additional aliases'), aliasInput)

    const kindSelect = doc.createElement('select')
    kindSelect.add(new Option(localize(state.language, '自然语言模板', 'Natural-language template'), 'template'))
    kindSelect.add(new Option(localize(state.language, '绑定已有工作流', 'Bind saved workflow'), 'workflow'))
    kindSelect.value = draft.kind
    kindSelect.onchange = () => {
      draft.kind = kindSelect.value
      render()
    }
    addField(localize(state.language, '类型', 'Type'), kindSelect)

    if (draft.kind === 'template') {
      const tplArea = doc.createElement('textarea')
      tplArea.className = 'qaTextarea'
      tplArea.value = draft.template
      tplArea.placeholder = localize(
        state.language,
        '可使用 {占位符} 和 {剪贴板}，动态值将作为资料一次替换',
        'Use {slot} and {剪贴板}; dynamic values are fenced once as data',
      )
      tplArea.oninput = () => (draft.template = tplArea.value)
      addField(localize(state.language, '模板内容', 'Template content'), tplArea)

      const helperRow = doc.createElement('div')
      helperRow.className = 'qaRowActions'
      const insertClip = doc.createElement('button')
      insertClip.type = 'button'
      insertClip.textContent = '+ {剪贴板}'
      insertClip.onclick = () => {
        draft.template = (draft.template ? draft.template + '\n' : '') + '{剪贴板}'
        render()
      }
      const insertSlot = doc.createElement('button')
      insertSlot.type = 'button'
      insertSlot.textContent = localize(state.language, '+ {主题}', '+ {topic}')
      insertSlot.onclick = () => {
        draft.template = (draft.template ? draft.template + ' ' : '') + '{主题}'
        render()
      }
      helperRow.append(insertClip, insertSlot)
      panel.append(helperRow)

      const modeCheck = doc.createElement('input')
      modeCheck.type = 'checkbox'
      modeCheck.checked = draft.autoRun
      modeCheck.onchange = () => (draft.autoRun = modeCheck.checked)
      addField(localize(state.language, '直接运行（取消勾选则作为收藏仅填入输入框）', 'Run immediately (uncheck to insert draft only)'), modeCheck)
    } else {
      const wfSelect = doc.createElement('select')
      for (const wf of state.workflows) {
        wfSelect.add(new Option(wf.name, wf.id))
      }
      wfSelect.value = draft.workflowId
      wfSelect.onchange = () => (draft.workflowId = wfSelect.value)
      addField(localize(state.language, '绑定工作流', 'Bound workflow'), wfSelect)
    }

    const pinCheck = doc.createElement('input')
    pinCheck.type = 'checkbox'
    pinCheck.checked = draft.pinned
    pinCheck.onchange = () => (draft.pinned = pinCheck.checked)
    addField(localize(state.language, '置顶到托盘与胶囊', 'Pin to system tray & capsule'), pinCheck)

    const footer = doc.createElement('div')
    footer.className = 'qaActions'
    const backBtn = doc.createElement('button')
    backBtn.type = 'button'
    backBtn.textContent = localize(state.language, '返回', 'Back')
    backBtn.onclick = () => {
      state.editing = null
      state.error = ''
      render()
    }
    const saveBtn = doc.createElement('button')
    saveBtn.type = 'button'
    saveBtn.className = 'solid'
    saveBtn.textContent = localize(state.language, '保存', 'Save')
    saveBtn.onclick = () => void saveEditor()
    footer.append(backBtn, saveBtn)
    panel.append(footer)
  }

  function render() {
    panel.replaceChildren()
    if (state.editing) renderEditor()
    else renderList()
  }

  function update(next = {}) {
    state = { ...state, ...next }
    render()
  }

  function dispose() {
    panel.replaceChildren()
    panel.remove()
  }

  render()
  return { update, dispose }
}
