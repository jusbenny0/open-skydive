import { lang, pick, t } from './language.mjs'
import { actionKindLabel, sanitizeActionKind, stepOutcomeBucket } from '../src/activity.mjs'

const byLocale = (locale, enText, zhText, esText = enText) => {
  if (locale === 'zh') return zhText
  if (locale === 'es') return esText
  if (locale === 'en') return enText
  return pick(enText, zhText, esText)
}

const stepLabel = (kind, locale) =>
  locale === 'pt' ? t(actionKindLabel(kind, 'en')) : actionKindLabel(kind, locale)

export function formatDuration(ms) {
  const safe = Math.max(0, Math.round(Number(ms) || 0))
  if (safe < 1000) return safe + ' ms'
  if (safe < 60_000) return (safe / 1000).toFixed(2) + ' s'
  const mins = Math.floor(safe / 60_000)
  const secs = Math.floor((safe % 60_000) / 1000)
  return `${mins}m ${secs}s`
}

export function formatStepOutcome(outcome, locale = lang) {
  const bucket = stepOutcomeBucket(outcome)
  const bucketLabels = {
    dispatched: byLocale(locale, 'Dispatched', '已发起', 'Iniciado'),
    verified: byLocale(locale, 'Verified', '已核实', 'Verificado'),
    cancelled: byLocale(locale, 'Cancelled', '已取消', 'Cancelado'),
    pending: byLocale(locale, 'Pending', '待确认', 'Pendiente'),
    previewed: byLocale(locale, 'Preview', '仅预演', 'Vista previa'),
  }
  const detailLabels = {
    proposed: byLocale(locale, 'Proposed', '已提议', 'Propuesto'),
    cancelled: byLocale(locale, 'Cancelled before action', '执行前已取消', 'Cancelado antes de ejecutar'),
    failed: byLocale(locale, 'Failed / cancelled', '已失败取消', 'Fallido / cancelado'),
    uncertain: byLocale(locale, 'Dispatched · unverified', '已发起 · 未核实', 'Iniciado · sin verificar'),
    executed: byLocale(locale, 'Dispatched · unverified', '已发起 · 待核实', 'Iniciado · sin verificar'),
    previewed: byLocale(locale, 'Preview only', '仅预演', 'Solo vista previa'),
    verified: byLocale(locale, 'Verified', '已核实', 'Verificado'),
  }
  return {
    bucket,
    bucketLabel: bucketLabels[bucket] ?? bucketLabels.dispatched,
    detailLabel: detailLabels[outcome] ?? detailLabels.uncertain,
    unverified: outcome === 'uncertain' || outcome === 'executed',
  }
}

export function summarizeStepCounts(entries = []) {
  const list = Array.isArray(entries) ? entries : []
  const counts = {
    total: list.length,
    dispatched: 0,
    verified: 0,
    cancelled: 0,
    pending: 0,
    previewed: 0,
    uncertain: 0,
  }
  for (const item of list) {
    const outcome = item?.outcome || 'uncertain'
    const bucket = item?.bucket || stepOutcomeBucket(outcome)
    if (Object.hasOwn(counts, bucket)) counts[bucket]++
    if (outcome === 'uncertain') counts.uncertain++
  }
  return counts
}

export function formatBucketSummary(counts, locale = lang) {
  const parts = []
  if (counts.dispatched) parts.push(`${byLocale(locale, 'Dispatched', '已发起', 'Iniciados')} ${counts.dispatched}`)
  if (counts.verified) parts.push(`${byLocale(locale, 'Verified', '已核实', 'Verificados')} ${counts.verified}`)
  if (counts.cancelled) parts.push(`${byLocale(locale, 'Cancelled', '已取消', 'Cancelados')} ${counts.cancelled}`)
  if (counts.previewed) parts.push(`${byLocale(locale, 'Preview', '预演', 'Previa')} ${counts.previewed}`)
  if (counts.pending) parts.push(`${byLocale(locale, 'Pending', '待确认', 'Pendientes')} ${counts.pending}`)
  return parts.join(' · ')
}

function normalizeEntries(report) {
  const source = Array.isArray(report?.history) && report.history.length ? report.history : report?.timeline
  if (!Array.isArray(source)) return []
  return source.map((entry, idx) => {
    const outcome = entry?.outcome || 'uncertain'
    return {
      id: entry?.id ?? idx + 1,
      kind: sanitizeActionKind(entry?.kind),
      outcome,
      bucket: entry?.bucket || stepOutcomeBucket(outcome),
      durationMs: Number.isFinite(entry?.durationMs) ? Math.max(0, Math.round(entry.durationMs)) : null,
    }
  })
}

export function renderWorkflowContent(container, report, options = {}) {
  const doc = options.document ?? globalThis.document
  const locale = options.locale ?? lang
  container.replaceChildren()
  if (!report) return

  const elapsedMs = Math.max(0, Math.round(Number(report.elapsedMs) || 0))
  const requests = Array.isArray(report.requests) ? report.requests : []
  const reported = Number(report.reported) || 0
  const tokens = report.tokens ?? null
  const numLocale = ({ zh: 'zh-CN', es: 'es-419', pt: 'pt-BR' })[locale] ?? 'en'
  const number = (val) => Number(val || 0).toLocaleString(numLocale)

  function row(labelText, valueText, ms) {
    const item = doc.createElement('div')
    const text = doc.createElement('span')
    const data = doc.createElement('b')
    const bar = doc.createElement('i')
    text.textContent = labelText
    data.textContent = valueText
    bar.style.setProperty('--progress', Math.min(100, Math.round((100 * ms) / Math.max(1, elapsedMs))) + '%')
    item.append(text, bar, data)
    container.append(item)
  }

  if (report.budget) {
    row(byLocale(locale, 'Budget', '任务预算', 'Presupuesto'), String(report.budget), 0)
  }

  if (requests.length) {
    const label =
      byLocale(locale, 'Model calls ', '模型调用 ', 'Llamadas al modelo ') +
      reported +
      ' / ' +
      requests.length +
      byLocale(locale, ' metered', ' 有用量', ' medidas')
    row(label, tokens ? '↑ ' + number(tokens.input) + '  ↓ ' + number(tokens.output) : '—', 0)
  }

  const entries = normalizeEntries(report)
  if (entries.length) {
    const counts = summarizeStepCounts(entries)
    const legendText = formatBucketSummary(counts, locale)
    if (legendText) {
      const legend = doc.createElement('div')
      legend.className = 'stepLegend'
      legend.dataset.dispatched = String(counts.dispatched)
      legend.dataset.verified = String(counts.verified)
      legend.dataset.cancelled = String(counts.cancelled)
      legend.textContent = legendText
      container.append(legend)
    }

    const history = doc.createElement('ol')
    history.className = 'stepHistory'
    history.reversed = true
    history.setAttribute('aria-label', byLocale(locale, 'Latest step first', '最近的步骤在前', 'Último paso primero'))
    for (const step of entries) {
      const entry = doc.createElement('li')
      entry.dataset.bucket = step.bucket
      entry.dataset.outcome = step.outcome
      entry.dataset.kind = step.kind
      const kindSpan = doc.createElement('span')
      kindSpan.className = 'stepKind'
      kindSpan.textContent = stepLabel(step.kind, locale)
      const result = doc.createElement('strong')
      const formatted = formatStepOutcome(step.outcome, locale)
      result.dataset.outcome = step.outcome
      result.dataset.bucket = formatted.bucket
      result.textContent = formatted.detailLabel
      entry.append(kindSpan, result)
      if (step.durationMs != null && step.durationMs > 0) {
        const dur = doc.createElement('small')
        dur.className = 'stepDuration'
        dur.textContent = formatDuration(step.durationMs)
        entry.append(dur)
      }
      history.prepend(entry)
    }
    container.append(history)
  }

  const phases = {
    thinking: byLocale(locale, 'Observe', '观察与规划', 'Observar'),
    paused: byLocale(locale, 'Paused', '暂停', 'En pausa'),
    review: byLocale(locale, 'Review', '等待确认', 'Revisar'),
  }

  const steps = Array.isArray(report.steps) ? report.steps : []
  for (const step of steps) {
    const label =
      phases[step.phase] ??
      (step.kind ? stepLabel(step.kind, locale) : byLocale(locale, 'Act', '执行', 'Ejecutar'))
    row(label, formatDuration(step.ms), step.ms)
  }
}

export function showReport(report, options = {}) {
  const doc = options.document ?? globalThis.document
  const locale = options.locale ?? lang
  const $ = (id) => doc.getElementById(id)
  const area = $('activity')
  const workflow = $('workflow')
  const summary = $('runSummary')
  if (!area || !workflow || !summary) return
  const wasOpen = Boolean(area.open)
  area.hidden = !report
  area.open = Boolean(report && options.preserveOpen && wasOpen)
  workflow.replaceChildren()
  if (!report) return

  const { actions = 0, elapsedMs = 0, reported = 0, requests = [], tokens = null } = report
  const numLocale = ({ zh: 'zh-CN', es: 'es-419', pt: 'pt-BR' })[locale] ?? 'en'
  const number = (val) => Number(val || 0).toLocaleString(numLocale)
  const parts = [
    actions + byLocale(locale, actions === 1 ? ' action' : ' actions', ' 步', actions === 1 ? ' acción' : ' acciones'),
    formatDuration(elapsedMs),
  ]
  if (report.route === 'local') parts.unshift(byLocale(locale, 'Local', '本地执行', 'Local'))
  if (report.budget) parts.push(String(report.budget))
  if (requests.length) {
    parts.push(
      (tokens ? number(tokens.total) : '—') +
        ' tokens' +
        (reported === requests.length ? '' : byLocale(locale, ' (partial)', '（未完整上报）', ' (parcial)')),
    )
  }
  const entries = normalizeEntries(report)
  if (entries.length) {
    const counts = summarizeStepCounts(entries)
    const bucketText = formatBucketSummary(counts, locale)
    parts[0] =
      byLocale(locale, 'Step history', '步骤回看', 'Historial de pasos') +
      ' (' +
      entries.length +
      (bucketText ? ' · ' + bucketText : '') +
      ')'
  }
  summary.textContent = parts.join('   ·   ')
  renderWorkflowContent(workflow, report, { document: doc, locale })
}

export function mountActivityDrawer(root, callbacks = {}) {
  const doc = callbacks.document ?? globalThis.document
  const locale = callbacks.locale ?? lang
  let open = Boolean(callbacks.initialOpen)
  let disposed = false
  let lastReport = null

  const section = doc.createElement('section')
  section.className = 'sp-activity-drawer'
  section.hidden = true

  const toggle = doc.createElement('button')
  toggle.type = 'button'
  toggle.className = 'sp-drawer-toggle'
  toggle.setAttribute('aria-expanded', String(open))

  const toggleTitle = doc.createElement('span')
  toggleTitle.className = 'sp-drawer-title'
  const toggleCounts = doc.createElement('span')
  toggleCounts.className = 'sp-drawer-counts'
  const chevron = doc.createElement('span')
  chevron.className = 'sp-drawer-chevron'
  chevron.setAttribute('aria-hidden', 'true')
  chevron.textContent = open ? '▾' : '▸'
  toggle.append(toggleTitle, toggleCounts, chevron)

  const body = doc.createElement('div')
  body.className = 'sp-drawer-body'
  body.hidden = !open
  const bodyId = 'sp-drawer-body-' + Math.random().toString(36).slice(2, 8)
  body.id = bodyId
  toggle.setAttribute('aria-controls', bodyId)

  section.append(toggle, body)
  root.append(section)

  // Prevent pointer clicks from pulling focus away from the command composer.
  const onMouseDown = (event) => {
    event?.preventDefault?.()
  }
  const applyOpen = (next) => {
    open = Boolean(next)
    toggle.setAttribute('aria-expanded', String(open))
    body.hidden = !open
    chevron.textContent = open ? '▾' : '▸'
  }
  const onClick = () => {
    if (disposed) return
    applyOpen(!open)
    callbacks.onToggle?.(open)
  }

  toggle.addEventListener('mousedown', onMouseDown)
  toggle.addEventListener('click', onClick)

  function update(input) {
    if (disposed) return
    const report = input?.report ?? input
    lastReport = report || null
    const entries = normalizeEntries(report)
    const hasDetails = Boolean(
      report && (entries.length || report.steps?.length || report.requests?.length || report.budget),
    )
    section.hidden = !hasDetails
    if (!hasDetails) {
      body.replaceChildren()
      return
    }
    const counts = summarizeStepCounts(entries)
    toggleTitle.textContent =
      entries.length > 0
        ? `${byLocale(locale, 'Steps', '步骤历史', 'Historial')} (${entries.length})`
        : byLocale(locale, 'Activity details', '执行详情', 'Detalles')
    const bucketSummary = formatBucketSummary(counts, locale)
    toggleCounts.textContent = bucketSummary
    toggleCounts.hidden = !bucketSummary
    renderWorkflowContent(body, report, { document: doc, locale })
  }

  function setOpen(next) {
    if (disposed) return
    applyOpen(next)
  }

  function dispose() {
    if (disposed) return
    disposed = true
    toggle.removeEventListener('mousedown', onMouseDown)
    toggle.removeEventListener('click', onClick)
    section.remove?.()
    lastReport = null
  }

  return {
    element: section,
    update,
    setOpen,
    isOpen: () => open,
    getReport: () => lastReport,
    dispose,
  }
}

export { t }
