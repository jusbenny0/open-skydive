import { createHash } from 'node:crypto'

// Deterministic authorized-window and selection fixtures.
export function createGuideFixture(initial = {}) {
  const scope = {
    authorized: initial.authorized ?? true,
    captureBlocked: initial.captureBlocked ?? false,
    revoked: initial.revoked ?? false,
    policy: initial.policy ?? 'allow',
    scopeId: initial.scopeId ?? 'scope-1',
    revision: initial.revision ?? 1,
    appId: initial.appId ?? 'com.example.docs',
    appName: initial.appName ?? 'Docs',
    windowId: initial.windowId ?? 'win-1',
    title: initial.title ?? 'Settings',
    region: initial.region ?? { x: 100, y: 80, width: 900, height: 640 },
    hasSelection: initial.hasSelection ?? true,
  }

  const screen = {
    step: initial.step ?? 1,
    scrollY: initial.scrollY ?? 0,
    windowId: scope.windowId,
    appId: scope.appId,
    occluded: false,
    renamed: false,
    ambiguous: false,
    complete: false,
    controlLabel: 'Export PDF',
  }

  const counts = {
    observe: 0,
    inspect: 0,
    suggestWindow: 0,
    bindSelection: 0,
    suggestSelection: 0,
    writes: 0,
  }

  const overlays = []
  const states = []
  const controlState = { activeControl: false, guide: true }

  function observe(signal, meta) {
    signal?.throwIfAborted?.()
    counts.observe++
    const payload = JSON.stringify({ ...screen, scopeRevision: scope.revision, region: scope.region })
    return {
      frame: payload,
      hash: createHash('sha256').update(payload).digest('hex'),
      appId: screen.appId,
      windowId: screen.windowId,
      occluded: screen.occluded,
      revoked: scope.revoked,
      meta,
      state: { ...screen },
    }
  }

  function inspect(context, obs, signal) {
    signal?.throwIfAborted?.()
    counts.inspect++
    const s = obs.state
    if (s.ambiguous) {
      return { status: 'paused', reason: 'ambiguous', message: '界面存在多个同名按钮，请确认后继续。' }
    }
    if (s.renamed) {
      return { status: 'paused', reason: 'target_renamed', message: '目标按钮已改名，已退出引导。' }
    }
    if (s.complete) {
      return { status: 'complete', message: '已完成 PDF 导出。', evidence: 'Exported banner visible.' }
    }
    if (s.step === 1) {
      return {
        status: 'step',
        stepNumber: 1,
        totalSteps: 2,
        stepKey: 'open-export',
        instruction: '点击右上角「导出」按钮',
        expectedVisibleState: '出现 PDF 导出确认框',
        highlight: {
          name: 'mark',
          x: 780,
          y: Math.max(40, 120 - s.scrollY),
          width: 120,
          height: 44,
          shape: 'box',
          color: 'blue',
          label: s.controlLabel,
        },
      }
    }
    return {
      status: 'step',
      stepNumber: 2,
      totalSteps: 2,
      stepKey: 'confirm-pdf',
      ...(context.currentStep?.stepKey === 'open-export'
        ? { verifiedStep: 'open-export', stepEvidence: 'Export dialog opened.' }
        : {}),
      instruction: '点击「保存为 PDF」完成导出',
      expectedVisibleState: '显示导出完成提示',
      highlight: {
        name: 'mark',
        x: 520,
        y: 480,
        width: 140,
        height: 48,
        shape: 'box',
        color: 'blue',
        label: '保存为 PDF',
      },
    }
  }

  return { scope, screen, counts, overlays, states, controlState, observe, inspect }
}

// Lightweight DOM mock for browser-compatible ui/one-shot-guide.mjs tests.
export function createMockDocument() {
  class MockElement {
    constructor(tagName, ownerDocument) {
      this.tagName = tagName.toUpperCase()
      this.ownerDocument = ownerDocument
      this.children = []
      this.parentNode = null
      this.attributes = new Map()
      this.dataset = {}
      this.listeners = new Map()
      this.className = ''
      this.textContent = ''
      this.hidden = false
      this.disabled = false
      this.value = ''
      this.title = ''
      this.placeholder = ''
      this.type = ''
      this.id = ''
      this.focused = false
    }
    append(...nodes) {
      for (const n of nodes) {
        if (!n) continue
        if (n.parentNode) n.remove()
        n.parentNode = this
        this.children.push(n)
      }
    }
    replaceChildren(...nodes) {
      for (const c of this.children) c.parentNode = null
      this.children = []
      this.append(...nodes)
    }
    remove() {
      if (!this.parentNode) return
      const idx = this.parentNode.children.indexOf(this)
      if (idx >= 0) this.parentNode.children.splice(idx, 1)
      this.parentNode = null
    }
    setAttribute(name, value) {
      this.attributes.set(name, String(value))
      if (name === 'id') this.id = String(value)
    }
    getAttribute(name) {
      return this.attributes.get(name) ?? null
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set())
      this.listeners.get(type).add(fn)
    }
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn)
    }
    dispatch(type, event = {}) {
      for (const fn of [...(this.listeners.get(type) ?? [])]) fn(event)
    }
    focus() {
      this.focused = true
    }
    findAll(predicate, out = []) {
      if (predicate(this)) out.push(this)
      for (const child of this.children) child.findAll(predicate, out)
      return out
    }
  }

  const doc = {
    head: null,
    body: null,
    createElement(tag) {
      return new MockElement(tag, doc)
    },
    getElementById(id) {
      return doc.head.findAll((el) => el.id === id)[0] ?? doc.body.findAll((el) => el.id === id)[0] ?? null
    },
  }
  doc.head = new MockElement('head', doc)
  doc.body = new MockElement('body', doc)
  return doc
}
