// Browser-compatible reasoning effort & local dual-brain slot indicator.
// Zero Node.js imports; communicates solely via injected callbacks or window.sky.

const STYLE_ID = 'skydive-model-effort-style'

const STYLE_CSS = `
.sd-effort {
  font-family: inherit;
  color: var(--text, #1c2430);
  background: var(--surface, rgba(255, 255, 255, 0.86));
  border: 1px solid var(--line, rgba(28, 36, 48, 0.14));
  border-radius: 10px;
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  font-size: 12px;
  line-height: 1.45;
}
.sd-effort-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.sd-effort-title {
  font-weight: 600;
  font-size: 12px;
}
.sd-effort-badges {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.sd-effort-badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 7px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 500;
  border: 1px solid var(--line, rgba(28, 36, 48, 0.16));
  background: var(--bg, rgba(28, 36, 48, 0.04));
  color: var(--text, #1c2430);
}
.sd-effort-badge[data-tone="active"] {
  border-color: var(--blue, #2563eb);
  color: var(--blue, #2563eb);
}
.sd-effort-badge[data-tone="local"] {
  border-color: rgba(16, 124, 65, 0.35);
  color: #107c41;
}
.sd-effort-badge[data-tone="warn"] {
  border-color: rgba(196, 81, 0, 0.4);
  color: #b45309;
}
.sd-effort-controls {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.sd-effort-btn {
  appearance: none;
  border: 1px solid var(--line, rgba(28, 36, 48, 0.2));
  background: transparent;
  color: inherit;
  border-radius: 6px;
  padding: 4px 9px;
  font: inherit;
  cursor: pointer;
  transition: background-color 120ms ease, border-color 120ms ease;
}
.sd-effort-btn:hover:not(:disabled) {
  border-color: var(--blue, #2563eb);
}
.sd-effort-btn:focus-visible {
  outline: 2px solid var(--blue, #2563eb);
  outline-offset: 1px;
}
.sd-effort-btn[aria-pressed="true"] {
  background: var(--blue, #2563eb);
  border-color: var(--blue, #2563eb);
  color: #fff;
}
.sd-effort-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.sd-effort-note {
  color: var(--muted, #5c6675);
  font-size: 11px;
}
.sd-effort-slots {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  padding-top: 6px;
  border-top: 1px solid var(--line, rgba(28, 36, 48, 0.1));
  font-size: 11px;
  color: var(--muted, #5c6675);
}
.sd-effort-error {
  color: #b91c1c;
  font-size: 11px;
}
@media (prefers-reduced-motion: reduce) {
  .sd-effort-btn {
    transition: none;
  }
}
`

const LABELS = {
  zh: {
    title: '推理档位',
    auto: '自动',
    off: '关闭',
    low: '低',
    medium: '中',
    high: '高',
    effectivePrefix: '实际生效：',
    notSent: '未传送参数',
    localOnly: '仅本机处理',
    complex: '复杂任务',
    simple: '简单任务',
    unsupported: '当前服务不支持推理档位参数，已省略传参并保留所选模型。',
    simpleAuto: '简单任务自动使用低推理以降低首动作等待。',
    complexAuto: '复杂任务可按需切换档位；当前按实际生效值执行。',
    clamped: '所选档位超出当前模型范围，已自动调整到支持的档位。',
    selected: '按当前所选档位执行，不自动更换模型或供应商。',
    interrupted: '本地推理服务已中断，已停止排队请求。',
    singleSlot: '当前本地服务仅单槽，未启用同服务并发双脑。',
    retry: '重检服务',
  },
  en: {
    title: 'Reasoning Effort',
    auto: 'Auto',
    off: 'Off',
    low: 'Low',
    medium: 'Medium',
    high: 'High',
    effectivePrefix: 'Effective: ',
    notSent: 'Omitted',
    localOnly: 'Local only',
    complex: 'Complex',
    simple: 'Simple',
    unsupported: 'Current service does not support effort parameters; omitted while keeping your selected model.',
    simpleAuto: 'Simple task uses low reasoning to reduce first-action latency.',
    complexAuto: 'Complex task exposes selectable levels and shows the effective value.',
    clamped: 'Requested level is outside this model range; clamped to the nearest supported level.',
    selected: 'Using your selected effort level without switching provider or model.',
    interrupted: 'Local inference service interrupted; queued requests were cancelled.',
    singleSlot: 'Local service is single-slot; concurrent same-host dual brain is disabled.',
    retry: 'Recheck',
  },
}

function copy(locale) {
  return locale === 'en' ? LABELS.en : LABELS.zh
}

export function describeEffortState(state = {}, locale = 'zh') {
  const t = copy(locale)
  const supported = Boolean(state.supported && Array.isArray(state.options) && state.options.length > 0)
  const requested = state.requested || 'auto'
  const effective = supported ? state.effective || null : null
  const choices = supported ? ['auto', ...state.options] : []
  const effectiveLabel = effective
    ? t.effectivePrefix + (t[effective] || effective)
    : t.effectivePrefix + t.notSent

  let note = t.unsupported
  if (supported) {
    if (state.adjusted || state.reason === 'clamped-to-supported') note = t.clamped
    else if (requested === 'auto' && state.complexity === 'simple') note = t.simpleAuto
    else if (requested === 'auto' && state.complexity === 'complex') note = t.complexAuto
    else note = t.selected
  }

  const slotBadges = []
  const dual = state.localDual || null
  if (dual) {
    const cap = dual.capabilities || dual
    if (dual.healthy === false || dual.status === 'interrupted') {
      slotBadges.push({ text: t.interrupted, tone: 'warn' })
    } else if (cap.supportsMultiSlot) {
      const pCtx = Math.round((cap.plannerContextTokens || 32768) / 1024) + 'K'
      const dCtx = Math.round((cap.decisionContextTokens || 8192) / 1024) + 'K'
      const pConc = cap.maxConcurrentPlanner || 1
      const dConc = cap.maxConcurrentDecision || 1
      slotBadges.push({
        text: locale === 'en'
          ? `Planner ${pCtx} (x${pConc}) · Decision ${dCtx} (x${dConc})`
          : `规划槽 ${pCtx} (并发 ${pConc}) · 决策槽 ${dCtx} (并发 ${dConc})`,
        tone: 'active',
      })
    } else if (cap.localBoundaryValid !== false) {
      slotBadges.push({ text: t.singleSlot, tone: 'warn' })
    }
  }

  return {
    title: t.title,
    supported,
    requested,
    effective,
    choices: choices.map((value) => ({ value, label: t[value] || value, active: requested === value })),
    effectiveLabel,
    complexityLabel: state.complexity ? (state.complexity === 'complex' ? t.complex : t.simple) : '',
    localLabel: state.local ? t.localOnly : '',
    modelLabel: state.model ? String(state.model) : '',
    note,
    slotBadges,
    interrupted: Boolean(dual && (dual.healthy === false || dual.status === 'interrupted')),
    error: state.error ? String(state.error) : '',
  }
}

function ensureStyle(doc) {
  if (!doc?.head || doc.getElementById?.(STYLE_ID)) return
  const style = doc.createElement('style')
  style.id = STYLE_ID
  style.textContent = STYLE_CSS
  doc.head.appendChild(style)
}

export function mountModelEffort(root, callbacks = {}) {
  if (!root || typeof root.appendChild !== 'function') {
    throw Error('mountModelEffort requires a valid DOM container')
  }
  const doc = root.ownerDocument || globalThis.document
  ensureStyle(doc)

  let current = {
    locale: callbacks.locale || 'zh',
    supported: false,
    options: [],
    requested: 'auto',
    effective: null,
    complexity: 'simple',
    local: false,
    model: '',
    reason: '',
    adjusted: false,
    localDual: null,
    error: '',
  }
  let disposed = false

  const container = doc.createElement('section')
  container.className = 'sd-effort'
  container.setAttribute('role', 'region')
  container.setAttribute('aria-label', copy(current.locale).title)

  const head = doc.createElement('div')
  head.className = 'sd-effort-head'
  const titleEl = doc.createElement('span')
  titleEl.className = 'sd-effort-title'
  const badgesEl = doc.createElement('div')
  badgesEl.className = 'sd-effort-badges'
  head.appendChild(titleEl)
  head.appendChild(badgesEl)

  const controlsEl = doc.createElement('div')
  controlsEl.className = 'sd-effort-controls'
  controlsEl.setAttribute('role', 'group')

  const noteEl = doc.createElement('div')
  noteEl.className = 'sd-effort-note'

  const slotsEl = doc.createElement('div')
  slotsEl.className = 'sd-effort-slots'

  const errorEl = doc.createElement('div')
  errorEl.className = 'sd-effort-error'
  errorEl.setAttribute('role', 'alert')

  container.appendChild(head)
  container.appendChild(controlsEl)
  container.appendChild(noteEl)
  container.appendChild(slotsEl)
  container.appendChild(errorEl)
  root.appendChild(container)

  const emitChange = async (value) => {
    if (disposed) return
    current = { ...current, requested: value, error: '' }
    render()
    try {
      if (typeof callbacks.onChange === 'function') {
        const next = await callbacks.onChange(value)
        if (!disposed && next && typeof next === 'object') {
          current = { ...current, ...next, error: '' }
          render()
        }
      } else if (typeof globalThis.window?.sky?.call === 'function') {
        const next = await globalThis.window.sky.call('setModelEffort', { requested: value })
        if (!disposed && next && typeof next === 'object') {
          current = { ...current, ...next, error: '' }
          render()
        }
      }
    } catch (err) {
      if (disposed) return
      current = { ...current, error: String(err?.message || err) }
      callbacks.onError?.(err)
      render()
    }
  }

  const onKeyDown = (event) => {
    if (disposed || !['ArrowLeft', 'ArrowRight'].includes(event.key)) return
    const buttons = [...controlsEl.querySelectorAll('button:not(:disabled)')]
    const idx = buttons.indexOf(doc.activeElement)
    if (idx === -1 || buttons.length < 2) return
    event.preventDefault()
    const nextIdx = (idx + (event.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length
    buttons[nextIdx].focus()
  }
  controlsEl.addEventListener('keydown', onKeyDown)

  function makeBadge(text, tone = '') {
    const span = doc.createElement('span')
    span.className = 'sd-effort-badge'
    if (tone) span.dataset.tone = tone
    span.textContent = text
    return span
  }

  function render() {
    if (disposed) return
    const view = describeEffortState(current, current.locale)
    const t = copy(current.locale)
    container.setAttribute('aria-label', view.title)
    titleEl.textContent = view.modelLabel ? `${view.title} · ${view.modelLabel}` : view.title

    badgesEl.replaceChildren()
    if (view.complexityLabel) badgesEl.appendChild(makeBadge(view.complexityLabel))
    badgesEl.appendChild(makeBadge(view.effectiveLabel, view.effective ? 'active' : 'warn'))
    if (view.localLabel) badgesEl.appendChild(makeBadge(view.localLabel, 'local'))

    controlsEl.replaceChildren()
    controlsEl.hidden = !view.supported
    if (view.supported) {
      for (const choice of view.choices) {
        const btn = doc.createElement('button')
        btn.type = 'button'
        btn.className = 'sd-effort-btn'
        btn.textContent = choice.label
        btn.dataset.effort = choice.value
        btn.setAttribute('aria-pressed', choice.active ? 'true' : 'false')
        btn.addEventListener('click', () => void emitChange(choice.value))
        controlsEl.appendChild(btn)
      }
    }

    noteEl.textContent = view.note

    slotsEl.replaceChildren()
    slotsEl.hidden = view.slotBadges.length === 0
    for (const item of view.slotBadges) {
      slotsEl.appendChild(makeBadge(item.text, item.tone))
    }
    if (view.interrupted && typeof callbacks.onRetryHealth === 'function') {
      const retry = doc.createElement('button')
      retry.type = 'button'
      retry.className = 'sd-effort-btn'
      retry.textContent = t.retry
      retry.addEventListener('click', () => void callbacks.onRetryHealth())
      slotsEl.appendChild(retry)
    }

    errorEl.textContent = view.error
    errorEl.hidden = !view.error
  }

  const unlisten = typeof callbacks.listen === 'function'
    ? callbacks.listen('modelEffortChanged', (patch) => {
        if (!disposed && patch && typeof patch === 'object') {
          current = { ...current, ...patch }
          render()
        }
      })
    : null

  render()

  return {
    element: container,
    update(patch = {}) {
      if (disposed) return
      current = { ...current, ...patch }
      render()
    },
    getState() {
      return { ...current, view: describeEffortState(current, current.locale) }
    },
    dispose() {
      if (disposed) return
      disposed = true
      controlsEl.removeEventListener('keydown', onKeyDown)
      if (typeof unlisten === 'function') unlisten()
      container.remove?.()
    },
  }
}
