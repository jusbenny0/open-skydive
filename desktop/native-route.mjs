import { defaultVisionSlot, selectModel } from './config.mjs'
import { resolveAskPolicy } from '../src/safety-floor.mjs'
import { infer } from './vision.mjs'
import { planValen } from './valen-decision.mjs'
import { planAnthropic } from './anthropic.mjs'
import { planGemini } from './gemini-vision.mjs'
import { planChatVision } from './chat-vision.mjs'
import { planDeepSeek } from './deepseek-vision.mjs'
import { planCodex } from './codex-planner.mjs'
import { voiceLabel } from './voice-intent.mjs'
import { supportsFlow } from './voice-flow.mjs'
import { sanitizeWalkthroughProposal } from './walkthrough.mjs'

const planners = new Map([
  ['primary', infer],
  ['alternate', infer],
  ['deepseek', planDeepSeek],
  ['gemini', planGemini],
  ['anthropic', planAnthropic],
  ['chat', planChatVision],
  ['valen', planValen],
  ['codex', planCodex],
])
export const AX_VISION_SLOTS = new Set(['primary', 'alternate', 'deepseek', 'gemini', 'anthropic', 'chat'])
export const SUPPORTED_AX_PLATFORMS = Object.freeze(new Set(['darwin', 'win32', 'linux']))

export function supportsAxTree({ platform = process.platform, env = process.env } = {}) {
  return SUPPORTED_AX_PLATFORMS.has(platform) && env?.SKYDIVE_AX_TREE !== '0'
}

// Every source of a proposal (early, spoken step, typed or follow-up) uses
// this same provider binding. An OCR profile can never acquire an image.
export function nativePlanner(slot, provider, screenshotSize, send) {
  const run = planners.get(slot)
  if (!run || !provider || provider.textOnly) throw Error('所选模型不支持原生视觉')
  const usesCoordinates =
    slot === 'primary' || slot === 'alternate' || slot === 'chat' || slot === 'deepseek' || slot === 'gemini' || slot === 'codex'
  return (task, frame, signal) => {
    const size = usesCoordinates && task.config.desktop && !task.landmarks && !task.verifyingGoal && screenshotSize?.(frame)
    const nextTask = size ? { ...task, screenshotSize: size } : task
    return send && slot !== 'codex' ? run(provider, nextTask, frame, signal, send) : run(provider, nextTask, frame, signal)
  }
}

export async function verifyScreenGoal(plan, { goal, config, activity }, { frame, state }, signal) {
  const limit = AbortSignal.any([signal, AbortSignal.timeout(4500)])
  try {
    // Read the screenshot independently of the action history and primary
    // planner response, with no action stream or dispatch path.
    const actions = await plan({
      config, goal, activity, verifyingGoal: true, latestScreenText: state.ocrRows,
    }, frame, limit)
    limit.throwIfAborted()
    return actions.length === 1 && actions[0].name === 'done' && actions[0].text === 'complete'
  } catch {
    signal.throwIfAborted()
    return false
  }
}

export async function inspectWalkthroughScreen(
  plan,
  { goal, config, activity, walkthrough, controls },
  { frame, state },
  signal,
  { timeoutMs = 14000 } = {},
) {
  const limit = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
  const readTask = {
    goal,
    activity,
    controls,
    history: [],
    memory: [],
    rounds: 1,
    voice: false,
    walkthrough,
    latestScreenText: state?.ocrRows,
    config: { ...config, guide: true, speed: 'fast', incremental: false },
  }
  const raw = await plan(readTask, frame, limit)
  limit.throwIfAborted()
  return sanitizeWalkthroughProposal(raw, {
    language: walkthrough?.language,
    currentStep: walkthrough?.currentStep ?? null,
  })
}

export function executionSettings(options, config, textVerifier = false, fastDecider = false, runtime) {
  if (options.mode === 'qwen-live') {
    if (!config.qwenLive || !options.desktop) throw Error('千问实时模式需要配置密钥并选择桌面')
    options = { ...options, askPolicy: 'always', quick: false, brain: 'single', localOcr: false }
  } else if (!['vision', 'local'].includes(options.mode)) throw Error('未知的后端')
  const vision = options.mode === 'vision'
  const modelSlot = vision ? (options.modelSlot ?? defaultVisionSlot(config)) : 'primary'
  if (!planners.has(modelSlot)) throw Error('所选模型未配置，请检查设置')
  const provider = vision && selectModel(config, modelSlot)
  if (vision && ['primary', 'alternate'].includes(modelSlot) && !provider.token)
    throw Error('所选模型未配置，请检查设置')
  const native = vision && !provider.textOnly
  if (options.brain != null && !['single', 'dual'].includes(options.brain)) throw Error('未知的执行模式')
  const dryRun = Boolean(options.dryRun)
  const dual = native && !dryRun && options.brain === 'dual'
  const fastDecision = dual && fastDecider && modelSlot !== 'valen' && !options.guide && !dryRun
  const desktop = options.desktop === true
  const region = desktop ? (options.region ?? null) : null
  const displayId = desktop ? (options.displayId ?? region?.displayId ?? null) : null
  if (desktop && displayId != null && region?.displayId != null && String(displayId) !== String(region.displayId)) {
    throw Error('所选工作区不属于当前显示器，请重新框选')
  }
  const axPlatform = supportsAxTree(runtime)
  const localAx = axPlatform && desktop && options.localAx === true
  const axEligible = axPlatform && desktop && native && !dual && !dryRun && AX_VISION_SLOTS.has(modelSlot)
  const axTree = axEligible && options.axTree === true
  const canSmart = desktop && vision && !options.guide && !dryRun
  const canTurbo = canSmart && (!dual || fastDecision)
  const explicitPolicy = options.askPolicy != null
  const legacyApproval = !explicitPolicy && (options.taskReview === true || options.fastClicks === true)
  const resolvedPolicy = resolveAskPolicy(options, { canSmart, canTurbo, defaultPolicy: 'smart' })
  const askPolicy = legacyApproval ? null : resolvedPolicy
  const settings = {
    mode: options.mode,
    modelSlot,
    brain: dual ? 'dual' : 'single',
    fastDecision,
    desktop,
    displayId,
    region,
    moveTakeover: desktop && !dryRun && options.moveTakeover === true,
    backgroundBrowser: options.backgroundBrowser === true,
    guide: !!options.guide,
    dryRun,
    quick: options.quick !== false,
    speed: ['slow', 'normal', 'fast'].includes(options.speed) ? options.speed : native ? 'fast' : 'normal',
    instructions: String(options.instructions ?? '')
      .trim()
      .slice(0, 1200),
    localOcr: desktop && (vision ? provider.textOnly : options.localOcr === true),
    localAx,
    pointAndSpeak: localAx && !options.guide && (options.pointAndSpeak === undefined || options.pointAndSpeak === true),
    axTree,
    askPolicy,
    verifyGoal: !!(options.verifyGoal && textVerifier && provider.textOnly && !options.guide && !dryRun),
    reviseGoal: !!(vision && !options.guide && !dryRun),
    fastClicks: !dryRun && legacyApproval && desktop && (!dual || fastDecision) && options.fastClicks === true,
    taskReview: !dryRun && legacyApproval && desktop && vision && !options.guide && options.taskReview === true,
    autoOrdinary: canSmart && !dual && askPolicy === 'smart',
    turbo: canTurbo && askPolicy === 'turbo',
    // Legacy turbo opted into faster editing, not unattended delivery.
    turboAutoSend: canTurbo && options.askPolicy === 'turbo',
    countdown: !dryRun && legacyApproval && !dual && options.countdown !== false,
  }
  settings.incremental = vision && !dryRun && !settings.verifyGoal && (options.incremental ?? native) === true
  settings.continuous = native && !dryRun && options.continuous !== false && supportsFlow(settings)
  settings.prelocate =
    !dryRun &&
    !axTree &&
    modelSlot === 'deepseek' &&
    settings.continuous &&
    desktop &&
    !settings.guide &&
    options.prelocate === true
  if (settings.continuous || (settings.taskReview && dual && !fastDecision)) settings.fastClicks = false
  if (settings.continuous || settings.taskReview || !legacyApproval) settings.countdown = false
  return settings
}

// Independent visual reader, with no access to the proposed coordinates.
// Only its agreement can be consumed. It can never dispatch, replace the
// target, skip human approval, or carry an authorization into a later step.
async function readTarget(plan, task, image, signal) {
  signal.throwIfAborted()
  const unit = voiceLabel(task.goal)
  const goal =
    unit?.gesture === 'click' && !unit.desired
      ? 'Mark ' + unit.label
      : 'Mark only the center of the next click target for this goal. If unclear, answer done. Goal: ' +
        (typeof task.goal === 'string' ? task.goal : JSON.stringify(task.goal))
  const read = {
    goal,
    latestRevision: task.goal?.revisions?.at(-1),
    activity: task.activity,
    history: unit ? [] : task.history.slice(-4),
    memory: [],
    config: { ...task.config, guide: true, speed: 'fast', incremental: false },
    controls: task.controls,
    rounds: 1,
    voice: false,
    reviewing: true,
    landmarks: task.landmarks,
    label: task.label,
  }
  const timeoutMs = !unit && task.config.desktop && !task.flow && !task.live && !task.landmarks ? 14000 : 4500
  const limit = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
  let result
  try {
    result = await plan(read, image, limit)
    limit.throwIfAborted()
  } catch {
    signal.throwIfAborted()
    throw Error('视觉核验未完成，已取消点击')
  }
  return result
}

// For explicit speech steps the target is already known. Both readers can
// start together. Hold the result until there is a proposed click to compare.
// Other requests may result in a non-click, so defer the second call.
export function visualReviewer(plan, task, image, earlySignal, timing) {
  const read = async (signal) => {
    const start = performance.now()
    try {
      return await readTarget(plan, task, image, signal)
    } finally {
      timing?.('visualReviewer', start)
    }
  }
  const pending = earlySignal && read(earlySignal).catch(() => null)
  return async (click, signal) => {
    signal.throwIfAborted()
    const result = await (pending || read(signal))
    signal.throwIfAborted()
    if (!Array.isArray(result)) throw Error('视觉核验未完成，已取消点击')
    const [point, ...tail] = result
    if (
      point?.name !== 'mark' ||
      tail.length > 1 ||
      tail.some((a) => a.name !== 'done') ||
      ![point.x, point.y, click.x, click.y].every((n) => Number.isInteger(n) && n >= 0 && n <= 1000) ||
      Math.abs(point.x - click.x) > (task.landmarks ? 0 : 24) ||
      Math.abs(point.y - click.y) > (task.landmarks ? 0 : 18)
    )
      throw Error('两次定位不一致，已取消点击')
  }
}
