import { isDeepSeekVisionModel, isLoopbackUrl, isPrivateNetworkUrl } from './chat-vision.mjs'
import { geminiThinkingConfig } from './gemini-vision.mjs'
import { isOllamaCloudModel } from './local-discovery.mjs'
import { isCodexEffort, OPENAI_MODELS, codexEffortFor } from '../src/openai-models.mjs'

export const EFFORT_LEVELS = Object.freeze(['off', 'low', 'medium', 'high'])
export const EFFORT_MODES = Object.freeze(['auto', ...EFFORT_LEVELS])

const COMPLEX_CONNECTORS = [
  '然后',
  '接着',
  '并且',
  '之后',
  '最后',
  '再把',
  '对比',
  '比较',
  '整理',
  '汇总',
  '计算',
  '分别',
  '依次',
  '如果',
  '否则',
  '跨窗口',
  '另存为',
  '保存到',
  ';',
  '；',
  '->',
  '→',
  ' and then ',
  ' then ',
  ' after that ',
  ' finally ',
  ' compare ',
  ' calculate ',
  ' summarize ',
  ' step by step ',
]

const SIMPLE_ACTION_PREFIX =
  /^(?:(?:点击|单击|双击|右键|打开|切换|关闭|选中|选择|滚动|聚焦|点一下)\s*\S{1,24}|(?:click|open|focus|select|toggle|scroll|close|switch to)\s+[\w ."-]{1,40})$/i

const DEFAULT_TIMEOUTS_MS = Object.freeze({
  off: 30000,
  low: 45000,
  medium: 60000,
  high: 90000,
})

const GEMINI_25_FLASH_BUDGETS = Object.freeze({
  off: 0,
  low: 1024,
  medium: 4096,
  high: 8192,
})

const GEMINI_LEVEL_NAMES = Object.freeze({
  off: 'MINIMAL',
  low: 'LOW',
  medium: 'MEDIUM',
  high: 'HIGH',
})

const ANTHROPIC_THINKING_BUDGETS = Object.freeze({
  low: 1024,
  medium: 4096,
  high: 8192,
})

function normalizeModelName(model) {
  return typeof model === 'string' ? model.trim() : ''
}

function normalizeRequestedEffort(value) {
  if (value == null || value === '') return 'auto'
  const raw = String(value).trim().toLowerCase()
  if (raw === 'none' || raw === 'disabled' || raw === 'minimal') return 'off'
  if (EFFORT_MODES.includes(raw)) return raw
  return null
}

function goalText(goal) {
  if (typeof goal === 'string') return goal.trim()
  if (!goal || typeof goal !== 'object') return ''
  const parts = []
  if (typeof goal.originalRequest === 'string' && goal.originalRequest.trim()) {
    parts.push(goal.originalRequest.trim())
  }
  if (Array.isArray(goal.revisions)) {
    for (const rev of goal.revisions) {
      if (typeof rev === 'string' && rev.trim()) parts.push(rev.trim())
    }
  }
  return parts.join(' ; ')
}

export function isLocalEndpoint(url) {
  if (!url) return false
  return isLoopbackUrl(url) || isPrivateNetworkUrl(url)
}

export function classifyTaskComplexity(task = {}) {
  if (task?.complexity === 'simple' || task?.complexity === 'complex') {
    return { complexity: task.complexity, reasons: ['explicit-' + task.complexity] }
  }
  const reasons = []
  if (task?.reviewing || task?.verifyingGoal || task?.indexing) {
    return { complexity: 'simple', reasons: ['bounded-read-only'] }
  }
  if (task?.unit === true && !task?.goal?.revisions?.length && (!task?.history || task.history.length === 0)) {
    return { complexity: 'simple', reasons: ['single-step-unit'] }
  }
  if (Array.isArray(task?.goal?.revisions) && task.goal.revisions.length > 0) {
    reasons.push('has-revisions')
  }
  if (Number(task?.rounds) > 1) {
    reasons.push('multi-round')
  }
  if (Array.isArray(task?.history) && task.history.length >= 2) {
    reasons.push('multi-step-history')
  }
  if (task?.walkthrough || task?.workflow || task?.crossApp) {
    reasons.push('structured-multi-step')
  }
  const text = goalText(task?.goal)
  const lower = text.toLowerCase()
  if (text.length >= 48) {
    reasons.push('long-goal')
  }
  if (COMPLEX_CONNECTORS.some((token) => lower.includes(token))) {
    reasons.push('multi-step-cue')
  }
  if (reasons.length > 0) {
    return { complexity: 'complex', reasons }
  }
  if (text && SIMPLE_ACTION_PREFIX.test(text)) {
    return { complexity: 'simple', reasons: ['single-action-goal'] }
  }
  return { complexity: 'simple', reasons: ['short-single-step'] }
}

function isOfficialOpenAiOrigin(endpoint) {
  if (!endpoint) return false
  const parsed = endpoint instanceof URL ? endpoint : URL.parse(String(endpoint))
  return parsed?.origin === 'https://api.openai.com'
}

function isOpenAiReasoningModel(model) {
  const name = normalizeModelName(model)
  if (!name) return false
  return OPENAI_MODELS.includes(name) || /^(?:o1|o3|o4|gpt-5|gpt-6)(?:[-.]|$)/i.test(name)
}

function isAnthropicThinkingModel(model) {
  const name = normalizeModelName(model)
  return /^claude-(?:sonnet-4|opus-4|3-7-sonnet)(?:[-.]|$)/i.test(name)
}

function isDeepSeekThinkingCapable(model) {
  const name = normalizeModelName(model)
  return /(?:^|\/)deepseek-(?:reasoner|r1|v3\.2|v4)/i.test(name)
}

function filterValidLevels(levels) {
  if (!Array.isArray(levels)) return []
  const seen = new Set()
  const out = []
  for (const level of levels) {
    const norm = normalizeRequestedEffort(level)
    if (norm && norm !== 'auto' && !seen.has(norm)) {
      seen.add(norm)
      out.push(norm)
    }
  }
  return out
}

// Only advertise and transmit reasoning/effort parameters for services whose
// wire protocol and parameter support are explicitly established.
export function effortCapabilities({
  provider = '',
  slot = '',
  model = '',
  endpoint = '',
  capabilities = null,
} = {}) {
  const kind = String(provider || slot || '').trim().toLowerCase()
  const name = normalizeModelName(model)
  const local = isLocalEndpoint(endpoint) && !(kind === 'ollama' && isOllamaCloudModel(name))

  if (capabilities && capabilities.supported === false) {
    return {
      supported: false,
      levels: [],
      defaultLevel: null,
      wireFormat: null,
      engine: capabilities.engine || kind || 'unknown',
      local,
      reason: capabilities.reason || 'explicitly-unsupported',
    }
  }

  // Explicit service capability override (e.g. probed local Strata / vLLM / SGLang / llama.cpp).
  if (capabilities && capabilities.supported === true) {
    const levels = filterValidLevels(capabilities.levels)
    const wireFormat = capabilities.wireFormat || null
    if (!levels.length || !wireFormat) {
      return {
        supported: false,
        levels: [],
        defaultLevel: null,
        wireFormat: null,
        engine: capabilities.engine || kind || 'custom',
        local,
        reason: 'incomplete-capability-declaration',
      }
    }
    const defaultLevel = levels.includes(capabilities.defaultLevel) ? capabilities.defaultLevel : levels[0]
    return {
      supported: true,
      levels,
      defaultLevel,
      wireFormat,
      engine: capabilities.engine || kind || 'custom',
      local,
      optionalParams: Array.isArray(capabilities.optionalParams) ? [...capabilities.optionalParams] : undefined,
      reason: 'declared-supported',
    }
  }

  if (kind === 'valen' || kind === 'jev' || kind === 'decisions') {
    return {
      supported: false,
      levels: [],
      defaultLevel: null,
      wireFormat: null,
      engine: kind,
      local,
      reason: 'decision-protocol-fixed',
    }
  }

  if (kind === 'openai' || kind === 'primary' || kind === 'alternate') {
    const official = !endpoint || isOfficialOpenAiOrigin(endpoint)
    if (official && isOpenAiReasoningModel(name)) {
      return {
        supported: true,
        levels: ['low', 'medium', 'high'],
        defaultLevel: 'low',
        wireFormat: 'openai-responses',
        engine: 'openai',
        local: false,
        reason: 'openai-responses-reasoning',
      }
    }
    return {
      supported: false,
      levels: [],
      defaultLevel: null,
      wireFormat: null,
      engine: official ? 'openai' : 'proxy',
      local,
      reason: official ? 'model-effort-unconfirmed' : 'proxy-effort-unconfirmed',
    }
  }

  if (kind === 'gemini') {
    const clean = name.replace(/^models\//i, '')
    if (/^gemini-2\.5-flash(?:-|$)/i.test(clean)) {
      return {
        supported: true,
        levels: ['off', 'low', 'medium', 'high'],
        defaultLevel: 'low',
        wireFormat: 'gemini-thinking-budget',
        engine: 'gemini',
        local: false,
        reason: 'gemini-2.5-flash-budget',
      }
    }
    if (/^gemini-helium(?:-|$)/i.test(clean)) {
      return {
        supported: true,
        levels: ['off', 'low', 'medium', 'high'],
        defaultLevel: 'low',
        wireFormat: 'gemini-thinking-level',
        engine: 'gemini',
        local: false,
        reason: 'gemini-helium-level',
      }
    }
    if (/^gemini-4-(?:hydrogen|neon|carbon)(?:-|$)/i.test(clean)) {
      return {
        supported: true,
        levels: ['low', 'medium', 'high'],
        defaultLevel: 'low',
        wireFormat: 'gemini-thinking-level',
        engine: 'gemini',
        local: false,
        reason: 'gemini-4-level',
      }
    }
    // Check existing helper fallback so unknown Gemini models send nothing.
    const existing = geminiThinkingConfig(clean)
    return {
      supported: Boolean(existing),
      levels: existing ? ['low'] : [],
      defaultLevel: existing ? 'low' : null,
      wireFormat: existing ? 'gemini-thinking-level' : null,
      engine: 'gemini',
      local: false,
      reason: existing ? 'gemini-default-only' : 'gemini-model-unsupported',
    }
  }

  if (kind === 'deepseek') {
    if (name === 'deepseek-flash' || !name) {
      return {
        supported: true,
        levels: ['off'],
        defaultLevel: 'off',
        wireFormat: 'deepseek-thinking',
        engine: 'deepseek',
        local: false,
        reason: 'deepseek-flash-non-thinking',
      }
    }
    if (isDeepSeekThinkingCapable(name)) {
      return {
        supported: true,
        levels: ['off', 'low', 'medium', 'high'],
        defaultLevel: 'low',
        wireFormat: 'deepseek-chat',
        engine: 'deepseek',
        local: false,
        optionalParams: ['thinking', 'reasoning_effort'],
        reason: 'deepseek-thinking-model',
      }
    }
    return {
      supported: false,
      levels: [],
      defaultLevel: null,
      wireFormat: null,
      engine: 'deepseek',
      local: false,
      reason: 'deepseek-model-unconfirmed',
    }
  }

  if (kind === 'codex') {
    const modelInfo = capabilities?.modelInfo
    const rawLevels = Array.isArray(modelInfo?.efforts) ? modelInfo.efforts.filter(isCodexEffort) : ['low', 'medium', 'high']
    const defaultLevel = codexEffortFor(modelInfo, 'low')
    return {
      supported: rawLevels.length > 0,
      levels: rawLevels,
      defaultLevel,
      wireFormat: 'codex-effort',
      engine: 'codex',
      local: true,
      reason: modelInfo?.efforts?.length ? 'codex-model-catalog' : 'codex-default-efforts',
    }
  }

  if (kind === 'anthropic') {
    if (isAnthropicThinkingModel(name)) {
      return {
        supported: true,
        levels: ['off', 'low', 'medium', 'high'],
        defaultLevel: 'off',
        wireFormat: 'anthropic-thinking',
        engine: 'anthropic',
        local: false,
        reason: 'anthropic-claude-4-thinking',
      }
    }
    return {
      supported: false,
      levels: [],
      defaultLevel: null,
      wireFormat: null,
      engine: 'anthropic',
      local: false,
      reason: 'anthropic-model-unconfirmed',
    }
  }

  // OpenAI-compatible chat / local services (ollama, lmstudio, proxy, openrouter, nvidia):
  // Never guess reasoning parameters unless explicitly verified by capabilities
  // or a known DeepSeek model on a DeepSeek-compatible chat endpoint.
  if (kind === 'chat' && !local && isDeepSeekVisionModel(name) && isDeepSeekThinkingCapable(name)) {
    return {
      supported: true,
      levels: ['off', 'low', 'medium', 'high'],
      defaultLevel: 'low',
      wireFormat: 'deepseek-chat',
      engine: 'chat-deepseek',
      local: false,
      optionalParams: ['thinking', 'reasoning_effort'],
      reason: 'deepseek-compatible-chat',
    }
  }

  return {
    supported: false,
    levels: [],
    defaultLevel: null,
    wireFormat: null,
    engine: kind || 'unknown',
    local,
    reason: local ? 'local-service-capability-unconfirmed' : 'provider-effort-unconfirmed',
  }
}

export function buildEffortParams(wireFormat, effective) {
  if (!wireFormat || !effective) return {}
  switch (wireFormat) {
    case 'openai-responses':
      return { reasoning: { effort: effective } }
    case 'gemini-thinking-budget':
      return { thinkingConfig: { thinkingBudget: GEMINI_25_FLASH_BUDGETS[effective] ?? 1024 } }
    case 'gemini-thinking-level':
      return { thinkingConfig: { thinkingLevel: GEMINI_LEVEL_NAMES[effective] ?? 'LOW' } }
    case 'deepseek-thinking':
      return { thinking: { type: effective === 'off' ? 'disabled' : 'enabled' } }
    case 'deepseek-chat':
      return effective === 'off'
        ? { thinking: { type: 'disabled' } }
        : { reasoning_effort: effective }
    case 'anthropic-thinking':
      return effective === 'off'
        ? { thinking: { type: 'disabled' } }
        : { thinking: { type: 'enabled', budget_tokens: ANTHROPIC_THINKING_BUDGETS[effective] ?? 1024 } }
    case 'codex-effort':
      return { effort: effective }
    case 'enable-thinking-bool':
      return { enable_thinking: effective !== 'off' }
    case 'chat-template-thinking':
      return { chat_template_kwargs: { enable_thinking: effective !== 'off' } }
    case 'ollama-think':
      return { think: effective !== 'off' }
    case 'openai-reasoning-effort':
      return { reasoning_effort: effective === 'off' ? 'none' : effective }
    default:
      return {}
  }
}

function clampToSupported(target, levels) {
  if (levels.includes(target)) return { level: target, clamped: false }
  const targetIdx = EFFORT_LEVELS.indexOf(target)
  if (targetIdx === -1) return { level: levels[0], clamped: true }
  // Prefer nearest lower supported level; if none lower, pick lowest supported.
  for (let i = targetIdx - 1; i >= 0; i--) {
    if (levels.includes(EFFORT_LEVELS[i])) return { level: EFFORT_LEVELS[i], clamped: true }
  }
  return { level: levels[0], clamped: true }
}

export function timeoutForEffort(effective, { role = 'planner', baseTimeoutMs } = {}) {
  if (Number.isFinite(baseTimeoutMs) && baseTimeoutMs > 0) return Math.round(baseTimeoutMs)
  if (role === 'decision') return effective && effective !== 'off' ? 12000 : 2500
  if (role === 'review' || role === 'verify') return 14000
  return DEFAULT_TIMEOUTS_MS[effective] ?? DEFAULT_TIMEOUTS_MS.low
}

// Resolve selectable options, actual effective reasoning level, wire parameters,
// and step timeout without ever mutating the user's selected provider or model.
export function resolveModelEffort({
  provider = '',
  slot = '',
  model = '',
  endpoint = '',
  requested = 'auto',
  role = 'planner',
  task = {},
  capabilities = null,
  complexDefault = 'medium',
  simpleFastOff = false,
  baseTimeoutMs,
} = {}) {
  const cap = effortCapabilities({ provider, slot, model, endpoint, capabilities })
  const { complexity, reasons: complexityReasons } = classifyTaskComplexity(task)
  const normalizedRequest = normalizeRequestedEffort(requested)
  if (!normalizedRequest) {
    throw Error(`不支持的推理档位：${String(requested)}`)
  }

  const selectedModel = normalizeModelName(model)
  const selectedProvider = String(provider || slot || '').trim()

  if (!cap.supported || !cap.levels.length) {
    return {
      provider: selectedProvider,
      model: selectedModel,
      local: cap.local,
      role,
      complexity,
      complexityReasons,
      supported: false,
      applied: false,
      showSelector: false,
      options: [],
      requested: normalizedRequest,
      effective: null,
      adjusted: normalizedRequest !== 'auto',
      reason: cap.reason,
      wireFormat: null,
      params: {},
      optionalParams: [],
      timeoutMs: timeoutForEffort(null, { role, baseTimeoutMs }),
    }
  }

  let effective
  let reason
  let adjusted = false

  if (role === 'decision') {
    if (normalizedRequest !== 'auto' && task?.deliberateDecision === true) {
      const clamped = clampToSupported(normalizedRequest, cap.levels)
      effective = clamped.level
      adjusted = clamped.clamped
      reason = clamped.clamped ? 'decision-clamped-to-supported' : 'decision-deliberate-explicit'
    } else {
      effective = cap.levels.includes('off') ? 'off' : cap.levels[0]
      adjusted = normalizedRequest !== 'auto' && normalizedRequest !== effective
      reason = 'decision-fast-low-effort'
    }
  } else if (role === 'review' || role === 'verify') {
    effective = cap.levels.includes('off') ? 'off' : cap.levels[0]
    adjusted = normalizedRequest !== 'auto' && normalizedRequest !== effective
    reason = 'review-minimal-effort'
  } else if (normalizedRequest === 'auto') {
    if (complexity === 'simple') {
      const want = simpleFastOff && cap.levels.includes('off')
        ? 'off'
        : cap.levels.includes('low')
          ? 'low'
          : cap.levels[0]
      effective = want
      reason = 'simple-task-low-effort'
    } else {
      const target = cap.levels.includes(complexDefault) ? complexDefault : cap.defaultLevel
      effective = target
      reason = 'complex-task-auto-effort'
    }
  } else {
    const clamped = clampToSupported(normalizedRequest, cap.levels)
    effective = clamped.level
    adjusted = clamped.clamped
    reason = clamped.clamped ? 'clamped-to-supported' : 'user-selected'
  }

  const params = buildEffortParams(cap.wireFormat, effective)
  const applied = Object.keys(params).length > 0

  return {
    provider: selectedProvider,
    model: selectedModel,
    local: cap.local,
    role,
    complexity,
    complexityReasons,
    supported: true,
    applied,
    showSelector: cap.levels.length > 1 || complexity === 'complex',
    options: [...cap.levels],
    requested: normalizedRequest,
    effective,
    adjusted,
    reason,
    wireFormat: cap.wireFormat,
    params,
    optionalParams: cap.optionalParams ? [...cap.optionalParams] : Object.keys(params),
    timeoutMs: timeoutForEffort(effective, { role, baseTimeoutMs }),
  }
}

// Safely attach resolved effort parameters to a request payload only when the
// service explicitly supports them, never overwriting unrelated fields.
export function applyEffortToPayload(payload, resolution) {
  if (!payload || typeof payload !== 'object') throw Error('请求体必须是对象')
  if (!resolution?.supported || !resolution.applied || !resolution.params) {
    return { body: { ...payload }, applied: false, omittedKeys: [] }
  }
  const body = { ...payload }
  for (const [key, value] of Object.entries(resolution.params)) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      body[key] = { ...(payload[key] && typeof payload[key] === 'object' ? payload[key] : {}), ...value }
    } else {
      body[key] = value
    }
  }
  return { body, applied: true, appliedKeys: Object.keys(resolution.params) }
}

// Strip rejected effort parameters after an HTTP 400/422 from a compatible service.
export function stripEffortFromPayload(payload, resolution) {
  const keys = resolution?.optionalParams?.length
    ? resolution.optionalParams
    : Object.keys(resolution?.params ?? {})
  const body = { ...payload }
  const stripped = []
  for (const key of keys) {
    if (Object.hasOwn(body, key)) {
      delete body[key]
      stripped.push(key)
    }
  }
  return { body, stripped }
}
