// Editable preview UI component for Calendar events & Reminders.
// Browser-build compatible: communicates solely via callbacks.call / window.sky.call.

const STYLE_ID = 'sd-calendar-preview-style'

const SCOPED_CSS = `
.sd-cal{font:inherit;color:inherit;background:var(--surface,#fff);border:1px solid var(--line,#dfe4eb);border-radius:14px;padding:16px;display:flex;flex-direction:column;gap:12px;box-shadow:var(--glass,0 10px 35px rgba(23,42,71,.08));max-width:560px}
.sd-cal-head{display:flex;align-items:center;justify-content:space-between;gap:8px}
.sd-cal-title{font-size:15px;font-weight:700;margin:0}
.sd-cal-grid{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.sd-cal-field{display:flex;flex-direction:column;gap:4px;font-size:12px}
.sd-cal-field.full{grid-column:1/-1}
.sd-cal-field input,.sd-cal-field select,.sd-cal-field textarea{border:1px solid var(--line,#dfe4eb);border-radius:8px;padding:6px 8px;background:var(--surface,#fff);color:inherit;font:inherit}
.sd-cal-field textarea{min-height:60px;resize:vertical}
.sd-cal-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.sd-cal-btn{border:1px solid var(--line,#dfe4eb);border-radius:8px;padding:6px 12px;background:var(--surface,#fff);color:inherit;cursor:pointer;font-weight:600;transition:opacity .12s ease}
.sd-cal-btn.primary{background:var(--blue,#205de8);border-color:var(--blue,#205de8);color:#fff}
.sd-cal-btn.danger{border-color:#d93025;color:#b3261e}
.sd-cal-btn:disabled{opacity:.48;cursor:not-allowed}
.sd-cal-banner{border-radius:10px;padding:8px 10px;font-size:12px;line-height:1.45}
.sd-cal-banner.warn{background:#fff8e6;border:1px solid #f0d080;color:#6e4b00}
.sd-cal-banner.err{background:#fdecea;border:1px solid #f2b8b5;color:#8c1d18}
.sd-cal-banner.info{background:#eef4ff;border:1px solid #c5d8ff;color:#173b8f}
.sd-cal-ics{margin:0;padding:8px;border:1px solid var(--line,#dfe4eb);border-radius:8px;font:11px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;white-space:pre-wrap;overflow:auto;max-height:140px;user-select:text}
@media (prefers-reduced-motion:reduce){.sd-cal-btn{transition:none}}
`

function ensureStyles(doc) {
  if (!doc || !doc.head || doc.getElementById?.(STYLE_ID)) return
  const style = doc.createElement('style')
  style.id = STYLE_ID
  style.textContent = SCOPED_CSS
  doc.head.appendChild(style)
}

function defaultTexts(zh) {
  return {
    heading: zh ? '日历与提醒预览' : 'Calendar & Reminder Preview',
    candidate: zh ? '候选事项' : 'Extracted item',
    kind: zh ? '类型' : 'Kind',
    event: zh ? '日程事件' : 'Calendar Event',
    reminder: zh ? '提醒事项' : 'Reminder',
    title: zh ? '标题' : 'Title',
    allDay: zh ? '全天' : 'All-day',
    startDate: zh ? '开始日期' : 'Start date',
    startTime: zh ? '开始时间' : 'Start time',
    endDate: zh ? '结束日期' : 'End date',
    endTime: zh ? '结束时间' : 'End time',
    dueDate: zh ? '截止日期' : 'Due date',
    dueTime: zh ? '提醒时间' : 'Due time',
    timeZone: zh ? '时区 (IANA)' : 'Time zone (IANA)',
    dstChoice: zh ? '夏令时回拨选择' : 'DST overlap choice',
    dstEarlier: zh ? '较早一次 (DST)' : 'Earlier occurrence',
    dstLater: zh ? '较晚一次 (标准时)' : 'Later occurrence',
    location: zh ? '地点' : 'Location',
    calendar: zh ? '目标日历 / 列表' : 'Target calendar / list',
    attendees: zh ? '参会人邮箱（逗号分隔）' : 'Attendees (comma-separated emails)',
    inviteDecision: zh ? '邀请处理方式' : 'Invite handling',
    omitInvites: zh ? '仅本地创建，不发邀请' : 'Create locally without invites',
    sendInvites: zh ? '包含参会人（单独确认邀请）' : 'Include attendees (confirm invites)',
    confirmAttendees: zh ? '我已核对以上参会人名单，同意包含邀请信息' : 'I verified the exact attendee list above',
    notes: zh ? '备注' : 'Notes',
    icsPreview: zh ? '查看 .ics 预览' : 'Show .ics preview',
    authorize: zh ? '授权 macOS 系统日历/提醒' : 'Authorize macOS Calendar / Reminders',
    saveNative: zh ? '写入系统日历' : 'Add to Calendar',
    saveNativeReminder: zh ? '写入提醒事项' : 'Add to Reminders',
    saveIcs: zh ? '另存为 .ics' : 'Save as .ics',
    duplicateConfirm: zh ? '仍要重复创建' : 'Create duplicate anyway',
    cancel: zh ? '停止 / 取消' : 'Stop / Cancel',
    permissionDenied: zh
      ? '系统日历/提醒授权未通过或受限，请改用「另存为 .ics」。'
      : 'Native Calendar/Reminders permission is unavailable or denied. Use "Save as .ics".',
    duplicateDetected: zh ? '检测到可能重复的事项：' : 'Possible duplicate detected: ',
    ambiguousCalendar: zh ? '存在同名日历，请明确选择目标日历后再写入。' : 'Multiple calendars share this name. Choose one explicitly.',
  }
}

export function mountCalendarPreview(root, callbacks = {}) {
  if (!root) throw Error('mountCalendarPreview requires a container element')
  const doc = root.ownerDocument || (typeof document !== 'undefined' ? document : null)
  if (!doc) throw Error('No document available to mount calendar preview')
  ensureStyles(doc)

  const call = callbacks.call || ((op, value) => globalThis.window?.sky?.call(op, value))
  const zh = callbacks.lang
    ? String(callbacks.lang).startsWith('zh')
    : Boolean(doc.documentElement?.lang?.startsWith('zh'))
  const t = defaultTexts(zh)

  let disposed = false
  let busy = false
  let state = {
    revision: 0,
    activeIndex: 0,
    drafts: [],
    draft: null,
    ics: '',
    suggestedFilename: 'event.ics',
    capabilities: { nativeSupported: false, icsSupported: true, canSaveIcs: true },
    statusInfo: null,
    calendars: [],
    inviteDecision: '',
    inviteApproved: false,
    duplicateConflict: null,
    notice: '',
    error: '',
    showIcs: false,
  }

  const container = doc.createElement('section')
  container.className = 'sd-cal'
  container.setAttribute('aria-label', t.heading)
  root.appendChild(container)

  const listeners = []
  function on(el, type, fn) {
    el.addEventListener(type, fn)
    listeners.push([el, type, fn])
  }

  function clearListeners() {
    while (listeners.length) {
      const [el, type, fn] = listeners.pop()
      el.removeEventListener(type, fn)
    }
  }

  function emitError(err) {
    const message = err?.message || String(err)
    state.error = message
    callbacks.onError?.(err)
    render()
  }

  async function dispatch(action, data = {}) {
    if (disposed || busy) return null
    busy = true
    state.error = ''
    render()
    try {
      const res = await call('calendar', { action, ...data })
      if (disposed) return null
      return res
    } catch (err) {
      if (!disposed) emitError(err)
      return null
    } finally {
      busy = false
      if (!disposed) render()
    }
  }

  async function refreshStatus(kind) {
    const info = await dispatch('status', { kind: kind || state.draft?.kind || 'event' })
    if (info && !disposed) {
      state.statusInfo = info
      state.calendars = info.calendars || []
      render()
    }
    return info
  }

  async function load(input = {}) {
    const res = await dispatch('extract', input)
    if (!res || disposed) return res
    applyPreview(res)
    await refreshStatus(res.draft?.kind)
    return res
  }

  function applyPreview(res) {
    state.revision = res.revision ?? state.revision
    state.activeIndex = res.activeIndex ?? 0
    state.drafts = res.drafts || []
    state.draft = res.draft || null
    state.ics = res.ics || ''
    state.suggestedFilename = res.suggestedFilename || 'event.ics'
    if (res.capabilities) state.capabilities = res.capabilities
    state.duplicateConflict = null
    if (!state.draft?.attendees?.length) {
      state.inviteDecision = ''
      state.inviteApproved = false
    } else if (!state.inviteDecision) {
      state.inviteDecision = 'omit-invites'
    }
    render()
  }

  async function patchDraft(patch, extra = {}) {
    const res = await dispatch('update', { patch, ...extra })
    if (res && !disposed) {
      const prevKind = state.draft?.kind
      applyPreview(res)
      if (patch?.kind && patch.kind !== prevKind) {
        await refreshStatus(patch.kind)
      }
    }
    return res
  }

  async function authorize() {
    const kind = state.draft?.kind || 'event'
    const res = await dispatch('authorize', { kind, explicitUserConsent: true })
    if (!res || disposed) return res
    state.statusInfo = {
      nativeAvailable: true,
      authorized: res.authorized,
      permission: res.permission,
      calendars: res.calendars || [],
      fallback: 'ics',
    }
    state.calendars = res.calendars || []
    state.notice = res.authorized ? '' : (res.message || t.permissionDenied)
    render()
    return res
  }

  async function commit(mode, { duplicateDecision = null } = {}) {
    const draft = state.draft
    if (!draft) return null
    const payload = {
      mode,
      revision: state.revision,
      approved: true,
      ...(duplicateDecision ? { duplicateDecision } : {}),
    }
    if (draft.attendees?.length) {
      payload.inviteDecision = state.inviteDecision || 'omit-invites'
      if (payload.inviteDecision === 'send-invites') {
        payload.inviteApproved = Boolean(state.inviteApproved)
        payload.approvedAttendees = draft.attendees.map((a) => a.email)
      }
    }
    const res = await dispatch('commit', payload)
    if (!res || disposed) return res
    if (res.status === 'duplicate') {
      state.duplicateConflict = { mode, result: res }
      state.notice = ''
    } else if (res.status === 'needs-calendar-choice') {
      state.calendars = res.matches || state.calendars
      state.error = t.ambiguousCalendar
    } else if (res.status === 'permission-denied' || res.status === 'fallback-ics') {
      state.notice = res.message || t.permissionDenied
    } else if (res.status === 'invite-requires-ics' || res.status === 'needs-invite-decision') {
      state.error = res.message || ''
    } else if (res.status === 'created' || res.status === 'saved') {
      state.duplicateConflict = null
      state.notice = res.status === 'saved'
        ? (zh ? `已保存 .ics：${res.filePath}` : `Saved .ics: ${res.filePath}`)
        : (zh ? `已写入「${res.entry?.calendarName || ''}」` : `Added to "${res.entry?.calendarName || ''}"`)
      callbacks.onComplete?.(res)
    } else if (res.status === 'cancelled') {
      state.notice = zh ? '已取消保存' : 'Save cancelled'
    }
    render()
    return res
  }

  async function cancel(reason = 'user-cancel') {
    state.duplicateConflict = null
    try {
      await call('calendar', { action: 'cancel', reason })
    } catch {}
    callbacks.onCancel?.(reason)
  }

  function onKeyDown(ev) {
    if (ev.key === 'Escape') {
      ev.preventDefault?.()
      void cancel('escape')
    }
  }
  container.addEventListener('keydown', onKeyDown)

  function el(tag, attrs = {}, text = '') {
    const node = doc.createElement(tag)
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue
      if (k === 'className') node.className = v
      else if (k === 'value') node.value = v
      else if (k === 'checked') node.checked = Boolean(v)
      else if (k === 'disabled') node.disabled = Boolean(v)
      else node.setAttribute(k, String(v))
    }
    if (text) node.textContent = text
    return node
  }

  function addField(parent, labelText, inputEl, full = false) {
    const wrap = el('label', { className: full ? 'sd-cal-field full' : 'sd-cal-field' })
    wrap.appendChild(el('span', {}, labelText))
    wrap.appendChild(inputEl)
    parent.appendChild(wrap)
    return wrap
  }

  function render() {
    clearListeners()
    container.innerHTML = ''

    const head = el('div', { className: 'sd-cal-head' })
    head.appendChild(el('h3', { className: 'sd-cal-title' }, t.heading))
    const cancelBtn = el('button', { type: 'button', className: 'sd-cal-btn danger', 'data-action': 'cancel' }, t.cancel)
    on(cancelBtn, 'click', () => { void cancel('button') })
    head.appendChild(cancelBtn)
    container.appendChild(head)

    const draft = state.draft
    if (!draft) {
      container.appendChild(el('p', { className: 'sd-cal-banner info' }, zh ? '暂无可预览事项。' : 'No calendar draft loaded.'))
      return
    }

    if (state.drafts.length > 1) {
      const sel = el('select', { 'data-field': 'activeIndex' })
      state.drafts.forEach((d, idx) => {
        const opt = el('option', { value: String(idx) }, `${idx + 1}. ${d.title || 'Untitled'} (${d.startDate}${d.startTime ? ' ' + d.startTime : ''})`)
        if (idx === state.activeIndex) opt.selected = true
        sel.appendChild(opt)
      })
      on(sel, 'change', () => { void patchDraft(null, { activeIndex: Number(sel.value) }) })
      addField(container, t.candidate, sel, true)
    }

    if (draft.warnings?.length) {
      const warnBox = el('div', { className: 'sd-cal-banner warn', role: 'status', 'data-testid': 'warnings' })
      warnBox.textContent = draft.warnings.map((w) => w.message).join(' · ')
      container.appendChild(warnBox)
    }
    if (draft.errors?.length || state.error) {
      const errBox = el('div', { className: 'sd-cal-banner err', role: 'alert', 'data-testid': 'errors' })
      errBox.textContent = state.error || draft.errors.map((e) => e.message).join(' · ')
      container.appendChild(errBox)
    }
    if (state.notice) {
      container.appendChild(el('div', { className: 'sd-cal-banner info', role: 'status', 'data-testid': 'notice' }, state.notice))
    }

    const grid = el('div', { className: 'sd-cal-grid' })

    const kindSel = el('select', { 'data-field': 'kind', disabled: busy })
    for (const [val, label] of [['event', t.event], ['reminder', t.reminder]]) {
      const opt = el('option', { value: val }, label)
      if (draft.kind === val) opt.selected = true
      kindSel.appendChild(opt)
    }
    on(kindSel, 'change', () => { void patchDraft({ kind: kindSel.value }) })
    addField(grid, t.kind, kindSel)

    const allDayRow = el('label', { className: 'sd-cal-row', style: 'align-self:end;padding-bottom:6px;font-size:12px' })
    const allDayChk = el('input', { type: 'checkbox', checked: draft.allDay, disabled: busy, 'data-field': 'allDay' })
    on(allDayChk, 'change', () => { void patchDraft({ allDay: allDayChk.checked }) })
    allDayRow.appendChild(allDayChk)
    allDayRow.appendChild(el('span', {}, t.allDay))
    grid.appendChild(allDayRow)

    const titleInput = el('input', { type: 'text', value: draft.title || '', disabled: busy, 'data-field': 'title' })
    on(titleInput, 'change', () => { void patchDraft({ title: titleInput.value }) })
    addField(grid, t.title, titleInput, true)

    if (draft.kind === 'reminder') {
      const dueDate = el('input', { type: 'date', value: draft.dueDate || '', disabled: busy, 'data-field': 'dueDate' })
      on(dueDate, 'change', () => { void patchDraft({ dueDate: dueDate.value }) })
      addField(grid, t.dueDate, dueDate)
      if (!draft.allDay) {
        const dueTime = el('input', { type: 'time', value: draft.dueTime || '', disabled: busy, 'data-field': 'dueTime' })
        on(dueTime, 'change', () => { void patchDraft({ dueTime: dueTime.value }) })
        addField(grid, t.dueTime, dueTime)
      }
    } else {
      const startDate = el('input', { type: 'date', value: draft.startDate || '', disabled: busy, 'data-field': 'startDate' })
      on(startDate, 'change', () => { void patchDraft({ startDate: startDate.value }) })
      addField(grid, t.startDate, startDate)

      if (!draft.allDay) {
        const startTime = el('input', { type: 'time', value: draft.startTime || '', disabled: busy, 'data-field': 'startTime' })
        on(startTime, 'change', () => { void patchDraft({ startTime: startTime.value }) })
        addField(grid, t.startTime, startTime)
      }

      const endDate = el('input', { type: 'date', value: draft.endDate || '', disabled: busy, 'data-field': 'endDate' })
      on(endDate, 'change', () => { void patchDraft({ endDate: endDate.value }) })
      addField(grid, t.endDate, endDate)

      if (!draft.allDay) {
        const endTime = el('input', { type: 'time', value: draft.endTime || '', disabled: busy, 'data-field': 'endTime' })
        on(endTime, 'change', () => { void patchDraft({ endTime: endTime.value }) })
        addField(grid, t.endTime, endTime)
      }
    }

    const tzInput = el('input', { type: 'text', value: draft.timeZone || '', disabled: busy, 'data-field': 'timeZone' })
    on(tzInput, 'change', () => { void patchDraft({ timeZone: tzInput.value }) })
    addField(grid, t.timeZone, tzInput)

    if (draft.dstStatus === 'ambiguous' && draft.dstAlternatives?.length >= 2) {
      const dstSel = el('select', { 'data-field': 'dstDisambiguation', disabled: busy })
      for (const alt of draft.dstAlternatives) {
        const label = `${alt.choice === 'earlier' ? t.dstEarlier : t.dstLater} (${alt.offsetLabel})`
        const opt = el('option', { value: alt.choice }, label)
        if (draft.dstDisambiguation === alt.choice) opt.selected = true
        dstSel.appendChild(opt)
      }
      on(dstSel, 'change', () => { void patchDraft({ dstDisambiguation: dstSel.value }) })
      addField(grid, t.dstChoice, dstSel)
    }

    const locInput = el('input', { type: 'text', value: draft.location || '', disabled: busy, 'data-field': 'location' })
    on(locInput, 'change', () => { void patchDraft({ location: locInput.value }) })
    addField(grid, t.location, locInput)

    if (state.calendars.length) {
      const calSel = el('select', { 'data-field': 'calendarId', disabled: busy })
      const writable = state.calendars.filter((c) => c.writable !== false)
      for (const cal of writable) {
        const label = cal.displayName || (cal.source ? `${cal.title} (${cal.source})` : cal.title)
        const opt = el('option', { value: cal.id }, label)
        if (draft.calendarId ? cal.id === draft.calendarId : cal.isDefault) opt.selected = true
        calSel.appendChild(opt)
      }
      on(calSel, 'change', () => {
        const chosen = writable.find((c) => c.id === calSel.value)
        void patchDraft({ calendarId: calSel.value, calendarName: chosen?.title || '' })
      })
      addField(grid, t.calendar, calSel, true)
    }

    const attInput = el('input', {
      type: 'text',
      value: (draft.attendees || []).map((a) => a.email).join(', '),
      disabled: busy,
      'data-field': 'attendees',
    })
    on(attInput, 'change', () => { void patchDraft({ attendees: attInput.value }) })
    addField(grid, t.attendees, attInput, true)

    if (draft.attendees?.length) {
      const inviteSel = el('select', { 'data-field': 'inviteDecision', disabled: busy })
      for (const [val, label] of [['omit-invites', t.omitInvites], ['send-invites', t.sendInvites]]) {
        const opt = el('option', { value: val }, label)
        if ((state.inviteDecision || 'omit-invites') === val) opt.selected = true
        inviteSel.appendChild(opt)
      }
      on(inviteSel, 'change', () => {
        state.inviteDecision = inviteSel.value
        if (state.inviteDecision !== 'send-invites') state.inviteApproved = false
        render()
      })
      addField(grid, t.inviteDecision, inviteSel, true)

      if (state.inviteDecision === 'send-invites') {
        const confirmRow = el('label', { className: 'sd-cal-row', style: 'grid-column:1/-1;font-size:12px' })
        const confirmChk = el('input', {
          type: 'checkbox',
          checked: state.inviteApproved,
          disabled: busy,
          'data-field': 'inviteApproved',
        })
        on(confirmChk, 'change', () => {
          state.inviteApproved = confirmChk.checked
          render()
        })
        confirmRow.appendChild(confirmChk)
        confirmRow.appendChild(el('span', {}, t.confirmAttendees))
        grid.appendChild(confirmRow)
      }
    }

    const notesArea = el('textarea', { disabled: busy, 'data-field': 'notes' })
    notesArea.value = draft.notes || ''
    on(notesArea, 'change', () => { void patchDraft({ notes: notesArea.value }) })
    addField(grid, t.notes, notesArea, true)

    container.appendChild(grid)

    if (state.duplicateConflict) {
      const dupBox = el('div', { className: 'sd-cal-banner warn', role: 'alert', 'data-testid': 'duplicate-banner' })
      const count = Array.isArray(state.duplicateConflict.result.existing)
        ? state.duplicateConflict.result.existing.length
        : 1
      dupBox.appendChild(el('span', {}, `${t.duplicateDetected}${count}`))
      const dupBtn = el('button', { type: 'button', className: 'sd-cal-btn', style: 'margin-left:8px', 'data-action': 'confirm-duplicate' }, t.duplicateConfirm)
      on(dupBtn, 'click', () => {
        void commit(state.duplicateConflict.mode, { duplicateDecision: 'create-duplicate' })
      })
      dupBox.appendChild(dupBtn)
      container.appendChild(dupBox)
    }

    const actions = el('div', { className: 'sd-cal-row' })
    const hasErrors = Boolean(draft.errors?.length)
    const inviteBlocked = Boolean(draft.attendees?.length && state.inviteDecision === 'send-invites' && !state.inviteApproved)
    const nativeSupported = Boolean(state.capabilities?.nativeSupported)
    const nativeAuthorized = Boolean(state.statusInfo?.authorized)

    if (nativeSupported && !nativeAuthorized) {
      const authBtn = el('button', { type: 'button', className: 'sd-cal-btn primary', disabled: busy, 'data-action': 'authorize' }, t.authorize)
      on(authBtn, 'click', () => { void authorize() })
      actions.appendChild(authBtn)
    }

    if (nativeSupported && nativeAuthorized) {
      const nativeLabel = draft.kind === 'reminder' ? t.saveNativeReminder : t.saveNative
      const nativeBtn = el(
        'button',
        { type: 'button', className: 'sd-cal-btn primary', disabled: busy || hasErrors || inviteBlocked, 'data-action': 'commit-native' },
        nativeLabel,
      )
      on(nativeBtn, 'click', () => { void commit('native') })
      actions.appendChild(nativeBtn)
    }

    const icsBtn = el(
      'button',
      {
        type: 'button',
        className: nativeAuthorized ? 'sd-cal-btn' : 'sd-cal-btn primary',
        disabled: busy || hasErrors || inviteBlocked,
        'data-action': 'commit-ics',
      },
      t.saveIcs,
    )
    on(icsBtn, 'click', () => { void commit('ics') })
    actions.appendChild(icsBtn)

    const toggleIcs = el('button', { type: 'button', className: 'sd-cal-btn', 'data-action': 'toggle-ics' }, t.icsPreview)
    on(toggleIcs, 'click', () => {
      state.showIcs = !state.showIcs
      render()
    })
    actions.appendChild(toggleIcs)

    container.appendChild(actions)

    if (state.showIcs && state.ics) {
      container.appendChild(el('pre', { className: 'sd-cal-ics', 'data-testid': 'ics-preview' }, state.ics))
    }
  }

  function update(next = {}) {
    if (disposed) return
    if ('draft' in next || 'drafts' in next || 'revision' in next) {
      applyPreview({ ...state, ...next })
      return
    }
    Object.assign(state, next)
    render()
  }

  function dispose() {
    if (disposed) return
    disposed = true
    clearListeners()
    container.removeEventListener('keydown', onKeyDown)
    container.remove()
  }

  render()
  return {
    update,
    load,
    refreshStatus,
    authorize,
    commit,
    cancel,
    getState: () => ({ ...state }),
    dispose,
  }
}

export function openCalendarPreview(call, initialInput = {}, callbacks = {}) {
  const dialog = document.createElement('dialog')
  dialog.style.cssText = 'border:none;background:transparent;padding:0;max-width:600px'
  document.body.appendChild(dialog)
  const mounted = mountCalendarPreview(dialog, {
    ...callbacks,
    call,
    onCancel: (reason) => {
      callbacks.onCancel?.(reason)
      if (dialog.open) dialog.close()
    },
  })
  dialog.addEventListener('close', () => {
    mounted.dispose()
    dialog.remove()
  })
  dialog.showModal()
  void mounted.load(initialInput)
  return { dialog, ...mounted }
}
