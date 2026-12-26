// Browser-compatible capsule & suggestion UI component.
// Scoped styles, zero innerHTML, keyboard & reduced-motion friendly, never
// touches desktop permissions, files, or mouse/keyboard control directly.

export const ONE_SHOT_GUIDE_STYLE_ID = 'osg-styles'

const STYLES = `
.osg-root {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-radius: 14px;
  border: 1px solid var(--line, #dfe4eb);
  background: var(--surface, #ffffff);
  color: inherit;
  box-shadow: var(--glass, 0 8px 24px #172a4712);
  font-size: 13px;
  line-height: 1.4;
}
.osg-root[data-compact='true'] {
  padding: 6px 10px;
  gap: 6px;
}
.osg-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.osg-badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 600;
  background: #205de814;
  color: var(--blue, #205de8);
  white-space: nowrap;
}
.osg-root[data-status='error'] .osg-badge,
.osg-root[data-status='exited'] .osg-badge {
  background: #6673881a;
  color: var(--muted, #667388);
}
.osg-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  margin-left: auto;
}
.osg-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  padding: 5px 10px;
  border-radius: 9px;
  border: 1px solid var(--line, #dfe4eb);
  background: transparent;
  color: inherit;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: background-color 0.14s ease, border-color 0.14s ease;
}
.osg-btn:hover:not(:disabled) {
  border-color: var(--blue, #205de8);
  color: var(--blue, #205de8);
}
.osg-btn:focus-visible {
  outline: 2px solid var(--blue, #205de8);
  outline-offset: 2px;
}
.osg-btn:disabled {
  opacity: 0.45;
  cursor: default;
}
.osg-btn-stop {
  border-color: #d9434355;
  color: #b42318;
  background: #d943430e;
  font-weight: 600;
}
.osg-btn-stop:hover:not(:disabled) {
  border-color: #b42318;
  color: #b42318;
  background: #d943431c;
}
.osg-btn-primary {
  border-color: var(--blue, #205de8);
  background: var(--blue, #205de8);
  color: #ffffff;
}
.osg-btn-primary:hover:not(:disabled) {
  color: #ffffff;
  filter: brightness(0.95);
}
.osg-goal-form {
  display: flex;
  align-items: center;
  gap: 6px;
}
.osg-goal-input {
  flex: 1 1 auto;
  min-width: 120px;
  padding: 5px 9px;
  border-radius: 8px;
  border: 1px solid var(--line, #dfe4eb);
  background: transparent;
  color: inherit;
  font-size: 13px;
}
.osg-status-line {
  display: flex;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
}
.osg-step-pill {
  font-size: 12px;
  font-weight: 700;
  color: var(--blue, #205de8);
  white-space: nowrap;
}
.osg-message {
  margin: 0;
  overflow-wrap: anywhere;
}
.osg-subnote {
  margin: 0;
  font-size: 12px;
  color: var(--muted, #667388);
}
.osg-selection-excerpt {
  padding: 6px 8px;
  border-radius: 8px;
  background: #66738812;
  color: var(--muted, #667388);
  font-size: 12px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.osg-suggestions {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.osg-suggestion {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  text-align: left;
  gap: 2px;
  width: 100%;
  padding: 8px 10px;
  border-radius: 10px;
  border: 1px solid var(--line, #dfe4eb);
  background: transparent;
  color: inherit;
  cursor: pointer;
  transition: border-color 0.14s ease, background-color 0.14s ease;
}
.osg-suggestion:hover {
  border-color: var(--blue, #205de8);
  background: #205de80a;
}
.osg-suggestion:focus-visible {
  outline: 2px solid var(--blue, #205de8);
  outline-offset: 2px;
}
.osg-suggestion-title {
  font-weight: 600;
  font-size: 13px;
}
.osg-suggestion-detail {
  font-size: 12px;
  color: var(--muted, #667388);
  white-space: normal;
}
@media (prefers-reduced-motion: reduce) {
  .osg-btn,
  .osg-suggestion {
    transition: none;
  }
}
`

export function guideText(language = 'zh') {
  const lower = String(language || 'zh').toLowerCase()
  if (lower.startsWith('es')) {
    return {
      regionLabel: 'Guía de un solo uso (solo lectura)',
      badgeReadOnly: 'Solo lectura · Sin control',
      badgeGuiding: 'Guiando · Sin control',
      teachNext: 'Señalar siguiente paso',
      suggestWindow: '¿Qué puedo hacer?',
      fromSelection: 'Desde selección',
      stop: 'Detener',
      resume: 'Comprobar de nuevo',
      dismiss: 'Cerrar',
      goalPlaceholder: '¿Qué quieres aprender paso a paso?',
      goalSubmit: 'Empezar',
      stepPrefix: (n) => `Paso ${n}`,
      noControlNote: 'Tú operas el ratón y teclado. No se activará el control al terminar.',
      sourceWindow: 'Área autorizada actual',
      sourceSelection: 'Texto seleccionado actual',
      noSelectionHint: 'Selecciona texto primero',
    }
  }
  if (lower.startsWith('en')) {
    return {
      regionLabel: 'One-shot read-only guide',
      badgeReadOnly: 'Read-only · No control',
      badgeGuiding: 'Guiding · No control',
      teachNext: 'Highlight next',
      suggestWindow: 'What can I do?',
      fromSelection: 'From selection',
      stop: 'Stop',
      resume: 'Recheck',
      dismiss: 'Dismiss',
      goalPlaceholder: 'What do you want to learn step by step?',
      goalSubmit: 'Guide me',
      stepPrefix: (n) => `Step ${n}`,
      noControlNote: 'You keep mouse and keyboard control. Control stays off when done.',
      sourceWindow: 'Authorized window area',
      sourceSelection: 'Current text selection',
      noSelectionHint: 'Select text first',
    }
  }
  return {
    regionLabel: '一次性只教我与只读建议',
    badgeReadOnly: '只读教学 · 不操作键鼠',
    badgeGuiding: '引导中 · 不操作键鼠',
    teachNext: '圈出下一步',
    suggestWindow: '当前能做什么',
    fromSelection: '从已选文字开始',
    stop: '停止',
    resume: '继续核对',
    dismiss: '收起',
    goalPlaceholder: '输入想学的步骤，例如：怎么开启字幕',
    goalSubmit: '开始',
    stepPrefix: (n) => `第 ${n} 步`,
    noControlNote: '全程由你操作，不会点击或输入，结束后也不开启桌面控制。',
    sourceWindow: '仅基于当前已授权区域',
    sourceSelection: '仅基于当前已选文字',
    noSelectionHint: '请先选中一段文字',
  }
}

function ensureStyles(doc) {
  if (!doc?.head || doc.getElementById?.(ONE_SHOT_GUIDE_STYLE_ID)) return
  const style = doc.createElement('style')
  style.id = ONE_SHOT_GUIDE_STYLE_ID
  style.textContent = STYLES
  doc.head.append(style)
}

function defaultBridgeCall(action, payload = {}) {
  const sky = globalThis.window?.sky
  if (typeof sky?.call === 'function') {
    return sky.call('oneShotGuide', { action, ...payload })
  }
  return null
}

export function mountOneShotGuide(root, callbacks = {}) {
  if (!root) throw TypeError('mountOneShotGuide requires a container element')
  const doc = root.ownerDocument ?? globalThis.document
  if (!doc) throw Error('No document available to mount one-shot guide')

  ensureStyles(doc)

  let disposed = false
  let goalOpen = false
  let current = {
    language: callbacks.language || 'zh',
    compact: false,
    active: false,
    busy: false,
    status: 'idle',
    authorized: true,
    hasSelection: false,
    stepNumber: null,
    totalSteps: null,
    instruction: '',
    source: null,
    suggestions: [],
    selectionPreview: '',
    reason: '',
    message: '',
    resumable: false,
  }

  const el = (tag, className, text) => {
    const node = doc.createElement(tag)
    if (className) node.className = className
    if (text != null) node.textContent = text
    return node
  }

  const container = el('section', 'osg-root')
  container.setAttribute('aria-label', guideText(current.language).regionLabel)

  // Top capsule bar
  const bar = el('div', 'osg-bar')
  const badge = el('span', 'osg-badge')
  const actions = el('div', 'osg-actions')

  const teachBtn = el('button', 'osg-btn')
  teachBtn.type = 'button'
  teachBtn.dataset.osgAction = 'teachNext'

  const suggestBtn = el('button', 'osg-btn')
  suggestBtn.type = 'button'
  suggestBtn.dataset.osgAction = 'suggestWindow'

  const selectionBtn = el('button', 'osg-btn')
  selectionBtn.type = 'button'
  selectionBtn.dataset.osgAction = 'fromSelection'

  const resumeBtn = el('button', 'osg-btn osg-btn-primary')
  resumeBtn.type = 'button'
  resumeBtn.dataset.osgAction = 'resume'

  const stopBtn = el('button', 'osg-btn osg-btn-stop')
  stopBtn.type = 'button'
  stopBtn.dataset.osgAction = 'stop'

  actions.append(teachBtn, suggestBtn, selectionBtn, resumeBtn, stopBtn)
  bar.append(badge, actions)

  // Inline goal form for "圈出下一步"
  const goalForm = el('form', 'osg-goal-form')
  goalForm.hidden = true
  const goalInput = el('input', 'osg-goal-input')
  goalInput.type = 'text'
  goalInput.maxLength = 600
  goalInput.autocomplete = 'off'
  const goalSubmit = el('button', 'osg-btn osg-btn-primary')
  goalSubmit.type = 'submit'
  goalForm.append(goalInput, goalSubmit)

  // Status / instruction / error line
  const statusLine = el('div', 'osg-status-line')
  statusLine.hidden = true
  const stepPill = el('span', 'osg-step-pill')
  const messageEl = el('p', 'osg-message')
  statusLine.append(stepPill, messageEl)

  const subnoteEl = el('p', 'osg-subnote')
  subnoteEl.hidden = true

  const excerptEl = el('div', 'osg-selection-excerpt')
  excerptEl.setAttribute('dir', 'auto')
  excerptEl.hidden = true

  // 1–2 read-only suggestion cards
  const suggestionsBox = el('div', 'osg-suggestions')
  suggestionsBox.dataset.osgSuggestions = 'true'
  suggestionsBox.hidden = true

  container.append(bar, goalForm, statusLine, subnoteEl, excerptEl, suggestionsBox)
  root.append(container)

  function showLocalError(error) {
    if (disposed) return
    const text = error?.message || String(error || '')
    if (!text) return
    update({ active: false, busy: false, status: 'error', message: text, suggestions: [] })
  }

  function invoke(fn, fallbackAction, payload) {
    try {
      const result = typeof fn === 'function' ? fn(payload) : defaultBridgeCall(fallbackAction, payload)
      if (result && typeof result.then === 'function') {
        result.catch((err) => showLocalError(err))
      }
    } catch (err) {
      showLocalError(err)
    }
  }

  const onTeachClick = () => {
    if (disposed || current.busy) return
    const existingGoal = String(goalInput.value || '').trim()
    if (goalOpen && existingGoal) {
      goalOpen = false
      invoke(callbacks.onTeachNext, 'teachNext', { goal: existingGoal, entry: 'capsule' })
      render()
      return
    }
    goalOpen = !goalOpen
    render()
    if (goalOpen) goalInput.focus?.()
  }

  const onGoalSubmit = (event) => {
    event?.preventDefault?.()
    if (disposed || current.busy) return
    const goal = String(goalInput.value || '').trim()
    if (!goal) {
      goalInput.focus?.()
      return
    }
    goalOpen = false
    goalInput.value = ''
    render()
    invoke(callbacks.onTeachNext, 'teachNext', { goal, entry: 'capsule' })
  }

  const onSuggestClick = () => {
    if (disposed || current.busy) return
    goalOpen = false
    render()
    invoke(callbacks.onSuggestWindow, 'suggestWindow', { entry: 'capsule' })
  }

  const onSelectionClick = () => {
    if (disposed || current.busy || !current.hasSelection) return
    goalOpen = false
    render()
    invoke(callbacks.onFromSelection, 'fromSelection', { entry: 'capsule' })
  }

  const onResumeClick = () => {
    if (disposed || current.busy) return
    invoke(callbacks.onResume, 'resume', { entry: 'capsule' })
  }

  const onStopClick = () => {
    if (disposed) return
    goalOpen = false
    if (current.active || current.busy) {
      invoke(callbacks.onStop, 'stop', { reason: 'user_cancelled' })
    } else {
      invoke(callbacks.onDismiss, 'stop', { reason: 'dismiss' })
      update({ status: 'idle', message: '', reason: '', suggestions: [], selectionPreview: '' })
    }
  }

  const onKeyDown = (event) => {
    if (disposed || event?.key !== 'Escape') return
    if (goalOpen) {
      goalOpen = false
      render()
      return
    }
    if (current.active || current.busy || current.status === 'suggestions') {
      event.preventDefault?.()
      invoke(callbacks.onStop, 'stop', { reason: 'escape' })
    }
  }

  teachBtn.addEventListener('click', onTeachClick)
  goalForm.addEventListener('submit', onGoalSubmit)
  suggestBtn.addEventListener('click', onSuggestClick)
  selectionBtn.addEventListener('click', onSelectionClick)
  resumeBtn.addEventListener('click', onResumeClick)
  stopBtn.addEventListener('click', onStopClick)
  container.addEventListener('keydown', onKeyDown)

  function render() {
    if (disposed) return
    const L = guideText(current.language)
    const active = Boolean(current.active || current.busy)
    const canAct = Boolean(current.authorized !== false && !current.busy)

    container.setAttribute('aria-label', L.regionLabel)
    container.dataset.status = current.status || 'idle'
    container.dataset.compact = String(Boolean(current.compact))
    container.dataset.readonly = 'true'

    badge.textContent = current.status === 'guiding' ? L.badgeGuiding : L.badgeReadOnly

    teachBtn.textContent = L.teachNext
    suggestBtn.textContent = L.suggestWindow
    selectionBtn.textContent = L.fromSelection
    resumeBtn.textContent = L.resume
    stopBtn.textContent = active ? L.stop : L.dismiss
    goalInput.placeholder = L.goalPlaceholder
    goalSubmit.textContent = L.goalSubmit

    const showTriggers = !active
    teachBtn.hidden = !showTriggers
    suggestBtn.hidden = !showTriggers
    selectionBtn.hidden = !showTriggers || Boolean(current.compact)
    teachBtn.disabled = !canAct
    suggestBtn.disabled = !canAct
    selectionBtn.disabled = !canAct || !current.hasSelection
    selectionBtn.title = current.hasSelection ? '' : L.noSelectionHint

    resumeBtn.hidden = !(current.status === 'paused' && current.resumable)
    // In narrowed capsule mode, control/read-only state and Stop button stay visible whenever active.
    stopBtn.hidden = !active && !['error', 'exited', 'complete'].includes(current.status)

    goalForm.hidden = !goalOpen || active

    const bodyText = current.status === 'guiding' ? current.instruction || current.message : current.message
    const showStatus = Boolean(bodyText)
    statusLine.hidden = !showStatus
    statusLine.setAttribute('role', current.status === 'error' ? 'alert' : 'status')
    statusLine.setAttribute('aria-live', current.status === 'error' ? 'assertive' : 'polite')
    if (current.status === 'guiding' && Number.isInteger(current.stepNumber) && current.stepNumber > 0) {
      stepPill.hidden = false
      stepPill.textContent = L.stepPrefix(current.stepNumber)
    } else {
      stepPill.hidden = true
      stepPill.textContent = ''
    }
    messageEl.textContent = bodyText || ''

    const showSubnote = !current.compact && (active || current.status === 'suggestions' || current.status === 'complete')
    subnoteEl.hidden = !showSubnote
    subnoteEl.textContent =
      current.status === 'suggestions'
        ? current.source === 'selection'
          ? L.sourceSelection
          : L.sourceWindow
        : L.noControlNote

    const hasExcerpt = !current.compact && Boolean(current.selectionPreview)
    excerptEl.hidden = !hasExcerpt
    excerptEl.textContent = hasExcerpt ? current.selectionPreview : ''

    const list =
      !current.compact && current.status === 'suggestions' && Array.isArray(current.suggestions)
        ? current.suggestions.slice(0, 2)
        : []
    suggestionsBox.replaceChildren()
    suggestionsBox.hidden = list.length === 0
    for (const item of list) {
      const card = el('button', 'osg-suggestion')
      card.type = 'button'
      card.dataset.suggestionId = String(item.id || '')
      const title = el('span', 'osg-suggestion-title', item.title || '')
      const detail = el('span', 'osg-suggestion-detail', item.detail || '')
      card.append(title, detail)
      card.addEventListener('click', () => {
        if (disposed || current.busy) return
        invoke(callbacks.onSelectSuggestion, 'chooseSuggestion', item)
      })
      suggestionsBox.append(card)
    }
  }

  function update(patch = {}) {
    if (disposed || !patch || typeof patch !== 'object') return current
    current = {
      ...current,
      ...patch,
      suggestions: Array.isArray(patch.suggestions) ? patch.suggestions.slice(0, 2) : current.suggestions,
    }
    if (patch.status === 'need_goal') {
      goalOpen = true
    } else if (current.active || current.busy) {
      goalOpen = false
    }
    render()
    if (patch.status === 'need_goal') goalInput.focus?.()
    return current
  }

  function dispose() {
    if (disposed) return
    disposed = true
    teachBtn.removeEventListener('click', onTeachClick)
    goalForm.removeEventListener('submit', onGoalSubmit)
    suggestBtn.removeEventListener('click', onSuggestClick)
    selectionBtn.removeEventListener('click', onSelectionClick)
    resumeBtn.removeEventListener('click', onResumeClick)
    stopBtn.removeEventListener('click', onStopClick)
    container.removeEventListener('keydown', onKeyDown)
    container.remove()
  }

  render()

  return {
    element: container,
    update,
    dispose,
    getState: () => ({ ...current }),
  }
}
