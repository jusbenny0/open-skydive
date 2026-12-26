// Minimal floating capsule, reply bubble, and approval-slot UI component.
// Browser-compatible pure ESM; never accesses Node APIs, user files, or OS permissions.

export const CAPSULE_STATES = Object.freeze([
  'idle',
  'listening',
  'planning',
  'running',
  'review',
  'takeover',
  'done',
  'error',
])

export const CAPSULE_THEMES = Object.freeze(['auto', 'light', 'dark'])
export const CAPSULE_SIZES = Object.freeze(['compact', 'standard', 'large'])

const STRINGS = {
  zh: {
    brand: 'Open Skydive',
    idle: '待机',
    listening: '听写中',
    planning: '规划中',
    running: '执行中',
    review: '待确认',
    takeover: '用户接管',
    done: '已完成',
    error: '已失败',
    idleHint: '随时说话或展开面板',
    desktopOn: '桌面控制中',
    guideOn: '仅标注模式',
    micStart: '开始说话',
    micStop: '停止收音',
    stop: '停止',
    stopTitle: '立即停止当前动作 (Esc)',
    expand: '展开完整面板',
    narrow: '收窄为胶囊',
    hideToTray: '隐藏到托盘',
    hideToTrayTitle: '隐藏到托盘（停止收音、屏幕采集与桥接）',
    dismiss: '收起气泡',
    approve: '确认执行',
    deny: '取消',
    resume: '继续执行',
    revise: '修改任务',
    recipient: '收件人',
    countdown: (s) => `${s} 秒后自动执行 — 移动鼠标或按 Esc 取消`,
    reviewFallback: '请核对拟执行的桌面动作与目标窗口。',
    takeoverFallback: '已暂停并交还控制权。准备好后可继续或修改任务。',
    uncertainWarning: '上一步操作可能已部分生效，请先核对屏幕再继续。',
    approvalOpenPanel: '在完整面板中查看',
  },
  en: {
    brand: 'Open Skydive',
    idle: 'Idle',
    listening: 'Listening',
    planning: 'Planning',
    running: 'Running',
    review: 'Needs approval',
    takeover: 'User takeover',
    done: 'Done',
    error: 'Failed',
    idleHint: 'Speak or open full panel',
    desktopOn: 'Desktop active',
    guideOn: 'Guide only',
    micStart: 'Start listening',
    micStop: 'Stop listening',
    stop: 'Stop',
    stopTitle: 'Stop immediately (Esc)',
    expand: 'Expand full panel',
    narrow: 'Narrow to capsule',
    hideToTray: 'Hide to tray',
    hideToTrayTitle: 'Hide to tray (stops mic, screen capture, and bridge)',
    dismiss: 'Dismiss bubble',
    approve: 'Confirm',
    deny: 'Cancel',
    resume: 'Continue',
    revise: 'Revise',
    recipient: 'Recipient',
    countdown: (s) => `Auto-approving in ${s}s — move pointer or press Esc to cancel`,
    reviewFallback: 'Review the proposed desktop action and target window.',
    takeoverFallback: 'Paused so you have control. Continue or revise when ready.',
    uncertainWarning: 'The previous step may have partially taken effect. Check the screen first.',
    approvalOpenPanel: 'Open full panel',
  },
  es: {
    brand: 'Open Skydive',
    idle: 'En espera',
    listening: 'Escuchando',
    planning: 'Planificando',
    running: 'Ejecutando',
    review: 'Pendiente de confirmación',
    takeover: 'Control del usuario',
    done: 'Completado',
    error: 'Error',
    idleHint: 'Habla o abre el panel completo',
    desktopOn: 'Escritorio activo',
    guideOn: 'Solo anotación',
    micStart: 'Empezar a escuchar',
    micStop: 'Dejar de escuchar',
    stop: 'Detener',
    stopTitle: 'Detener de inmediato (Esc)',
    expand: 'Expandir panel completo',
    narrow: 'Contraer a cápsula',
    hideToTray: 'Ocultar en la bandeja',
    hideToTrayTitle: 'Ocultar en la bandeja (detiene micrófono, captura y puente)',
    dismiss: 'Cerrar burbuja',
    approve: 'Confirmar',
    deny: 'Cancelar',
    resume: 'Continuar',
    revise: 'Modificar tarea',
    recipient: 'Destinatario',
    countdown: (s) => `Confirmación automática en ${s}s — mueve el puntero o pulsa Esc`,
    reviewFallback: 'Revisa la acción propuesta y la ventana de destino.',
    takeoverFallback: 'En pausa bajo tu control. Continúa o modifica cuando estés listo.',
    uncertainWarning: 'El paso anterior pudo aplicarse parcialmente. Revisa la pantalla primero.',
    approvalOpenPanel: 'Abrir panel completo',
  },
}

const ICONS = {
  logo: '<svg viewBox="0 0 24 24" aria-hidden="true" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" fill="none"><path fill="currentColor" stroke="none" d="M2 11.4C2.4 5.8 6.5 2.2 12 2.2S21.6 5.8 22 11.4c-2.3-1.9-4.5-1.6-6.5 0-2.1-1.9-4.8-1.9-7 0-2-1.6-4.3-1.9-6.5 0Z"/><path d="m3.2 13 7.6 7.3a1.6 1.6 0 0 0 2.4 0l7.6-7.3M9 13l3 7 3-7"/></svg>',
  mic: '<svg viewBox="0 0 24 24" aria-hidden="true" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" fill="none"><rect x="9" y="2" width="6" height="13" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v4"/></svg>',
  stop: '<svg viewBox="0 0 24 24" aria-hidden="true" fill="currentColor"><rect x="5" y="5" width="14" height="14" rx="3"/></svg>',
  expand: '<svg viewBox="0 0 24 24" aria-hidden="true" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" fill="none"><path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/></svg>',
  tray: '<svg viewBox="0 0 24 24" aria-hidden="true" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" fill="none"><path d="M4 17h16M12 4v9m-4-4 4 4 4-4"/></svg>',
  close: '<svg viewBox="0 0 24 24" aria-hidden="true" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" fill="none"><path d="m6 6 12 12M18 6 6 18"/></svg>',
  play: '<svg viewBox="0 0 24 24" aria-hidden="true" fill="currentColor"><path d="M7 4v16l13-8Z"/></svg>',
}

export function normalizeCapsuleLanguage(language) {
  if (language === true) return 'en'
  if (language === false || language == null) return 'zh'
  const raw = String(language).toLowerCase()
  if (raw.startsWith('es')) return 'es'
  if (raw.startsWith('en')) return 'en'
  return 'zh'
}

export function capsuleStrings(language = 'zh') {
  return STRINGS[normalizeCapsuleLanguage(language)]
}

function cleanText(value) {
  return typeof value === 'string' ? value.trim() : ''
}

// Pure mapping from Open Skydive session + audio + live snapshots into the 8 canonical capsule states.
export function deriveCapsuleState(snapshot = {}) {
  const phase = typeof snapshot.phase === 'string' ? snapshot.phase : 'idle'
  const livePaused = Boolean(snapshot.liveState?.paused?.active || snapshot.livePaused?.active)
  const micActive = Boolean(
    snapshot.micOn ||
      snapshot.dictating ||
      snapshot.pttState === 'holding' ||
      snapshot.globalPttState === 'holding' ||
      snapshot.liveState?.micActive,
  )
  const committingVoice = Boolean(
    snapshot.pttState === 'committing' ||
      snapshot.globalPttState === 'committing' ||
      snapshot.pttState === 'arming' ||
      snapshot.globalPttState === 'starting',
  )

  let state = 'idle'
  if (CAPSULE_STATES.includes(snapshot.capsuleState)) {
    state = snapshot.capsuleState
  } else if (phase === 'review') {
    state = 'review'
  } else if (micActive) {
    state = 'listening'
  } else if (phase === 'paused' || livePaused) {
    state = 'takeover'
  } else if (phase === 'thinking' || committingVoice) {
    state = 'planning'
  } else if (phase === 'running') {
    state = 'running'
  } else if (phase === 'error') {
    state = 'error'
  } else if (phase === 'done') {
    state = 'done'
  }

  const desktopActive = Boolean(snapshot.desktop || snapshot.desktopActive)
  const guideOnly = Boolean(snapshot.guide)
  const canStop = Boolean(
    snapshot.canStop ??
      (state === 'listening' ||
        state === 'planning' ||
        state === 'running' ||
        state === 'review' ||
        state === 'takeover' ||
        desktopActive),
  )

  const partialTranscript = cleanText(snapshot.partialTranscript)
  const replyText = cleanText(
    snapshot.replyText ??
      snapshot.text ??
      (livePaused ? snapshot.liveState?.paused?.goal || snapshot.livePaused?.goal : ''),
  )
  const stepText = cleanText(snapshot.stepText ?? snapshot.voiceStage)
  const reviewReason = cleanText(
    snapshot.reviewReason ??
      snapshot.review ??
      snapshot.messageReview?.text ??
      snapshot.backgroundApproval?.reason,
  )
  const recipient = cleanText(snapshot.recipient ?? snapshot.messageReview?.recipient)
  const countdownMs = Number.isFinite(snapshot.countdownMs) && snapshot.countdownMs > 0 ? snapshot.countdownMs : 0
  const uncertain = Boolean(snapshot.uncertain || snapshot.liveState?.paused?.uncertain || snapshot.livePaused?.uncertain)
  const canRevise = Boolean(snapshot.canRevise ?? (state === 'takeover' && (snapshot.canRevise !== false || livePaused)))
  const approveLabel = cleanText(snapshot.approveLabel)
  const denyLabel = cleanText(snapshot.denyLabel)

  const hasBubbleContent = Boolean(
    state === 'review' ||
      state === 'takeover' ||
      state === 'error' ||
      (state === 'listening' && partialTranscript) ||
      (state === 'done' && replyText) ||
      ((state === 'planning' || state === 'running') && (replyText || stepText)),
  )

  return {
    state,
    phase,
    desktopActive,
    guideOnly,
    micActive,
    canStop,
    scope: cleanText(snapshot.scope),
    stepText,
    partialTranscript,
    replyText,
    reviewId: snapshot.id ?? snapshot.reviewId ?? null,
    reviewReason,
    recipient,
    countdownMs,
    approveLabel,
    denyLabel,
    uncertain,
    canRevise,
    hasBubbleContent,
    allowDismiss: state !== 'review' && state !== 'takeover',
    urgent: state === 'review' || state === 'error',
  }
}

function el(doc, tag, className, attrs = {}) {
  const node = doc.createElement(tag)
  if (className) node.className = className
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null) continue
    if (k === 'text') node.textContent = v
    else if (k === 'html') node.innerHTML = v
    else node.setAttribute(k, String(v))
  }
  return node
}

export function mountCapsule(root, callbacks = {}, options = {}) {
  if (!root) throw Error('mountCapsule requires a container element')
  const doc = root.ownerDocument ?? globalThis.document
  if (!doc) throw Error('mountCapsule requires a DOM document')

  let prefs = {
    mode: options.mode === 'panel' ? 'panel' : 'capsule',
    theme: CAPSULE_THEMES.includes(options.theme) ? options.theme : 'auto',
    size: CAPSULE_SIZES.includes(options.size) ? options.size : 'standard',
    language: normalizeCapsuleLanguage(options.language ?? 'zh'),
    popoverDirection: options.popoverDirection === 'up' ? 'up' : 'down',
    reducedMotion: options.reducedMotion === true,
  }

  let currentView = deriveCapsuleState(options.initialState ?? {})
  let bubbleDismissedKey = null
  let disposed = false
  let adoptedReviewEl = null
  let reviewPlaceholder = null
  let externalReviewEl = options.existingReviewEl ?? null

  const shell = el(doc, 'section', 'skydive-capsule-root', {
    role: 'region',
    'aria-label': capsuleStrings(prefs.language).brand,
  })
  const stack = el(doc, 'div', 'skydive-capsule-stack')

  // Floating reply / approval / takeover bubble.
  const bubble = el(doc, 'div', 'skydive-capsule-bubble', {
    role: 'status',
    'aria-live': 'polite',
  })
  bubble.hidden = true

  const bubbleHead = el(doc, 'div', 'skydive-capsule-bubble-head')
  const bubbleTag = el(doc, 'span', 'skydive-capsule-bubble-tag')
  const dismissBtn = el(doc, 'button', 'skydive-capsule-icon-btn skydive-capsule-dismiss', {
    type: 'button',
    html: ICONS.close,
  })
  bubbleHead.append(bubbleTag, dismissBtn)

  const bubbleBody = el(doc, 'div', 'skydive-capsule-bubble-body', { dir: 'auto' })
  const warningEl = el(doc, 'p', 'skydive-capsule-warning', { role: 'alert' })
  warningEl.hidden = true

  // Reusable approval slot: adopts existing #review DOM node when provided, or renders inline fallback.
  const approvalBox = el(doc, 'div', 'skydive-capsule-approval')
  approvalBox.hidden = true
  const approvalSlot = el(doc, 'div', 'skydive-capsule-approval-slot')
  const approvalInline = el(doc, 'div', 'skydive-capsule-approval-inline')
  const approvalRecipient = el(doc, 'div', 'skydive-capsule-recipient')
  approvalRecipient.hidden = true
  const approvalWhy = el(doc, 'p', 'skydive-capsule-why', { dir: 'auto' })
  const approvalActions = el(doc, 'div', 'skydive-capsule-actions')
  const denyBtn = el(doc, 'button', 'skydive-capsule-btn skydive-capsule-deny', { type: 'button' })
  const allowBtn = el(doc, 'button', 'skydive-capsule-btn skydive-capsule-btn-solid skydive-capsule-allow', {
    type: 'button',
  })
  approvalActions.append(denyBtn, allowBtn)
  approvalInline.append(approvalRecipient, approvalWhy, approvalActions)
  approvalBox.append(approvalSlot, approvalInline)

  // Takeover action row (Resume / Revise).
  const takeoverActions = el(doc, 'div', 'skydive-capsule-actions skydive-capsule-takeover-actions')
  takeoverActions.hidden = true
  const resumeBtn = el(doc, 'button', 'skydive-capsule-btn skydive-capsule-btn-solid skydive-capsule-resume', {
    type: 'button',
  })
  const reviseBtn = el(doc, 'button', 'skydive-capsule-btn skydive-capsule-revise', { type: 'button' })
  takeoverActions.append(resumeBtn, reviseBtn)

  // Optional lightweight slot for sibling modules (e.g. progress receipts or companion).
  const extensionSlot = el(doc, 'div', 'skydive-capsule-extension-slot')
  extensionSlot.hidden = true

  bubble.append(bubbleHead, bubbleBody, warningEl, approvalBox, takeoverActions, extensionSlot)

  // Minimal capsule pill bar.
  const pill = el(doc, 'div', 'skydive-capsule-pill', {
    role: 'toolbar',
  })
  const badge = el(doc, 'div', 'skydive-capsule-status', { 'data-drag': 'true' })
  const dot = el(doc, 'span', 'skydive-capsule-dot', { 'aria-hidden': 'true' })
  const logo = el(doc, 'span', 'skydive-capsule-logo', { html: ICONS.logo, 'aria-hidden': 'true' })
  const textWrap = el(doc, 'span', 'skydive-capsule-label-wrap')
  const stateLabel = el(doc, 'span', 'skydive-capsule-state-label')
  const subLabel = el(doc, 'span', 'skydive-capsule-sub-label')
  subLabel.hidden = true
  textWrap.append(stateLabel, subLabel)

  const wave = el(doc, 'span', 'skydive-capsule-wave', { 'aria-hidden': 'true' })
  for (let i = 0; i < 4; i++) wave.append(el(doc, 'b'))
  wave.hidden = true

  badge.append(dot, logo, textWrap, wave)

  const controls = el(doc, 'div', 'skydive-capsule-controls')
  const micBtn = el(doc, 'button', 'skydive-capsule-icon-btn skydive-capsule-mic', {
    type: 'button',
    'aria-pressed': 'false',
    html: ICONS.mic,
  })
  const stopBtn = el(doc, 'button', 'skydive-capsule-stop', { type: 'button' })
  const stopIcon = el(doc, 'span', 'skydive-capsule-btn-icon', { html: ICONS.stop, 'aria-hidden': 'true' })
  const stopText = el(doc, 'span', 'skydive-capsule-stop-text')
  stopBtn.append(stopIcon, stopText)
  stopBtn.hidden = true

  const expandBtn = el(doc, 'button', 'skydive-capsule-icon-btn skydive-capsule-expand', {
    type: 'button',
    html: ICONS.expand,
  })
  const trayBtn = el(doc, 'button', 'skydive-capsule-icon-btn skydive-capsule-tray', {
    type: 'button',
    html: ICONS.tray,
  })

  controls.append(micBtn, stopBtn, expandBtn, trayBtn)
  pill.append(badge, controls)

  stack.append(pill, bubble)
  shell.append(stack)
  root.append(shell)

  function restoreAdoptedReview() {
    if (!adoptedReviewEl) return
    if (reviewPlaceholder?.parentNode) {
      reviewPlaceholder.parentNode.insertBefore(adoptedReviewEl, reviewPlaceholder)
      reviewPlaceholder.remove()
    }
    adoptedReviewEl = null
    reviewPlaceholder = null
  }

  function adoptReviewElement(targetEl) {
    if (!targetEl || targetEl === adoptedReviewEl) return
    restoreAdoptedReview()
    if (targetEl.parentNode) {
      reviewPlaceholder = doc.createComment('skydive-capsule-review-anchor')
      targetEl.parentNode.insertBefore(reviewPlaceholder, targetEl)
    }
    approvalSlot.append(targetEl)
    adoptedReviewEl = targetEl
  }

  function syncAttributes() {
    const L = capsuleStrings(prefs.language)
    shell.dataset.mode = prefs.mode
    shell.dataset.theme = prefs.theme
    shell.dataset.size = prefs.size
    shell.dataset.lang = prefs.language
    shell.dataset.popover = prefs.popoverDirection
    shell.dataset.reducedMotion = String(prefs.reducedMotion)
    shell.dataset.state = currentView.state
    shell.dataset.desktop = String(currentView.desktopActive)
    shell.hidden = prefs.mode === 'panel'
    shell.setAttribute('aria-label', `${L.brand} · ${L[currentView.state]}`)
    pill.setAttribute('aria-label', `${L.brand} · ${L[currentView.state]}`)
  }

  function bubbleKey(view) {
    return [view.state, view.reviewId ?? '', view.replyText, view.partialTranscript, view.stepText].join('|')
  }

  function render() {
    if (disposed) return
    const L = capsuleStrings(prefs.language)
    const view = currentView
    syncAttributes()

    stateLabel.textContent = L[view.state] || L.idle
    stateLabel.title = stateLabel.textContent

    const sub =
      view.state === 'listening' && view.partialTranscript
        ? view.partialTranscript
        : view.stepText || (view.desktopActive ? (view.guideOnly ? L.guideOn : view.scope || L.desktopOn) : '')
    subLabel.textContent = sub
    subLabel.title = sub
    subLabel.hidden = !sub

    wave.hidden = view.state !== 'listening'

    // Controls: Stop is ALWAYS reachable when active / listening / review / takeover / desktop control.
    micBtn.setAttribute('aria-pressed', String(view.micActive))
    micBtn.setAttribute('aria-label', view.micActive ? L.micStop : L.micStart)
    micBtn.title = view.micActive ? L.micStop : L.micStart
    micBtn.dataset.active = String(view.micActive)

    stopBtn.hidden = !view.canStop
    stopText.textContent = L.stop
    stopBtn.setAttribute('aria-label', L.stopTitle)
    stopBtn.title = L.stopTitle

    expandBtn.setAttribute('aria-label', L.expand)
    expandBtn.title = L.expand

    trayBtn.setAttribute('aria-label', L.hideToTray)
    trayBtn.title = L.hideToTrayTitle

    dismissBtn.setAttribute('aria-label', L.dismiss)
    dismissBtn.title = L.dismiss
    dismissBtn.hidden = !view.allowDismiss

    // Review adoption / fallback.
    const isReviewInCapsule = prefs.mode === 'capsule' && view.state === 'review'
    if (isReviewInCapsule && externalReviewEl) {
      adoptReviewElement(externalReviewEl)
      approvalBox.hidden = false
      approvalSlot.hidden = false
      approvalInline.hidden = true
    } else {
      restoreAdoptedReview()
      approvalSlot.hidden = true
      if (isReviewInCapsule) {
        approvalBox.hidden = false
        approvalInline.hidden = false
        approvalRecipient.hidden = !view.recipient
        approvalRecipient.textContent = view.recipient ? `${L.recipient} · ${view.recipient}` : ''
        if (view.countdownMs > 0) {
          const secs = Math.max(0.1, view.countdownMs / 1000).toFixed(1)
          approvalWhy.textContent = L.countdown(secs)
        } else {
          approvalWhy.textContent = view.reviewReason || L.reviewFallback
        }
        allowBtn.textContent = view.approveLabel || L.approve
        denyBtn.textContent = view.denyLabel || L.deny
      } else {
        approvalBox.hidden = true
        approvalInline.hidden = true
      }
    }

    // Takeover actions.
    const isTakeover = view.state === 'takeover'
    takeoverActions.hidden = !isTakeover
    if (isTakeover) {
      resumeBtn.textContent = L.resume
      reviseBtn.textContent = L.revise
      reviseBtn.hidden = !view.canRevise
    }

    warningEl.hidden = !(isTakeover && view.uncertain)
    warningEl.textContent = warningEl.hidden ? '' : L.uncertainWarning

    // Reply bubble visibility & content.
    const key = bubbleKey(view)
    const dismissed = view.allowDismiss && bubbleDismissedKey === key
    const showBubble = prefs.mode === 'capsule' && view.hasBubbleContent && !dismissed

    bubble.hidden = !showBubble
    bubble.setAttribute('role', view.urgent ? 'alert' : 'status')
    bubble.setAttribute('aria-live', view.urgent ? 'assertive' : 'polite')
    bubbleTag.textContent = L[view.state] || L.idle

    const bodyText =
      view.state === 'listening'
        ? view.partialTranscript
        : view.state === 'takeover'
          ? view.replyText || L.takeoverFallback
          : view.replyText || view.stepText
    bubbleBody.textContent = bodyText
    bubbleBody.hidden = !bodyText

    callbacks.onLayoutNeed?.({
      mode: prefs.mode,
      state: view.state,
      popoverOpen: showBubble,
      popoverDirection: prefs.popoverDirection,
      width: shell.offsetWidth || 0,
      height: shell.offsetHeight || 0,
    })
  }

  function visibleToolbarButtons() {
    return Array.from(controls.querySelectorAll('button')).filter((btn) => !btn.hidden && !btn.disabled)
  }

  function onKeyDown(e) {
    if (disposed || prefs.mode === 'panel') return
    if (e.key === 'Escape') {
      if (currentView.canStop) {
        e.preventDefault?.()
        callbacks.onStop?.('escape')
      } else if (!bubble.hidden && currentView.allowDismiss) {
        e.preventDefault?.()
        dismissBubble()
      }
      return
    }
    if ((e.key === 'ArrowRight' || e.key === 'ArrowLeft') && controls.contains(doc.activeElement)) {
      const buttons = visibleToolbarButtons()
      const idx = buttons.indexOf(doc.activeElement)
      if (idx >= 0 && buttons.length > 1) {
        e.preventDefault?.()
        const delta = e.key === 'ArrowRight' ? 1 : -1
        const next = buttons[(idx + delta + buttons.length) % buttons.length]
        next.focus()
      }
    }
  }

  function dismissBubble() {
    if (!currentView.allowDismiss) return false
    bubbleDismissedKey = bubbleKey(currentView)
    render()
    return true
  }

  const onMicClick = () => callbacks.onMicToggle?.(!currentView.micActive)
  const onStopClick = () => callbacks.onStop?.('capsule-stop')
  const onExpandClick = () => {
    restoreAdoptedReview()
    callbacks.onExpandPanel?.()
    callbacks.onToggleMode?.('panel')
  }
  const onTrayClick = () => callbacks.onHideToTray?.('capsule-hide-to-tray')
  const onDismissClick = () => dismissBubble()
  const onAllowClick = () => callbacks.onApprove?.({ id: currentView.reviewId })
  const onDenyClick = () => callbacks.onDeny?.({ id: currentView.reviewId })
  const onResumeClick = () => callbacks.onResume?.()
  const onReviseClick = () => callbacks.onRevise?.()

  micBtn.addEventListener('click', onMicClick)
  stopBtn.addEventListener('click', onStopClick)
  expandBtn.addEventListener('click', onExpandClick)
  trayBtn.addEventListener('click', onTrayClick)
  dismissBtn.addEventListener('click', onDismissClick)
  allowBtn.addEventListener('click', onAllowClick)
  denyBtn.addEventListener('click', onDenyClick)
  resumeBtn.addEventListener('click', onResumeClick)
  reviseBtn.addEventListener('click', onReviseClick)
  shell.addEventListener('keydown', onKeyDown)

  render()

  function update(snapshot = {}) {
    if (disposed) return getState()
    if ('existingReviewEl' in snapshot) {
      externalReviewEl = snapshot.existingReviewEl || null
    }
    if (typeof snapshot.mode === 'string' && ['capsule', 'panel'].includes(snapshot.mode)) {
      prefs.mode = snapshot.mode
    }
    if (typeof snapshot.popoverDirection === 'string' && ['up', 'down'].includes(snapshot.popoverDirection)) {
      prefs.popoverDirection = snapshot.popoverDirection
    }
    if (typeof snapshot.language === 'string' || typeof snapshot.language === 'boolean') {
      prefs.language = normalizeCapsuleLanguage(snapshot.language)
    }
    const nextView = deriveCapsuleState(snapshot)
    if (bubbleKey(nextView) !== bubbleKey(currentView)) {
      bubbleDismissedKey = null
    }
    currentView = nextView
    render()
    return getState()
  }

  function setPreferences(patch = {}) {
    if (disposed || !patch || typeof patch !== 'object') return getState()
    if (patch.mode === 'capsule' || patch.mode === 'panel') prefs.mode = patch.mode
    if (CAPSULE_THEMES.includes(patch.theme)) prefs.theme = patch.theme
    if (CAPSULE_SIZES.includes(patch.size)) prefs.size = patch.size
    if (patch.popoverDirection === 'up' || patch.popoverDirection === 'down') {
      prefs.popoverDirection = patch.popoverDirection
    }
    if (typeof patch.reducedMotion === 'boolean') prefs.reducedMotion = patch.reducedMotion
    if (patch.language != null) prefs.language = normalizeCapsuleLanguage(patch.language)
    render()
    return getState()
  }

  function focus(target = 'auto') {
    if (disposed || prefs.mode === 'panel') return false
    if (target === 'stop' && !stopBtn.hidden) {
      stopBtn.focus()
      return true
    }
    if (target === 'approve' && !approvalInline.hidden) {
      allowBtn.focus()
      return true
    }
    const first =
      (!approvalInline.hidden && allowBtn) ||
      (!stopBtn.hidden && stopBtn) ||
      micBtn
    first?.focus?.()
    return Boolean(first)
  }

  function getState() {
    return {
      ...currentView,
      preferences: { ...prefs },
      bubbleVisible: !bubble.hidden,
      stopVisible: !stopBtn.hidden,
      approvalVisible: !approvalBox.hidden,
      usingAdoptedReview: Boolean(adoptedReviewEl),
    }
  }

  function dispose() {
    if (disposed) return
    disposed = true
    restoreAdoptedReview()
    micBtn.removeEventListener('click', onMicClick)
    stopBtn.removeEventListener('click', onStopClick)
    expandBtn.removeEventListener('click', onExpandClick)
    trayBtn.removeEventListener('click', onTrayClick)
    dismissBtn.removeEventListener('click', onDismissClick)
    allowBtn.removeEventListener('click', onAllowClick)
    denyBtn.removeEventListener('click', onDenyClick)
    resumeBtn.removeEventListener('click', onResumeClick)
    reviseBtn.removeEventListener('click', onReviseClick)
    shell.removeEventListener('keydown', onKeyDown)
    shell.remove()
  }

  return {
    update,
    setPreferences,
    getState,
    focus,
    dismissBubble,
    restoreAdoptedReview,
    dispose,
    elements: {
      shell,
      stack,
      pill,
      bubble,
      approvalBox,
      approvalSlot,
      extensionSlot,
      micBtn,
      stopBtn,
      expandBtn,
      trayBtn,
      allowBtn,
      denyBtn,
      resumeBtn,
      reviseBtn,
      dismissBtn,
    },
  }
}
