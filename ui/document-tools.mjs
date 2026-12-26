// Standalone browser-compatible UI component for optional local document tools.
// Communicates strictly through injected callbacks / window.sky.call; never
// reads user files, spawns scripts, or writes directly from the renderer.

const STYLE_ID = 'skydive-doc-tools-style'

const MODULE_OPERATIONS = Object.freeze({
  sheet: ['inspect', 'sort', 'summarize', 'fill', 'highlight'],
  word: ['inspect', 'replace', 'report'],
  slides: ['inspect', 'fill', 'create', 'reorder'],
  pdf: ['inspect', 'extract', 'merge', 'split', 'export'],
})

const OPERATION_EXAMPLES = Object.freeze({
  'sheet:inspect': {},
  'sheet:sort': { sheet: 'Sheet1', column: 'Amount', order: 'asc' },
  'sheet:summarize': { sheet: 'Sheet1', range: 'A1:D20' },
  'sheet:fill': { sheet: 'Sheet1', range: 'E2:E20', rule: 'total' },
  'sheet:highlight': { sheet: 'Sheet1', column: 'Status', rule: 'overdue' },
  'word:inspect': {},
  'word:replace': { find: '旧文案', replacement: '新文案' },
  'word:report': { sections: [{ title: '周报摘要', body: '本周进展' }] },
  'slides:inspect': {},
  'slides:fill': { fields: { title: '季度汇报' } },
  'slides:create': { titles: ['封面', '核心指标', '下一步'] },
  'slides:reorder': { order: [0, 2, 1] },
  'pdf:inspect': {},
  'pdf:extract': { pages: '1-3' },
  'pdf:merge': {},
  'pdf:split': { splits: [{ name: 'part-1', pages: '1-2' }, { name: 'part-2', pages: '3-4' }] },
  'pdf:export': { text: '中英混合报告 / Bilingual Summary', language: 'zh-CN' },
})

const COMPONENT_CSS = `
.skydive-doc-tools {
  display: grid;
  gap: 12px;
  font-family: inherit;
  color: var(--text, #183443);
}
.skydive-doc-card {
  border: 1px solid var(--border, #c5d3dc);
  border-radius: 12px;
  padding: 12px 14px;
  background: var(--surface, rgba(255, 255, 255, 0.92));
  display: grid;
  gap: 8px;
}
.skydive-doc-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.skydive-doc-between {
  justify-content: space-between;
}
.skydive-doc-badge {
  display: inline-block;
  font-size: 12px;
  font-weight: 600;
  padding: 2px 8px;
  border-radius: 999px;
  border: 1px solid currentColor;
}
.skydive-doc-badge[data-state="ready"] { color: #166534; }
.skydive-doc-badge[data-state="not-installed"] { color: #64748b; }
.skydive-doc-badge[data-state="disabled"] { color: #9a3412; }
.skydive-doc-badge[data-state="incomplete"],
.skydive-doc-badge[data-state="error"] { color: #b91c1c; }
.skydive-doc-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  gap: 6px;
}
.skydive-doc-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 8px;
  border-radius: 8px;
  background: var(--surface-subtle, rgba(24, 52, 67, 0.05));
  font-size: 13px;
}
.skydive-doc-pre {
  margin: 0;
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--surface-subtle, rgba(24, 52, 67, 0.06));
  max-height: 220px;
  overflow: auto;
  font-size: 12px;
  white-space: pre-wrap;
  word-break: break-word;
}
.skydive-doc-warn {
  color: #9a3412;
  font-size: 12px;
  margin: 0;
}
.skydive-doc-status {
  margin: 0;
  font-size: 13px;
  min-height: 18px;
}
.skydive-doc-tools textarea,
.skydive-doc-tools select {
  font: inherit;
  border: 1px solid var(--border, #b7c6d0);
  border-radius: 8px;
  padding: 6px 8px;
  background: transparent;
  color: inherit;
}
.skydive-doc-tools textarea {
  width: 100%;
  box-sizing: border-box;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12px;
}
@media (prefers-reduced-motion: reduce) {
  .skydive-doc-tools * {
    transition: none !important;
    animation: none !important;
  }
}
`

function ensureStyles(doc) {
  if (!doc || !doc.head) return
  if (doc.getElementById(STYLE_ID)) return
  const style = doc.createElement('style')
  style.id = STYLE_ID
  style.textContent = COMPONENT_CSS
  doc.head.append(style)
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function defaultTranslator(doc) {
  const lang = doc?.documentElement?.lang || ''
  const zh = !lang || lang.toLowerCase().startsWith('zh')
  return (cn, en) => (zh ? cn : en)
}

export function mountDocumentTools(root, callbacks = {}) {
  if (!root) throw Error('mountDocumentTools requires a root container element')
  const doc = root.ownerDocument || (typeof document !== 'undefined' ? document : null)
  if (!doc) throw Error('DOM document is unavailable')

  ensureStyles(doc)
  const t = callbacks.t || defaultTranslator(doc)
  const rawCall =
    callbacks.call ||
    (typeof window !== 'undefined' && window.sky?.call
      ? (action, payload) => window.sky.call('documentTools', { action, ...payload })
      : null)
  const invoke = (action, payload = {}) => {
    if (!rawCall) return Promise.reject(Error(t('当前环境未连接桌面文档服务', 'Desktop document service is unavailable')))
    return Promise.resolve(rawCall(action, payload))
  }

  let disposed = false
  let state = {
    runtime: null,
    files: [],
    preview: null,
    savedPaths: [],
    busy: false,
    error: '',
    statusMessage: '',
    module: 'sheet',
    operation: 'inspect',
  }

  const container = doc.createElement('section')
  container.className = 'skydive-doc-tools'
  container.setAttribute('aria-label', t('本地文档工具', 'Local Document Tools'))

  const el = (tag, props = {}, ...children) => {
    const node = doc.createElement(tag)
    for (const [key, val] of Object.entries(props)) {
      if (key === 'className') node.className = val
      else if (key === 'text') node.textContent = val
      else if (key === 'dataset') Object.assign(node.dataset, val)
      else if (key.startsWith('aria-') || key === 'role' || key === 'type' || key === 'rows' || key === 'title') {
        node.setAttribute(key, String(val))
      } else {
        node[key] = val
      }
    }
    for (const child of children) {
      if (child != null) node.append(child)
    }
    return node
  }

  // 1. Runtime card
  const runtimeBadge = el('span', { className: 'skydive-doc-badge', dataset: { state: 'not-installed' } })
  const runtimeNote = el('p', { className: 'skydive-doc-status' })
  const btnCheck = el('button', { type: 'button', text: t('检查环境', 'Check') })
  const btnInstall = el('button', { type: 'button', text: t('安装扩展', 'Install') })
  const btnImport = el('button', { type: 'button', text: t('离线导入', 'Offline Import') })
  const btnToggle = el('button', { type: 'button', text: t('停用', 'Disable') })
  const btnUninstall = el('button', { type: 'button', text: t('卸载', 'Uninstall') })
  const runtimeCard = el(
    'div',
    { className: 'skydive-doc-card', dataset: { section: 'runtime' } },
    el(
      'div',
      { className: 'skydive-doc-row skydive-doc-between' },
      el('strong', { text: t('可选文档运行环境（默认留在本机）', 'Optional Local Document Runtime') }),
      runtimeBadge,
    ),
    runtimeNote,
    el('div', { className: 'skydive-doc-row' }, btnCheck, btnInstall, btnImport, btnToggle, btnUninstall),
  )

  // 2. File selection card
  const btnPick = el('button', { type: 'button', text: t('选择文件…', 'Pick Files…') })
  const btnClearFiles = el('button', { type: 'button', text: t('清空清单', 'Clear') })
  const fileList = el('ul', { className: 'skydive-doc-list', dataset: { role: 'file-list' } })
  const filesCard = el(
    'div',
    { className: 'skydive-doc-card', dataset: { section: 'files' } },
    el(
      'div',
      { className: 'skydive-doc-row skydive-doc-between' },
      el('strong', { text: t('已授权文件清单', 'Selected Files') }),
      el('div', { className: 'skydive-doc-row' }, btnPick, btnClearFiles),
    ),
    fileList,
  )

  // 3. Structured command card
  const moduleSelect = el('select', { 'aria-label': t('文档模块', 'Document Module') })
  for (const mod of Object.keys(MODULE_OPERATIONS)) {
    const option = doc.createElement('option')
    option.value = mod
    option.textContent = mod
    moduleSelect.append(option)
  }
  const opSelect = el('select', { 'aria-label': t('操作类型', 'Operation') })
  const optionsInput = el('textarea', {
    rows: 4,
    'aria-label': t('结构化参数 (JSON)', 'Structured Options (JSON)'),
  })
  const btnRun = el('button', { type: 'button', text: t('执行并预览', 'Run & Preview') })
  const btnCancel = el('button', { type: 'button', text: t('取消任务', 'Cancel') })
  const commandCard = el(
    'div',
    { className: 'skydive-doc-card', dataset: { section: 'command' } },
    el('strong', { text: t('结构化命令派发（不修改原件）', 'Structured Command (Read-Only Source)') }),
    el('div', { className: 'skydive-doc-row' }, moduleSelect, opSelect, btnRun, btnCancel),
    optionsInput,
  )

  // 4. Preview & Approval card
  const previewSummary = el('p', { className: 'skydive-doc-status' })
  const previewWarnings = el('ul', { className: 'skydive-doc-list' })
  const previewBody = el('pre', { className: 'skydive-doc-pre' })
  const btnApprove = el('button', { type: 'button', text: t('批准并另存副本…', 'Approve & Save Copy…') })
  const btnDiscard = el('button', { type: 'button', text: t('放弃暂存', 'Discard') })
  const previewActions = el('div', { className: 'skydive-doc-row' }, btnApprove, btnDiscard)
  const previewCard = el(
    'div',
    { className: 'skydive-doc-card', dataset: { section: 'preview' } },
    el('strong', { text: t('变更预览与保存确认', 'Change Preview & Approval') }),
    previewSummary,
    previewWarnings,
    previewBody,
    previewActions,
  )

  // 5. Saved results card
  const savedList = el('ul', { className: 'skydive-doc-list', dataset: { role: 'saved-list' } })
  const savedCard = el(
    'div',
    { className: 'skydive-doc-card', dataset: { section: 'saved' } },
    el('strong', { text: t('已另存副本', 'Saved Copies') }),
    savedList,
  )

  // Global status line
  const statusLine = el('p', {
    className: 'skydive-doc-status',
    role: 'status',
    'aria-live': 'polite',
  })

  container.append(runtimeCard, filesCard, commandCard, previewCard, savedCard, statusLine)
  root.append(container)

  function syncOperationsSelect() {
    const ops = MODULE_OPERATIONS[state.module] || ['inspect']
    opSelect.textContent = ''
    for (const op of ops) {
      const option = doc.createElement('option')
      option.value = op
      option.textContent = op
      opSelect.append(option)
    }
    if (!ops.includes(state.operation)) state.operation = ops[0]
    opSelect.value = state.operation
    const sample = OPERATION_EXAMPLES[`${state.module}:${state.operation}`] ?? {}
    optionsInput.value = JSON.stringify(sample, null, 2)
  }

  function runtimeLabel(rt) {
    if (!rt) return t('未检测', 'Unknown')
    if (rt.status === 'ready') return t(`已就绪 v${rt.runtimeVersion || ''}`, `Ready v${rt.runtimeVersion || ''}`)
    if (rt.status === 'disabled') return t('已停用', 'Disabled')
    if (rt.status === 'incomplete') return t('依赖未全', 'Incomplete')
    if (rt.status === 'error') return t('环境异常', 'Error')
    return t('未安装（普通功能正常）', 'Not Installed (GUI unaffected)')
  }

  function render() {
    if (disposed) return
    const rt = state.runtime
    const busy = Boolean(state.busy)
    const installed = Boolean(rt?.installed)
    const enabled = Boolean(rt?.enabled)

    runtimeBadge.dataset.state = rt?.status || 'not-installed'
    runtimeBadge.textContent = runtimeLabel(rt)
    runtimeNote.textContent = !rt
      ? t('点击“检查环境”核对可选文档扩展状态。', 'Click Check to inspect the optional document runtime.')
      : !installed
        ? t('未安装文档扩展时，普通 GUI 桌面功能完整可用。', 'Normal GUI features work without installing this extension.')
        : !enabled
          ? t('文档扩展已停用，原环境保留在本地。', 'Extension is disabled; local environment is preserved.')
          : t(
              `Python ${rt.pythonVersion || '?'} · 目录 ${rt.dir || ''}`,
              `Python ${rt.pythonVersion || '?'} · ${rt.dir || ''}`,
            )

    btnCheck.disabled = busy
    btnInstall.disabled = busy
    btnImport.disabled = busy
    btnToggle.disabled = busy || !installed
    btnToggle.textContent = enabled ? t('停用', 'Disable') : t('启用', 'Enable')
    btnUninstall.disabled = busy || !installed

    // Files list
    btnPick.disabled = busy
    btnClearFiles.disabled = busy || !state.files.length
    fileList.textContent = ''
    if (!state.files.length) {
      fileList.append(el('li', { className: 'skydive-doc-item', text: t('尚未选择文件', 'No files selected') }))
    } else {
      for (const file of state.files) {
        const removeBtn = el('button', { type: 'button', text: t('移除', 'Remove') })
        removeBtn.disabled = busy
        removeBtn.onclick = () => runAction('removeFile', { handle: file.handle })
        const label = el('span', {
          text: `${file.handle} · ${file.name} (${file.kind}, ${formatBytes(file.size)})`,
        })
        fileList.append(el('li', { className: 'skydive-doc-item' }, label, removeBtn))
      }
    }

    // Command controls
    moduleSelect.value = state.module
    opSelect.value = state.operation
    moduleSelect.disabled = busy
    opSelect.disabled = busy
    optionsInput.disabled = busy
    btnRun.disabled = busy || !installed || !enabled
    btnCancel.disabled = !busy

    // Preview card
    const preview = state.preview
    previewWarnings.textContent = ''
    if (!preview) {
      previewSummary.textContent = t('执行只读或写入命令后将在此显示变更预览。', 'Run a command to preview results here.')
      previewBody.textContent = ''
      btnApprove.disabled = true
      btnDiscard.disabled = true
    } else {
      const res = preview.result || {}
      previewSummary.textContent = `${preview.module}.${preview.operation} · ${res.summary || ''}`
      for (const warning of res.warnings || []) {
        previewWarnings.append(el('li', { className: 'skydive-doc-warn', text: `⚠ ${warning}` }))
      }
      previewBody.textContent = JSON.stringify(
        {
          readOnly: preview.readOnly,
          changes: res.changes || [],
          preview: res.preview || {},
          outputs: (preview.outputs || []).map((o) => ({
            name: o.name,
            size: o.size,
            verified: o.verified,
            formatCheck: o.formatCheck,
            suggestedPath: o.suggestedPath,
          })),
        },
        null,
        2,
      )
      btnApprove.disabled = busy || !preview.canSave
      btnDiscard.disabled = busy || preview.readOnly
    }

    // Saved copies card
    savedList.textContent = ''
    if (!state.savedPaths.length) {
      savedList.append(el('li', { className: 'skydive-doc-item', text: t('尚无已保存副本', 'No saved copies yet') }))
    } else {
      for (const filePath of state.savedPaths) {
        const openBtn = el('button', { type: 'button', text: t('打开结果', 'Open Result') })
        const revealBtn = el('button', { type: 'button', text: t('定位目录', 'Reveal') })
        openBtn.disabled = busy
        revealBtn.disabled = busy
        openBtn.onclick = () => runAction('openResult', { path: filePath, reveal: false })
        revealBtn.onclick = () => runAction('openResult', { path: filePath, reveal: true })
        savedList.append(
          el(
            'li',
            { className: 'skydive-doc-item' },
            el('span', { text: filePath }),
            el('div', { className: 'skydive-doc-row' }, openBtn, revealBtn),
          ),
        )
      }
    }

    statusLine.textContent = state.error || state.statusMessage || ''
  }

  async function runAction(action, payload = {}) {
    if (disposed) return null
    state.error = ''
    if (action !== 'cancel') state.busy = true
    state.statusMessage = action === 'run' ? t('正在本地临时目录执行并核对…', 'Running in local temp workspace…') : ''
    render()
    try {
      const result = await invoke(action, payload)
      if (disposed) return null
      if (action === 'status' && result) {
        state.runtime = result.runtime ?? state.runtime
        state.files = Array.isArray(result.files) ? result.files : state.files
        state.preview = result.preview ?? state.preview
        state.savedPaths = Array.isArray(result.savedPaths) ? result.savedPaths : state.savedPaths
      } else if (action === 'install' || action === 'importOffline') {
        if (result?.status) state.runtime = result.status
        state.statusMessage = result?.cancelled ? t('已取消导入', 'Import cancelled') : t('运行环境已安装', 'Runtime installed')
      } else if (action === 'enable' || action === 'disable' || action === 'uninstall') {
        if (result?.runtime) state.runtime = result.runtime
        if (action === 'uninstall') state.preview = null
        state.statusMessage =
          action === 'uninstall'
            ? t('运行环境已卸载', 'Runtime uninstalled')
            : action === 'disable'
              ? t('运行环境已停用', 'Runtime disabled')
              : t('运行环境已启用', 'Runtime enabled')
      } else if (action === 'pickFiles' || action === 'removeFile' || action === 'clearFiles') {
        if (Array.isArray(result?.files)) state.files = result.files
      } else if (action === 'run') {
        state.preview = result
        state.statusMessage = result?.readOnly
          ? t('只读预览完成，未修改原件', 'Read-only preview complete')
          : t('暂存副本已核对，请确认后另存', 'Staged copy verified; confirm to Save As')
      } else if (action === 'discard' || action === 'cancel') {
        state.preview = null
        state.statusMessage = t('已取消并清理暂存', 'Cancelled and cleaned temporary files')
      } else if (action === 'saveCopy') {
        if (result?.saved) {
          state.preview = null
          const newPaths = Array.isArray(result.paths) ? result.paths : result.primaryPath ? [result.primaryPath] : []
          state.savedPaths = [...new Set([...state.savedPaths, ...newPaths])]
          state.statusMessage = t('已另存新副本，原件未改动', 'Saved new copy; original untouched')
          callbacks.onSaved?.(result)
        } else if (result?.cancelled) {
          state.statusMessage = t('已取消另存', 'Save cancelled')
        }
      } else if (action === 'openResult') {
        state.statusMessage = t('已请求打开结果副本', 'Opened saved copy')
      }
      callbacks.onChange?.({ ...state })
      return result
    } catch (error) {
      state.error = error?.message || String(error)
      callbacks.onError?.(error)
      return null
    } finally {
      state.busy = false
      render()
    }
  }

  moduleSelect.onchange = () => {
    state.module = moduleSelect.value
    syncOperationsSelect()
    render()
  }
  opSelect.onchange = () => {
    state.operation = opSelect.value
    const sample = OPERATION_EXAMPLES[`${state.module}:${state.operation}`] ?? {}
    optionsInput.value = JSON.stringify(sample, null, 2)
  }

  btnCheck.onclick = () => runAction('status', { probe: true })
  btnInstall.onclick = () => runAction('install')
  btnImport.onclick = () => runAction('importOffline')
  btnToggle.onclick = () => runAction(state.runtime?.enabled ? 'disable' : 'enable')
  btnUninstall.onclick = () => runAction('uninstall')
  btnPick.onclick = () => runAction('pickFiles')
  btnClearFiles.onclick = () => runAction('clearFiles')
  btnCancel.onclick = () => runAction('cancel')
  btnDiscard.onclick = () => runAction('discard', { runId: state.preview?.runId })
  btnApprove.onclick = () =>
    runAction('saveCopy', { runId: state.preview?.runId, revision: state.preview?.revision })
  btnRun.onclick = () => {
    let parsedOptions = {}
    const raw = optionsInput.value.trim()
    if (raw) {
      try {
        parsedOptions = JSON.parse(raw)
      } catch {
        state.error = t('参数必须是合法 JSON 对象', 'Options must be valid JSON')
        render()
        return
      }
    }
    void runAction('run', {
      module: state.module,
      operation: state.operation,
      handles: state.files.map((f) => f.handle),
      options: parsedOptions,
    })
  }

  const onKeyDown = (event) => {
    if (event.key === 'Escape' && state.busy) {
      event.preventDefault()
      void runAction('cancel')
    }
  }
  container.addEventListener('keydown', onKeyDown)

  syncOperationsSelect()
  render()
  if (callbacks.autoCheck !== false && rawCall) {
    void runAction('status', { probe: true })
  }

  return {
    update(patch = {}) {
      if (disposed || !patch || typeof patch !== 'object') return
      state = { ...state, ...patch }
      render()
    },
    refresh() {
      return runAction('status', { probe: true })
    },
    dispose() {
      if (disposed) return
      disposed = true
      container.removeEventListener('keydown', onKeyDown)
      container.remove()
    },
  }
}

export function openDocumentToolsDialog(call, options = {}) {
  const doc = options.document || (typeof document !== 'undefined' ? document : null)
  if (!doc) throw Error('DOM document is unavailable')
  const t = options.t || defaultTranslator(doc)
  const dialog = doc.createElement('dialog')
  dialog.id = 'documentToolsDialog'
  dialog.style.cssText = 'width:min(92vw,760px);border:1px solid #b7c6d0;border-radius:18px;padding:18px;color:#183443'

  const header = doc.createElement('div')
  header.style.cssText = 'display:flex;justify-content:space-between;align-items:center;margin-bottom:10px'
  const title = doc.createElement('strong')
  title.textContent = t('本地文档工具 · Office 扩展', 'Local Document Tools · Office Extension')
  const closeBtn = doc.createElement('button')
  closeBtn.type = 'button'
  closeBtn.textContent = t('关闭', 'Close')
  header.append(title, closeBtn)

  const mountRoot = doc.createElement('div')
  dialog.append(header, mountRoot)

  const wrappedCall = (action, payload) => call('documentTools', { action, ...payload })
  const mounted = mountDocumentTools(mountRoot, {
    ...options,
    t,
    call: wrappedCall,
  })

  const cleanup = () => {
    mounted.dispose()
    dialog.remove()
    void wrappedCall('close').catch(() => {})
  }
  closeBtn.onclick = () => {
    if (typeof dialog.close === 'function' && dialog.open) dialog.close()
    else cleanup()
  }
  dialog.onclose = cleanup
  doc.body.append(dialog)
  if (typeof dialog.showModal === 'function') dialog.showModal()

  return {
    dialog,
    update: mounted.update,
    close: () => closeBtn.onclick(),
    dispose: cleanup,
  }
}
