import { action, visibleOnly } from '../src/actions.mjs'

export const DEFAULT_BACKOFF_MS = Object.freeze([400, 600, 900, 1300, 1800, 2500, 3000])
export const DEFAULT_MAX_IDLE_POLLS = 40
export const DEFAULT_MAX_VERIFY_CALLS_PER_STEP = 12
export const DEFAULT_MAX_TOTAL_VERIFY_CALLS = 36

const OVERLAY_HIGHLIGHT_ACTIONS = new Set(['mark', 'arrow', 'draw'])
const ALLOWED_OVERLAY_ACTIONS = new Set(['mark', 'arrow', 'draw', 'clear'])
const SPATIAL_INPUT_ACTIONS = new Set(['click', 'doubleClick', 'rightClick', 'move'])
const NON_SPATIAL_INPUT_ACTIONS = new Set(['key', 'type', 'scroll', 'drag'])

const WALKTHROUGH_EXPLICIT_EN =
  /\b(?:show me how|teach me(?:\s+how)?|walk me through|guide me(?:\s+through|\s+step[- ]by[- ]step)?|step[- ]by[- ]step|walkthrough|how do i|how to|let me (?:do the )?click(?:ing)?|i['’]?ll click|i will click|i['’]?ll do the clicking|let me operate)\b/i
const WALKTHROUGH_EXPLICIT_ZH =
  /(?:教我|一步一步|一步步|逐步(?:引导|教学|教)?|分步(?:引导|教学)?|引导我|带我(?:一步步|逐步)?(?:去|打开|开启|关闭|设置|完成|操作)?|我自己(?:来)?点|我自己操作|引导教学)/
const WALKTHROUGH_HOW_ZH =
  /(?:怎么(?:样|才能)?|如何)(?:开启|打开|关闭|设置|调整|切换|启用|禁用|修改|更改|把|将|操作|使用)/
const SINGLE_STEP_POINT_PREFIX =
  /^(?:(?:请|请帮我|帮我)?(?:圈出|标出|标注|指出)|(?:please\s+)?(?:circle|mark|highlight|point to|locate))\b/i
const STOP_OR_RESUME = /^(?:停止|停下|取消|暂停|继续|stop|cancel|pause|resume)[。.!！?？]*$/i

const PAUSE_COMMAND = /^(?:暂停|等一下|稍等|先停一下|pause|hold on|wait a second)[。.!！?？]*$/i

const REVISION_PREFIX_ZH =
  /^(?:改口\s*[:：,，。]?\s*|改为\s*|改成\s*|换成\s*|换为\s*|其实(?:我想|我要|改为|改成)?\s*|不对[，,。\s]+(?:我要|我想|改为|改成|教我)?\s*|算了[，,。\s]+(?:教我|改为|改成|换成)?\s*|别[^，,。]{1,24}[了啦]?[，,。\s]+(?:改为|改成|换成|教我)?\s*)([\s\S]+)$/
const REVISION_PREFIX_EN =
  /^(?:revise(?:\s+the\s+current\s+(?:task|walkthrough|guide))?\s*[:：,]\s*|actually[,:\s]+|instead[,:\s]+|never\s*mind[,:\s]+|change(?:\s+(?:the\s+)?(?:goal|target|walkthrough))?\s+to\s+|switch(?:\s+(?:the\s+)?(?:goal|target|walkthrough))?\s+to\s+)([\s\S]+)$/i
const REVISION_NO_EN =
  /^no[,:\s]+((?:show me how|teach me|guide me|walk me through|let['’]?s|turn on|turn off|enable|disable|open|switch to|change to)[\s\S]+)$/i
const REVISION_TRAILING_INSTEAD_EN = /^([\s\S]+?)\s+instead[.!?]*$/i

function cleanText(value, max = 260) {
  if (typeof value !== 'string') return ''
  return value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
}

export function walkthroughLanguage(text) {
  if (typeof text !== 'string') return 'en'
  return /\p{Script=Han}/u.test(text) ? 'zh' : 'en'
}

export function isWalkthroughPauseCommand(text) {
  return typeof text === 'string' && PAUSE_COMMAND.test(text.trim())
}

// Detect multi-step walkthrough intent in Guide-only mode while preserving
// instant single-step annotation requests ("Show me Settings", "圈出设置", etc.).
export function isWalkthroughRequest(text) {
  if (typeof text !== 'string') return false
  const trimmed = text.trim()
  if (!trimmed || trimmed.length > 2500 || STOP_OR_RESUME.test(trimmed)) return false
  if (WALKTHROUGH_EXPLICIT_EN.test(trimmed) || WALKTHROUGH_EXPLICIT_ZH.test(trimmed)) return true
  if (SINGLE_STEP_POINT_PREFIX.test(trimmed)) return false
  return WALKTHROUGH_HOW_ZH.test(trimmed)
}

export function parseWalkthroughRevision(text) {
  if (typeof text !== 'string') return null
  const trimmed = text.trim()
  if (!trimmed || trimmed.length > 1000 || STOP_OR_RESUME.test(trimmed)) return null
  const zh = REVISION_PREFIX_ZH.exec(trimmed)
  if (zh) return cleanText(zh[1], 600) || null
  const en = REVISION_PREFIX_EN.exec(trimmed)
  if (en) return cleanText(en[1], 600) || null
  const noEn = REVISION_NO_EN.exec(trimmed)
  if (noEn) return cleanText(noEn[1], 600) || null
  const trailing = REVISION_TRAILING_INSTEAD_EN.exec(trimmed)
  if (trailing) return cleanText(trailing[1], 600) || null
  return null
}

function defaultCompleteMessage(lang) {
  return lang === 'zh' ? '目标状态已确认可见，引导教学完成。' : 'Target state confirmed visible. Walkthrough complete.'
}

function defaultPausedMessage(lang) {
  return lang === 'zh'
    ? '当前界面找不到下一步目标，请确认所在页面后点「继续引导」。'
    : 'The next target is not visible on this screen. Open the right view and click Resume guide.'
}

function defaultExpectedState(instruction, lang) {
  return lang === 'zh'
    ? `界面出现「${instruction}」对应的可见变化`
    : `Visible UI change confirming: ${instruction}`
}

function blockedInputMessage(a, lang) {
  if (a.name === 'key') {
    return lang === 'zh'
      ? `请手动按下 ${a.key} 键，完成后点击「继续引导」。仅标注模式不会代为按键。`
      : `Press ${a.key} yourself, then click Resume guide. Guide-only mode never sends keys.`
  }
  if (a.name === 'type') {
    return lang === 'zh'
      ? '请由你亲自输入所需内容，完成后点击「继续引导」。仅标注模式不会代为输入。'
      : 'Type the requested text yourself, then click Resume guide. Guide-only mode never injects text.'
  }
  if (a.name === 'scroll') {
    return lang === 'zh'
      ? '请手动滚动页面以显示目标控件，然后点击「继续引导」。'
      : 'Scroll the view yourself until the target is visible, then click Resume guide.'
  }
  return lang === 'zh'
    ? '该步骤需要你亲自操作，仅标注模式不会执行鼠标或键盘输入。完成后请点击「继续引导」。'
    : 'Please perform this step yourself. Guide-only mode never injects mouse or keyboard input. Click Resume guide when ready.'
}

function normalizeHighlight(raw, fallbackLabel) {
  if (!raw || typeof raw !== 'object') return null
  if (OVERLAY_HIGHLIGHT_ACTIONS.has(raw.name)) {
    const { verifiedStep, stepEvidence, ...validated } = action(raw)
    if (!validated.label && fallbackLabel) validated.label = cleanText(fallbackLabel, 100)
    return { ...validated, persistent: true }
  }
  if (SPATIAL_INPUT_ACTIONS.has(raw.name) && Number.isFinite(raw.x) && Number.isFinite(raw.y)) {
    const converted = action({
      name: 'mark',
      x: raw.x,
      y: raw.y,
      width: Number.isFinite(raw.width) ? raw.width : 110,
      height: Number.isFinite(raw.height) ? raw.height : 64,
      shape: 'box',
      color: 'blue',
      label: cleanText(raw.label || raw.note || fallbackLabel, 100) || undefined,
    })
    return { ...converted, persistent: true, _sanitizedFromInput: raw.name }
  }
  return null
}

function defaultExitMessage(reason, lang) {
  if (reason === 'revoked') {
    return lang === 'zh'
      ? '共享权限或授权范围已撤销，引导教学已退出。'
      : 'Permission or sharing scope was revoked. Guide exited.'
  }
  if (reason === 'app_switched') {
    return lang === 'zh'
      ? '已切换到其他应用，旧标注已撤回，引导教学已退出。'
      : 'Switched to another application. Annotation cleared and guide exited.'
  }
  if (reason === 'occluded') {
    return lang === 'zh'
      ? '目标区域被遮挡，已撤回标注并退出引导。'
      : 'Target area is occluded. Annotation cleared and guide exited.'
  }
  if (reason === 'target_renamed') {
    return lang === 'zh'
      ? '目标控件名称已变化，已退出引导以避免误导。'
      : 'Target control name changed. Guide exited to avoid ambiguity.'
  }
  return defaultPausedMessage(lang)
}

function inferPauseReason(text) {
  const lower = String(text || '').toLowerCase()
  if (/revoked|permission[_ ]denied|撤权|权限已撤销|无权限/.test(lower)) return 'revoked'
  if (/app[_ ]switch|switched app|different app|切换应用|已切换应用/.test(lower)) return 'app_switched'
  if (/occlud|obscur|covered|遮挡/.test(lower)) return 'occluded'
  if (/target[_ ]renamed|renamed|label changed|改名|重命名/.test(lower)) return 'target_renamed'
  if (/wrong[_ ]panel|unrelated|错误面板|无关面板|其他标签/.test(lower)) return 'wrong_panel'
  if (/hidden|not visible|找不到|未找到|隐藏/.test(lower)) return 'target_hidden'
  return 'ambiguous'
}

function stripStatusPrefix(text) {
  return cleanText(
    String(text || '').replace(
      /^(?:complete|done|paused|blocked|uncertain|ambiguous|wrong_panel|target_hidden|occluded|app_switched|target_renamed|revoked|已完成|已暂停|暂停|无法确认)\s*[:：-]?\s*/i,
      '',
    ),
    260,
  )
}

function deriveStepKey(stepKey, instruction, highlight) {
  const explicit = cleanText(stepKey, 120)
  if (explicit) return explicit.toLowerCase()
  const base = cleanText(instruction, 120).toLowerCase()
  if (base) return base
  if (highlight?.x != null && highlight?.y != null) return `mark:${highlight.x},${highlight.y}`
  return 'step'
}

// Bind the observation to the step being checked, independently of the next target.
function verification(proposal, currentStep) {
  if (!currentStep) return {}
  const verifiedStep = cleanText(proposal.verifiedStep, 120).toLowerCase()
  if (!verifiedStep || verifiedStep !== currentStep.stepKey) return {}
  const stepEvidence = cleanText(proposal.stepEvidence, 200)
  return stepEvidence ? { verifiedStep: currentStep.stepKey, stepEvidence } : {}
}

// Enforce the zero-synthetic-input and single-step-at-a-time invariants on ANY
// raw planner or walkthrough-inspector output.
export function sanitizeWalkthroughProposal(raw, { language = 'en', currentStep = null } = {}) {
  if (!raw) {
    return {
      status: 'paused',
      reason: 'ambiguous',
      message: defaultPausedMessage(language),
      sanitizedFromInput: false,
    }
  }

  // Case 1: Structured decision from a walkthrough inspector.
  if (!Array.isArray(raw) && typeof raw === 'object' && typeof raw.status === 'string') {
    if (raw.status === 'complete') {
      return {
        status: 'complete',
        message: cleanText(raw.message, 260) || defaultCompleteMessage(language),
        evidence: cleanText(raw.evidence, 260),
        sanitizedFromInput: false,
      }
    }
    if (raw.status === 'paused') {
      return {
        status: 'paused',
        reason: cleanText(raw.reason, 60) || 'ambiguous',
        message: cleanText(raw.message, 260) || defaultPausedMessage(language),
        blockedInput: Boolean(raw.blockedInput),
        sanitizedFromInput: Boolean(raw.sanitizedFromInput),
      }
    }
    if (raw.status === 'movePanel' && raw.movePanel?.name === 'movePanel') {
      return {
        status: 'movePanel',
        movePanel: action(raw.movePanel),
        sanitizedFromInput: false,
      }
    }
    if (raw.status === 'step') {
      if (raw.highlight && NON_SPATIAL_INPUT_ACTIONS.has(raw.highlight.name)) {
        return {
          status: 'paused',
          reason: 'input_blocked',
          blockedInput: true,
          blockedInputAction: raw.highlight.name,
          sanitizedFromInput: true,
          message: blockedInputMessage(raw.highlight, language),
        }
      }
      const instruction =
        cleanText(raw.instruction, 220) ||
        cleanText(raw.highlight?.label, 100) ||
        (language === 'zh' ? '请点击高亮标注的位置' : 'Click the highlighted target.')
      const normalized = normalizeHighlight(raw.highlight, instruction)
      if (!normalized) {
        return {
          status: 'paused',
          reason: 'ambiguous',
          message: defaultPausedMessage(language),
          sanitizedFromInput: false,
        }
      }
      const fromInput = normalized._sanitizedFromInput
      delete normalized._sanitizedFromInput
      const expectedVisibleState =
        cleanText(raw.expectedVisibleState, 240) || defaultExpectedState(instruction, language)
      return {
        status: 'step',
        stepNumber: Number.isInteger(raw.stepNumber) && raw.stepNumber > 0 ? raw.stepNumber : undefined,
        totalSteps: Number.isInteger(raw.totalSteps) && raw.totalSteps > 0 ? raw.totalSteps : undefined,
        stepKey: deriveStepKey(raw.stepKey, instruction, normalized),
        ...verification(raw, currentStep),
        instruction,
        expectedVisibleState,
        highlight: normalized,
        sanitizedFromInput: Boolean(fromInput),
        ...(fromInput ? { blockedInputAction: fromInput } : {}),
      }
    }
  }

  // Case 2: Raw action array from a generic vision planner.
  const actions = Array.isArray(raw) ? raw.filter((item) => item && typeof item === 'object') : []
  if (!actions.length) {
    return {
      status: 'paused',
      reason: 'ambiguous',
      message: defaultPausedMessage(language),
      sanitizedFromInput: false,
    }
  }

  if (actions[0].name === 'movePanel') {
    return {
      status: 'movePanel',
      movePanel: action(actions[0]),
      sanitizedFromInput: false,
    }
  }

  if (actions.length === 1 && actions[0].name === 'done') {
    const text = cleanText(actions[0].text, 260)
    if (
      /^complete\b/i.test(text) ||
      /^(?:已完成|已开启|已经开启|目标已完成|完成)(?:[:：,，\s]|$)/.test(text)
    ) {
      return {
        status: 'complete',
        message: stripStatusPrefix(text) || defaultCompleteMessage(language),
        evidence: text,
        sanitizedFromInput: false,
      }
    }
    return {
      status: 'paused',
      reason: inferPauseReason(text),
      message: stripStatusPrefix(text) || defaultPausedMessage(language),
      sanitizedFromInput: false,
    }
  }

  // Never render multiple steps or highlights at once: take only the first actionable item.
  const first = actions.find((a) => a.name !== 'clear' && a.name !== 'wait' && a.name !== 'done') ?? actions[0]
  if (NON_SPATIAL_INPUT_ACTIONS.has(first.name)) {
    return {
      status: 'paused',
      reason: 'input_blocked',
      blockedInput: true,
      blockedInputAction: first.name,
      sanitizedFromInput: true,
      message: blockedInputMessage(first, language),
    }
  }

  const fallbackInstruction =
    cleanText(first.label, 100) ||
    cleanText(first.note, 180) ||
    cleanText(currentStep?.instruction, 180) ||
    (language === 'zh' ? '请点击高亮标注的控件' : 'Click the highlighted control.')
  const normalized = normalizeHighlight(first, fallbackInstruction)
  if (!normalized) {
    return {
      status: 'paused',
      reason: 'ambiguous',
      message: defaultPausedMessage(language),
      sanitizedFromInput: !visibleOnly.has(first.name),
    }
  }
  const fromInput = normalized._sanitizedFromInput
  delete normalized._sanitizedFromInput
  const expectedVisibleState =
    cleanText(first.note, 240) ||
    cleanText(first.expectedEffect, 240) ||
    defaultExpectedState(fallbackInstruction, language)
  return {
    status: 'step',
    stepKey: deriveStepKey(null, fallbackInstruction, normalized),
    ...verification(first, currentStep),
    instruction: fallbackInstruction,
    expectedVisibleState,
    highlight: normalized,
    sanitizedFromInput: Boolean(fromInput),
    ...(fromInput ? { blockedInputAction: fromInput } : {}),
  }
}

function sameHighlightGeometry(prev, next) {
  if (!prev || !next) return false
  if (prev.name !== next.name) return false
  if (prev.name === 'arrow' && (prev.x2 !== next.x2 || prev.y2 !== next.y2)) return false
  if (prev.name === 'draw') return JSON.stringify(prev.points) === JSON.stringify(next.points)
  if (prev.x != null && next.x != null) {
    if (Math.abs(prev.x - next.x) > 12 || Math.abs(prev.y - next.y) > 12) return false
  } else if (prev.x != null || next.x != null) {
    return false
  }
  if (prev.width != null && next.width != null) {
    if (Math.abs(prev.width - next.width) > 16 || Math.abs(prev.height - next.height) > 16) return false
  }
  return true
}

function defaultSleep(ms, signal) {
  if (signal?.aborted) return Promise.reject(signal.reason)
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    timer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function publicStep(step) {
  if (!step) return null
  return {
    stepNumber: step.stepNumber,
    stepKey: step.stepKey,
    instruction: step.instruction,
    expectedVisibleState: step.expectedVisibleState,
    highlight: step.highlight ? { ...step.highlight } : null,
  }
}

function formatGoalPayload(goal, revisions) {
  return revisions?.length ? { originalRequest: goal, revisions: revisions.slice() } : goal
}

// Read-only guided walkthrough state machine with strictly monotonic generationId
// fencing, bounded backoff polling, and zero synthetic OS input paths.
export class GuidedWalkthrough {
  #generationId = 0
  #controller = null
  #waitController = null
  #activitySeq = 0
  #overlayRetracted = false
  #pendingExit = null
  #lockedAppId = null
  #exitOnAppSwitch = true
  #cancelReason = null

  constructor({
    observe,
    inspect,
    overlay,
    movePanel = null,
    backoffMs = DEFAULT_BACKOFF_MS,
    maxIdlePolls = DEFAULT_MAX_IDLE_POLLS,
    maxVerifyCallsPerStep = DEFAULT_MAX_VERIFY_CALLS_PER_STEP,
    maxTotalVerifyCalls = DEFAULT_MAX_TOTAL_VERIFY_CALLS,
    sleep = defaultSleep,
    now = () => performance.now(),
  }) {
    if (typeof observe !== 'function') throw TypeError('GuidedWalkthrough requires observe()')
    if (typeof inspect !== 'function') throw TypeError('GuidedWalkthrough requires inspect()')
    if (typeof overlay !== 'function') throw TypeError('GuidedWalkthrough requires overlay()')
    this.observe = observe
    this.inspect = inspect
    this.overlay = overlay
    this.movePanel = movePanel
    this.backoffMs = Array.isArray(backoffMs) && backoffMs.length ? backoffMs.slice() : [...DEFAULT_BACKOFF_MS]
    this.maxIdlePolls = Number.isInteger(maxIdlePolls) && maxIdlePolls > 0 ? maxIdlePolls : DEFAULT_MAX_IDLE_POLLS
    this.maxVerifyCallsPerStep =
      Number.isInteger(maxVerifyCallsPerStep) && maxVerifyCallsPerStep > 0
        ? maxVerifyCallsPerStep
        : DEFAULT_MAX_VERIFY_CALLS_PER_STEP
    this.maxTotalVerifyCalls =
      Number.isInteger(maxTotalVerifyCalls) && maxTotalVerifyCalls > 0
        ? maxTotalVerifyCalls
        : DEFAULT_MAX_TOTAL_VERIFY_CALLS
    this.sleep = sleep
    this.now = now
  }

  get generationId() {
    return this.#generationId
  }

  #bump(reason = 'cancelled') {
    this.#generationId++
    this.#cancelReason = reason
    const wait = this.#waitController
    this.#waitController = null
    if (wait && !wait.signal.aborted) wait.abort(reason)
    const prev = this.#controller
    this.#controller = null
    if (prev && !prev.signal.aborted) prev.abort(new DOMException(reason, 'AbortError'))
    return this.#generationId
  }

  #isCurrent(gen, signal) {
    return gen === this.#generationId && !signal.aborted
  }

  #emitOverlay(gen, signal, a) {
    if (!this.#isCurrent(gen, signal)) return false
    if (!a || typeof a !== 'object' || !ALLOWED_OVERLAY_ACTIONS.has(a.name)) {
      throw Error('引导教学只允许只读覆盖层标注')
    }
    this.overlay(a)
    return true
  }

  #emitState(gen, signal, update, phase, text, walkthrough) {
    if (!this.#isCurrent(gen, signal)) return false
    update?.(phase, text, { walkthrough })
    return true
  }

  cancel(reason = 'cancelled') {
    const active = Boolean(this.#controller)
    const gen = this.#bump(reason)
    if (active) this.overlay({ name: 'clear' })
    return gen
  }

  scopeChange(reason = 'scope-changed') {
    return this.cancel(reason)
  }

  // Retract stale highlights immediately when the user clicks, scrolls, or
  // switches windows, and wake the loop to verify the next step or exit cleanly.
  notifyActivity(event) {
    const type = typeof event === 'string' ? event : event?.type
    if (!this.#controller || !type) return { handled: false, retracted: false }
    if (type === 'revoked') {
      this.cancel('revoked')
      return { handled: true, retracted: true, action: 'exit', reason: 'revoked' }
    }
    const appSwitched =
      (type === 'app-switch' && event?.verify !== true) ||
      (type === 'window-change' &&
        this.#exitOnAppSwitch &&
        this.#lockedAppId &&
        event?.appId &&
        event.appId !== this.#lockedAppId)
    if (type === 'occluded' || type === 'target-renamed' || appSwitched) {
      const reason =
        type === 'target-renamed' ? 'target_renamed' : type === 'occluded' ? 'occluded' : 'app_switched'
      this.overlay({ name: 'clear' })
      this.#overlayRetracted = true
      this.#activitySeq++
      this.#pendingExit = {
        reason,
        message: typeof event === 'object' ? cleanText(event.message, 260) : '',
      }
      const wait = this.#waitController
      this.#waitController = null
      if (wait && !wait.signal.aborted) wait.abort(reason)
      return { handled: true, retracted: true, action: 'exit', reason }
    }
    if (type === 'click' || type === 'scroll' || type === 'window-change' || type === 'app-switch') {
      this.overlay({ name: 'clear' })
      this.#overlayRetracted = true
      this.#activitySeq++
      const wait = this.#waitController
      this.#waitController = null
      if (wait && !wait.signal.aborted) wait.abort('activity:' + type)
      return { handled: true, retracted: true, action: 'recheck', type }
    }
    return { handled: false, retracted: false }
  }

  async run({
    goal,
    revisions = null,
    resumed = false,
    // Append directly to the task history so a synchronous pause retains verified steps.
    completedSteps = [],
    signal: parentSignal,
    update,
    appId = null,
    exitOnAppSwitch = true,
  }) {
    const gen = this.#bump(resumed ? 'resume' : 'start')
    this.#activitySeq = 0
    this.#overlayRetracted = false
    this.#pendingExit = null
    this.#lockedAppId = appId ?? null
    this.#exitOnAppSwitch = exitOnAppSwitch !== false
    this.#cancelReason = null
    const localController = (this.#controller = new AbortController())
    const signal = parentSignal ? AbortSignal.any([parentSignal, localController.signal]) : localController.signal
    const onParentAbort = () => {
      if (this.#controller === localController) {
        this.#bump('parent-aborted')
        this.overlay({ name: 'clear' })
      }
    }
    parentSignal?.addEventListener('abort', onParentAbort, { once: true })

    const goalPayload = formatGoalPayload(goal, revisions)
    const activeText = revisions?.length ? revisions.at(-1) : goal
    const language = walkthroughLanguage(activeText) || walkthroughLanguage(goal)
    const observeLabel =
      language === 'zh'
        ? resumed
          ? '正在重新确认当前界面进度…'
          : '正在观察当前界面…'
        : resumed
          ? 'Checking your current progress on screen…'
          : 'Inspecting the current screen…'

    const finishCancelled = () => ({
      status: 'cancelled',
      ...(this.#cancelReason && this.#cancelReason !== 'cancelled' ? { reason: this.#cancelReason } : {}),
      generationId: gen,
      completedSteps,
    })

    const consumePendingExit = (step) => {
      if (!this.#pendingExit) return null
      const exit = this.#pendingExit
      this.#pendingExit = null
      this.#emitOverlay(gen, signal, { name: 'clear' })
      return {
        status: 'paused',
        reason: exit.reason,
        message: exit.message || defaultExitMessage(exit.reason, language),
        ...(step ? { step: publicStep(step) } : {}),
        completedSteps,
        generationId: gen,
      }
    }

    const checkObservation = (obs, step) => {
      if (obs?.revoked === true) {
        this.#cancelReason = 'revoked'
        this.#emitOverlay(gen, signal, { name: 'clear' })
        return { status: 'cancelled', reason: 'revoked', generationId: gen, completedSteps }
      }
      if (obs?.occluded === true) {
        this.#emitOverlay(gen, signal, { name: 'clear' })
        return {
          status: 'paused',
          reason: 'occluded',
          message: defaultExitMessage('occluded', language),
          ...(step ? { step: publicStep(step) } : {}),
          completedSteps,
          generationId: gen,
        }
      }
      if (obs?.appId != null && obs.appId !== '') {
        if (!this.#lockedAppId) {
          this.#lockedAppId = obs.appId
        } else if (this.#exitOnAppSwitch && obs.appId !== this.#lockedAppId) {
          this.#emitOverlay(gen, signal, { name: 'clear' })
          return {
            status: 'paused',
            reason: 'app_switched',
            message: defaultExitMessage('app_switched', language),
            ...(step ? { step: publicStep(step) } : {}),
            completedSteps,
            generationId: gen,
          }
        }
      }
      return null
    }

    try {
      if (!this.#isCurrent(gen, signal)) return finishCancelled()
      this.#emitOverlay(gen, signal, { name: 'clear' })
      this.#emitState(gen, signal, update, 'thinking', observeLabel, {
        active: true,
        status: 'observing',
        generationId: gen,
        paused: false,
      })

      let currentStep = null
      let lastObservedHash = null
      let assessMoves = 0

      // Initial or resumed fresh observation loop (allows at most 2 panel dodges).
      for (;;) {
        const pendingExit = consumePendingExit(null)
        if (pendingExit) return pendingExit
        const seqBefore = this.#activitySeq
        const obs = await this.observe(signal, {
          generationId: gen,
          reason: resumed ? 'resume' : 'initial',
        })
        if (!this.#isCurrent(gen, signal)) return finishCancelled()
        const exitAfterObs = consumePendingExit(null) || checkObservation(obs, null)
        if (exitAfterObs) return exitAfterObs
        if (this.#activitySeq !== seqBefore) continue
        lastObservedHash = obs.hash

        const raw = await this.inspect(
          {
            phase: resumed ? 'resume' : 'assess',
            goal: goalPayload,
            language,
            currentStep: null,
            completedSteps: completedSteps.slice(),
            generationId: gen,
          },
          obs,
          signal,
        )
        if (!this.#isCurrent(gen, signal)) return finishCancelled()
        const exitAfterInspect = consumePendingExit(null)
        if (exitAfterInspect) return exitAfterInspect
        if (this.#activitySeq !== seqBefore) continue
        const decision = sanitizeWalkthroughProposal(raw, { language })

        if (decision.status === 'movePanel' && this.movePanel && assessMoves < 2) {
          assessMoves++
          await this.movePanel(decision.movePanel, signal)
          if (!this.#isCurrent(gen, signal)) return finishCancelled()
          continue
        }
        if (decision.status === 'complete') {
          this.#emitOverlay(gen, signal, { name: 'clear' })
          return {
            status: 'complete',
            alreadyComplete: !resumed && completedSteps.length === 0,
            message: decision.message,
            evidence: decision.evidence,
            completedSteps,
            generationId: gen,
          }
        }
        if (decision.status !== 'step') {
          this.#emitOverlay(gen, signal, { name: 'clear' })
          return {
            status: 'paused',
            reason: decision.reason || 'ambiguous',
            message: decision.message || defaultPausedMessage(language),
            blockedInput: Boolean(decision.blockedInput),
            sanitizedFromInput: Boolean(decision.sanitizedFromInput),
            completedSteps,
            generationId: gen,
          }
        }

        const stepNumber = decision.stepNumber ?? completedSteps.length + 1
        currentStep = {
          stepNumber,
          totalSteps: decision.totalSteps,
          stepKey: decision.stepKey,
          instruction: decision.instruction,
          expectedVisibleState: decision.expectedVisibleState,
          highlight: decision.highlight,
          shownAt: this.now(),
        }
        this.#overlayRetracted = false
        this.#emitOverlay(gen, signal, { name: 'clear' })
        this.#emitOverlay(gen, signal, currentStep.highlight)
        this.#emitState(gen, signal, update, 'running', currentStep.instruction, {
          active: true,
          status: 'guiding',
          stepNumber: currentStep.stepNumber,
          ...(currentStep.totalSteps ? { totalSteps: currentStep.totalSteps } : {}),
          stepKey: currentStep.stepKey,
          instruction: currentStep.instruction,
          expectedVisibleState: currentStep.expectedVisibleState,
          generationId: gen,
          paused: false,
          sanitizedFromInput: Boolean(decision.sanitizedFromInput),
        })
        break
      }

      // Bounded observation and state verification loop.
      let pollIndex = 0
      let idlePolls = 0
      let verifyCallsThisStep = 0
      let totalVerifyCalls = 0
      let panelMovesThisStep = 0

      for (;;) {
        if (!this.#isCurrent(gen, signal)) return finishCancelled()
        const exitBeforeWait = consumePendingExit(currentStep)
        if (exitBeforeWait) return exitBeforeWait
        if (
          idlePolls >= this.maxIdlePolls ||
          verifyCallsThisStep >= this.maxVerifyCallsPerStep ||
          totalVerifyCalls >= this.maxTotalVerifyCalls
        ) {
          this.#emitOverlay(gen, signal, { name: 'clear' })
          const message =
            language === 'zh'
              ? '暂未观察到当前步骤的界面变化，已暂停等待。完成这一步或准备好后，点击「继续引导」。'
              : 'No matching UI change was observed yet, so the walkthrough paused. Click Resume guide when ready.'
          return {
            status: 'paused',
            reason: 'poll_budget',
            message,
            step: publicStep(currentStep),
            completedSteps,
            generationId: gen,
          }
        }

        let wokeByActivity = this.#overlayRetracted
        if (!wokeByActivity) {
          const waitMs = this.backoffMs[Math.min(pollIndex, this.backoffMs.length - 1)]
          pollIndex++
          idlePolls++

          const waitController = (this.#waitController = new AbortController())
          const waitSignal = AbortSignal.any([signal, waitController.signal])
          try {
            await this.sleep(waitMs, waitSignal)
          } catch {
            if (!this.#isCurrent(gen, signal)) return finishCancelled()
            if (waitController.signal.aborted) {
              wokeByActivity = true
            } else {
              throw Error('引导等待中断')
            }
          } finally {
            if (this.#waitController === waitController) this.#waitController = null
          }
        }
        if (!this.#isCurrent(gen, signal)) return finishCancelled()
        const exitAfterWait = consumePendingExit(currentStep)
        if (exitAfterWait) return exitAfterWait

        if (wokeByActivity) {
          pollIndex = 0
          lastObservedHash = null
        }

        const seqBefore = this.#activitySeq
        const obs = await this.observe(signal, {
          generationId: gen,
          reason: wokeByActivity ? 'activity' : 'poll',
          stepKey: currentStep.stepKey,
          pollIndex,
        })
        if (!this.#isCurrent(gen, signal)) return finishCancelled()
        const exitAfterObs = consumePendingExit(currentStep) || checkObservation(obs, currentStep)
        if (exitAfterObs) return exitAfterObs
        if (this.#activitySeq !== seqBefore) {
          lastObservedHash = null
          continue
        }

        // Unchanged screen never triggers model verification and never advances a step
        // unless a click/scroll/window-change retracted the previous highlight.
        if (!wokeByActivity && obs.hash === lastObservedHash) continue
        lastObservedHash = obs.hash
        verifyCallsThisStep++
        totalVerifyCalls++

        const raw = await this.inspect(
          {
            phase: 'verify',
            goal: goalPayload,
            language,
            currentStep: publicStep(currentStep),
            completedSteps: completedSteps.slice(),
            generationId: gen,
          },
          obs,
          signal,
        )
        if (!this.#isCurrent(gen, signal)) return finishCancelled()
        const exitAfterInspect = consumePendingExit(currentStep)
        if (exitAfterInspect) return exitAfterInspect
        if (this.#activitySeq !== seqBefore) {
          lastObservedHash = null
          continue
        }

        const decision = sanitizeWalkthroughProposal(raw, { language, currentStep })

        if (decision.status === 'movePanel' && this.movePanel && panelMovesThisStep < 2) {
          panelMovesThisStep++
          await this.movePanel(decision.movePanel, signal)
          if (!this.#isCurrent(gen, signal)) return finishCancelled()
          lastObservedHash = null
          pollIndex = 0
          continue
        }

        if (decision.status === 'complete') {
          completedSteps.push({
            stepKey: currentStep.stepKey,
            instruction: currentStep.instruction,
            expectedVisibleState: currentStep.expectedVisibleState,
            verifiedAt: this.now(),
          })
          this.#overlayRetracted = false
          this.#emitOverlay(gen, signal, { name: 'clear' })
          return {
            status: 'complete',
            alreadyComplete: false,
            message: decision.message,
            evidence: decision.evidence,
            completedSteps,
            generationId: gen,
          }
        }

        // A different target without verification is ambiguous. Do not reveal it.
        const unverifiedChange = !decision.stepEvidence &&
          decision.stepKey !== currentStep.stepKey &&
          decision.expectedVisibleState !== currentStep.expectedVisibleState
        if (decision.status !== 'step' || unverifiedChange) {
          this.#overlayRetracted = false
          this.#emitOverlay(gen, signal, { name: 'clear' })
          return {
            status: 'paused',
            reason: decision.reason || 'ambiguous',
            message: decision.message || defaultPausedMessage(language),
            blockedInput: Boolean(decision.blockedInput),
            sanitizedFromInput: Boolean(decision.sanitizedFromInput),
            step: publicStep(currentStep),
            completedSteps,
            generationId: gen,
          }
        }

        // Reposition or restore the current hint after retraction without advancing or resetting budget.
        if (!decision.stepEvidence) {
          if (this.#overlayRetracted || !sameHighlightGeometry(currentStep.highlight, decision.highlight)) {
            const relocated = !sameHighlightGeometry(currentStep.highlight, decision.highlight)
            currentStep.highlight = { ...decision.highlight, label: currentStep.highlight.label }
            this.#overlayRetracted = false
            this.#emitOverlay(gen, signal, { name: 'clear' })
            this.#emitOverlay(gen, signal, currentStep.highlight)
            this.#emitState(gen, signal, update, 'running', currentStep.instruction, {
              active: true,
              status: 'guiding',
              stepNumber: currentStep.stepNumber,
              ...(currentStep.totalSteps ? { totalSteps: currentStep.totalSteps } : {}),
              stepKey: currentStep.stepKey,
              instruction: currentStep.instruction,
              expectedVisibleState: currentStep.expectedVisibleState,
              generationId: gen,
              paused: false,
              relocated,
            })
          }
          continue
        }

        // Previous step visibly verified (or user took an alternate equivalent path):
        // clear old highlight and advance to the single next unsatisfied step.
        completedSteps.push({
          stepKey: currentStep.stepKey,
          instruction: currentStep.instruction,
          expectedVisibleState: currentStep.expectedVisibleState,
          evidence: decision.stepEvidence,
          verifiedAt: this.now(),
        })
        const nextStepNumber = decision.stepNumber ?? completedSteps.length + 1
        currentStep = {
          stepNumber: nextStepNumber,
          totalSteps: decision.totalSteps,
          stepKey: decision.stepKey,
          instruction: decision.instruction,
          expectedVisibleState: decision.expectedVisibleState,
          highlight: decision.highlight,
          shownAt: this.now(),
        }
        pollIndex = 0
        idlePolls = 0
        verifyCallsThisStep = 0
        panelMovesThisStep = 0
        this.#overlayRetracted = false
        this.#emitOverlay(gen, signal, { name: 'clear' })
        this.#emitOverlay(gen, signal, currentStep.highlight)
        this.#emitState(gen, signal, update, 'running', currentStep.instruction, {
          active: true,
          status: 'guiding',
          stepNumber: currentStep.stepNumber,
          ...(currentStep.totalSteps ? { totalSteps: currentStep.totalSteps } : {}),
          stepKey: currentStep.stepKey,
          instruction: currentStep.instruction,
          expectedVisibleState: currentStep.expectedVisibleState,
          generationId: gen,
          paused: false,
          sanitizedFromInput: Boolean(decision.sanitizedFromInput),
        })
      }
    } catch (error) {
      if (!this.#isCurrent(gen, signal)) return finishCancelled()
      this.#emitOverlay(gen, signal, { name: 'clear' })
      throw error
    } finally {
      parentSignal?.removeEventListener('abort', onParentAbort)
      this.#waitController = null
      this.#pendingExit = null
      this.#overlayRetracted = false
      this.#lockedAppId = null
      if (this.#controller === localController) this.#controller = null
    }
  }
}

export function createWalkthroughController(options) {
  return new GuidedWalkthrough(options)
}
