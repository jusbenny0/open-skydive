/**
 * [INPUT]: 依赖计划动作、用户审批与主进程焦点采样。
 * [OUTPUT]: 校验任务授权并将已批准的动作交给宿主。
 * [POS]: 复核桌面焦点交接。区分面板起点和未知焦点。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import {
  action,
  actionRisk,
  axTarget,
  canShareTaskApproval,
  createAxContext,
  delay,
  describe,
  isAxClick,
  isModelOutputError,
  lowRiskClick,
  observedLabel,
  ocrTarget,
  resolveAxBinding,
  toPoint,
  visibleOnly,
} from './actions.mjs'
import {
  assessSafetyFloor,
  canUseTurboSend,
  evaluateApproval,
  hasMultilineText,
  isEditableLabel,
  isEditableRole,
  isSendAction,
  isSensitiveDraftText,
  isSensitiveLabel,
  isSensitiveRole,
  isValidAskPolicy,
  matchesVoiceSendRequest,
  needsDraftReview,
} from './safety-floor.mjs'
import { containsSecretOrSensitive, isSameFocusOwner, suggestWorkflow } from './workflows.mjs'
import { PlanningTurn, StalePlan, untilAbort } from './planning-turn.mjs'
import { changeIntent, explain, localReply, progressOf, questionKind, requestClauses } from './paused-questions.mjs'
import { Activity, TaskBudget } from './activity.mjs'
import { createTaskProgress, planStableBatch } from './task-progress.mjs'
import { browserAddress, quickPlan, withdrawnAddress } from './fast.mjs'
import { formatFollowUpRevision, validateFollowUpDecision } from './follow-up.mjs'
import { normalizeBackgroundSearchRequest, parseBackgroundSearchRequest } from './background-browser.mjs'
import { planLocal, withdrawnCommand as withdrawn } from './local.mjs'

export const COUNTDOWN_MS = 2500
export const REVISION_WAIT_MS = 10_000
export const MAX_CARRIED_HISTORY = 24
export const ROUNDS_PER_CHECKPOINT = 20
export const MAX_ROUNDS = 60
export const STEPS_PER_CHECKPOINT = 60
export const MAX_STEPS = 180

const actionFocus = Symbol('actionFocus')

export function canCountdown(a, config) {
  if (isValidAskPolicy(config.askPolicy)) return false
  if (assessSafetyFloor(a, { observedLabel: a?.[observedLabel], ocrTarget: a?.[ocrTarget] }).blocked) return false
  return (
    config.desktop === true &&
    config.countdown !== false &&
    !config.continuous &&
    config.brain !== 'dual' &&
    a.name === 'click' &&
    !a[ocrTarget] &&
    !isAxClick(a) &&
    !a.messageReview &&
    !a.review
  )
}

export const defaults = Object.freeze({
  desktop: false,
  mode: 'local',
  brain: 'single',
  continuous: false,
  prelocate: false,
  speed: 'normal',
  instructions: '',
  guide: false,
  dryRun: false,
  askPolicy: null,
  fastClicks: false,
  taskReview: false,
  autoOrdinary: false,
  turbo: false,
  countdown: true,
  verifyGoal: false,
  reviseGoal: false,
  fastDecision: false,
  incremental: false,
  quick: true,
  localOcr: false,
  localAx: false,
  pointAndSpeak: true,
  axTree: false,
  displayId: null,
  region: null,
  moveTakeover: false,
  backgroundBrowser: false,
  autoResumeOnYield: false,
  effort: null,
  stateObserver: false,
  observerLocalProvider: '',
  observerLocalModel: '',
  experimentalAlignmentMode: 'baseline_veto',
})

const clicks = new Set(['click', 'doubleClick', 'rightClick'])
const repeatableNavKeys = new Set(['up', 'down', 'left', 'right', 'pageup', 'pagedown', 'tab', 'shift+tab'])
const focusShiftKeys = new Set([
  'tab',
  'shift+tab',
  'escape',
  'enter',
  'shift+enter',
  'space',
  'primary+f',
  'primary+k',
  'primary+l',
  'primary+t',
  'primary+shift+t',
  'primary+n',
  'primary+tab',
  'primary+shift+tab',
])
const isInput = (a) => !visibleOnly.has(a.name) && a.name !== 'move'

function canRecoverValidation(task, config) {
  return Boolean(
    config.desktop &&
      !config.guide &&
      !config.localOcr &&
      !task.flow &&
      !task.live &&
      (task.evidence != null || task.frame != null),
  )
}

function canRepeatNavigation(task, a, config) {
  if (!config.desktop || config.guide || task.flow || task.live) return false
  if (a.name !== 'scroll' && !(a.name === 'key' && repeatableNavKeys.has(a.key))) return false
  if (task.before == null || task.frame == null || task.frame === task.before) return false
  const recent = task.history.slice(-6)
  return recent.length < 6 || !recent.every((old) => describe(old) === describe(a))
}

function oscillatingScroll(history, a) {
  if (a.name !== 'scroll' || !a.dy) return false
  const recent = history.slice(-4)
  if (recent.length < 4 || !recent.every((old) => old.name === 'scroll' && old.dy)) return false
  const dirs = [...recent.map((old) => Math.sign(old.dy)), Math.sign(a.dy)]
  let reversals = 0
  for (let i = 1; i < dirs.length; i++) {
    if (dirs[i] !== dirs[i - 1]) reversals++
  }
  return reversals >= 2
}

// Coordinates are in thousandths of the viewport. Ignore small aiming errors.
function sameSpot(a, b) {
  return Math.abs(a.x - b.x) <= 8 && Math.abs(a.y - b.y) <= 8
}

function recentClicks(history) {
  return history.filter((b) => clicks.has(b.name)).slice(-4)
}

// A repeated click needs uninterrupted typing. For safety checks, also inspect
// fragments separated by cursor movement or scrolling.
function justTypedDraft(history, includeEdits = false) {
  let draft = ''
  for (let i = history.length - 1; i >= 0; i--) {
    const action = history[i]
    if (!isInput(action)) continue
    if (action.name === 'type') draft = action.text + draft
    else if (action.name === 'key' && action.key === 'shift+enter') draft = '\n' + draft
    else if (includeEdits && action.name === 'key' && action.key === 'primary+a') {
      // Selecting all before subsequent typing replaces earlier text in the field.
      if (draft) break
    } else if (includeEdits && (action.name === 'scroll' || (action.name === 'key' && action.key !== 'enter'))) continue
    else break
  }
  return draft
}

function canRepeatClick(task, a, config) {
  if (
    !config.desktop ||
    config.guide ||
    task.flow ||
    task.live ||
    a.name !== 'click' ||
    !(a.review || a.messageReview) ||
    a[ocrTarget] ||
    isAxClick(a)
  )
    return false
  if (task.before == null || task.frame == null || task.frame === task.before) return false
  const recent = recentClicks(task.history)
  const same = recent.filter((b) => sameSpot(a, b))
  const previous = same.at(-1)
  if (previous?.name !== 'click' || previous[ocrTarget] || isAxClick(previous)) return false

  // A send cannot double as a pagination retry, even with an explicit review reason.
  if (a.messageReview || previous.messageReview) {
    if (!a.messageReview || !previous.messageReview) return false
    return justTypedDraft(task.history, true) === a.messageReview.text
  }

  // Reviewed pagination must be consecutive and is capped at three clicks.
  return previous === recent.at(-1) && same.length < 3
}

function repeatedClickFeedback(task, a, config) {
  if (a.messageReview || recentClicks(task.history).findLast((b) => sameSpot(a, b))?.messageReview)
    return 'This Send click repeats a recent action. Check whether the message was already sent. Do not resend it. For another requested reply, type the new draft and verify the recipient and complete text first.'
  const hint = 'This click repeats a recent click at the same spot. If the text field is focused, use primary+a (if replacing) and type directly without clicking again.'
  if (!a.review && canRepeatClick(task, { ...a, review: 'repeat' }, config))
    return hint + ' To repeat a pagination or stepper click on this updated screen, include a short "review" reason explaining why.'
  return hint + ' Otherwise choose a different control or use keyboard navigation.'
}

export function goalCorrection(text) {
  const marked =
    /^(?:改口\s*[:：,，。…]*\s*|(?:revise|modificar)\s*[:：]\s*|revise the current task\b\s*[:：,]?\s*)([\s\S]*)$/i.exec(text)
  if (marked) return marked[1].trim()
  const cueEn =
    /^(?:(?:wait|hold on)\s*[,，.…!！]*\s*)?(?:no\s*[,，.…]+\s*actually|actually|instead|change\s+(?:that|it)\s+to|switch\s+(?:(?:that|it)\s+)?to|make\s+(?:that|it))\b[\s,，:：.…—-]*([\s\S]*)$/i.exec(
      text,
    )
  if (cueEn) return cueEn[1].trim()
  if (
    /^(?:no\s*[,，.…]*\s*)?(?:use|choose|select|pick|click|leave|keep)\b[\s\S]*\binstead\b[\s\S]*$/i.test(text) ||
    /^no\s*[,，.…]+\s*(?:use|choose|select|pick|click|change|switch|leave|keep)\b[\s\S]*$/i.test(text)
  )
    return text
  const cueZh =
    /^(?:(?:等等|等一下|慢着)\s*[,，.…!！]*\s*)?(?:不对|不是|其实|换一下|改一下)(?:[,，:：.…—\s]+([\s\S]*)|$)/.exec(
      text,
    )
  if (cueZh) return (cueZh[1] ?? '').trim()
  if (
    /^(?:只改|只把|改[到成为])/.test(text) &&
    /[,，。；;]\s*[^,，。；;“”「」"\n]*(?:照旧|不变|别动|不要动)(?=[,，。；;.!！\s]|$)/.test(
      text.replace(/"[^"]*"|“[^”]*”|「[^」]*」/g, '""'),
    )
  )
    return text
}

function canReviseTask(task) {
  return task && !task.local && !task.external && !task.workflow && !task.backgroundBrowser && !task.live
}

// A field check proves what landed, not whether the old ending is still wanted.
// Accept an explicit keep request only when no other clause can change that text.
function keepsInterruptedText(revision) {
  const [first, ...rest] = requestClauses(revision)
  return /^(?:请?(?:保留|补全|补完)原文|(?:keep|finish) the original text|(?:conserva|mantén|completa) el texto original)$/i.test(first) &&
    rest.every((part) => /^(?:(?:补充|添加)备注|(?:不要|别)发送|add a note|do not send|don't send|añade una nota|no enviar)$/i.test(part))
}

export const newTask = /^(?:new task|新任务)\s*[:：]\s*(.+)$/i

function followUpKind(text) {
  // "Actually, what have you done?" is still a question. A bare
  // correction marker must reach the existing wait-for-revision path.
  const payload = goalCorrection(text) ?? newTask.exec(text)?.[1] ?? text
  if (!payload) return
  const question = questionKind(payload)
  if (question && question !== 'clarify') return question
  if (payload !== text && /^no$/i.test(payload)) return 'clarify'
  const intent = changeIntent(payload)
  if (!intent) return 'pause'
  // Leading “do” normally starts a question. A separate imperative
  // after “do not send” still supplies an edit with the full constraint.
  if (/^do not send\b/i.test(payload) && !/[?？]/.test(payload) && /^(?:save|keep|leave)\b/i.test(intent))
    return questionKind(intent)
  return question
}

function modelGoal(goal, revisions) {
  return revisions ? { originalRequest: goal, revisions } : goal
}

function pairedBatchType(pending) {
  if (!Array.isArray(pending) || pending.length < 2) return null
  if (pending[1]?.name === 'type') return pending[1]
  if (pending[1]?.name === 'key' && pending[1].key === 'primary+a' && pending[2]?.name === 'type') {
    return pending[2]
  }
  return null
}

// Ignore intermediate moves/waits, including A-B-A and other short toggle loops.
// Distinct verified OCR labels can legitimately occupy the same location.
function repeatedInput(history, a, currentFocus = null, pending = null, frameChanged = false) {
  if (a.name === 'type') {
    const last = history.findLast((b) => isInput(b) && b.key !== 'primary+a')
    return last?.name === 'type' && last.text === a.text
  }
  if (!clicks.has(a.name)) return false
  const recent = recentClicks(history)
  const match = recent.findLast((b) => {
    if (currentFocus != null && b[actionFocus] != null && b[actionFocus] !== currentFocus)
      return false
    if (a[ocrTarget] && b[ocrTarget] && a[ocrTarget].toLowerCase() !== b[ocrTarget].toLowerCase())
      return false
    return sameSpot(a, b)
  })
  if (!match) return false
  // Re-focusing a composer/input field to type a fresh entry after an intervening
  // Send/Enter/different-spot action (e.g. sending message #2 in the same chat)
  // is a distinct workflow step, not a stuck repeat-click loop.
  const nextType = a.name === 'click' && !a.messageReview && frameChanged ? pairedBatchType(pending) : null
  if (nextType) {
    const matchIndex = history.lastIndexOf(match)
    if (matchIndex >= 0) {
      const between = history.slice(matchIndex + 1)
      const submittedOrSwitched = between.some(
        (b) =>
          Boolean(b.messageReview) ||
          (b.name === 'key' && b.key === 'enter') ||
          (clicks.has(b.name) && !sameSpot(a, b)),
      )
      if (submittedOrSwitched) {
        const lastTyped = history.findLast((b) => b.name === 'type')
        const sentSinceLastType =
          lastTyped != null &&
          history.slice(history.lastIndexOf(lastTyped) + 1).some(
            (b) => Boolean(b.messageReview) || (b.name === 'key' && b.key === 'enter'),
          )
        if (!lastTyped || lastTyped.text !== nextType.text || sentSinceLastType) {
          return false
        }
      }
    }
  }
  return true
}

// An answer, a limitation or a guide annotation can be useful with zero
// inputs. Only reject affirmative claims about explicit manipulation requests.
function claimedAction(goal, answer) {
  if (/[?？]/.test(goal)) return false
  const request = goal.replace(/^(?:please |请帮我|请|帮我|麻烦你)\s*/i, '')
  const imperative =
    /^(click|press|type|drag|select|open|save|enter|change|choose|toggle|turn on|turn off)\b/i.test(
      request,
    ) ||
    /^(点击|点一下|双击|选择|选中|选(?=[一二两三四五六七八九十0-9])|输入|按下|打开|关闭|拖动|改成|换成|保存)/.test(
      request,
    )
  if (!imperative) return false
  const result = answer.trim().replace(/^(?:i(?:'ve| have)? |我)/i, '')
  return (
    /^(done|completed|success(?:ful(?:ly)?)?|clicked|pressed|typed|entered|dragged|selected|opened|saved|changed|turned|toggled)\b/i.test(
      result,
    ) ||
    /^(已(?:经)?(?:完成|点击|按下|输入|选|打开|关闭|保存|修改|更改|切换|拖动)|完成了|选好了)/.test(result)
  )
}

// The display label for every stroke is the same. Compare its actual path,
// including interior points, without putting raw coordinates in the UI.
const repeatKey = (a) => a.name === 'draw' ? JSON.stringify(a.points) : describe(a)

function checkModelStep(task, a, config) {
  if (a.name === 'done') {
    const acted = task.history.some(isInput)
    if (acted && !task.recoveredVerified &&
        (task.before == null || task.frame == null || task.before === task.frame))
      throw Error('未观察到界面变化，无法确认操作结果，请检查屏幕')
    if (
      config.desktop &&
      !config.guide &&
      !acted &&
      (claimedAction(task.goal, a.text) || task.revisions?.some((goal) => claimedAction(goal, a.text)))
    )
      throw Error('尚未执行操作，无法确认结果，请检查屏幕')
    return
  }
  const last = task.history.slice(-2)
  const scrollLoop = oscillatingScroll(task.history, a)
  const repeatedNonClick =
    scrollLoop ||
    (!clicks.has(a.name) &&
      last.length === 2 &&
      last.every((old) => repeatKey(old) === repeatKey(a)) &&
      !canRepeatNavigation(task, a, config))
  const frameChanged = task.before != null && task.frame != null && task.frame !== task.before
  const repeatedClickOrType =
    repeatedInput(task.history, a, task.focus, task.pending, frameChanged) && !canRepeatClick(task, a, config)
  if (repeatedNonClick || repeatedClickOrType) {
    const fallbackError = Error('检测到连续重复的动作，请接管或换个说法')
    if (canRecoverValidation(task, config) && !a[ocrTarget] && !isAxClick(a)) {
      const reason = clicks.has(a.name)
        ? repeatedClickFeedback(task, a, config)
        : a.name === 'type'
          ? 'This text was already typed in the previous step. Check the current screen and move to the next unsatisfied step, or return done if finished.'
          : scrollLoop
            ? 'You have been scrolling back and forth without acting. Check earlierActionsSummary and completedActions notes for completed items, then act directly on the next visible unprocessed item or return done.'
            : 'This action repeats previous steps. Re-read the current screen and choose a different action or control.'
      throw new StalePlan('validation', {
        data: { rejectedAction: describe(a), reason },
        fallbackError,
      })
    }
    throw fallbackError
  }
}

// Undefined means no desktop guard. A null token is a real observation
// (e.g. the panel is active and no other application has been selected).
function focusChanged(host, expected) {
  return expected !== undefined && host.focusToken?.() !== expected
}

function focusName(host, focus) {
  try {
    const name = host.focusName?.(focus)
    if (typeof name !== 'string') return
    const label = name.trim()
    if (label && label !== String(focus).trim()) return label
  } catch {
    // An unavailable app name must not interrupt an approved action.
  }
}

// A single screenshot can ground one interaction. Keep the field-edit shortcut
// and any explicit settling time, but replan other inputs on the new screen.
function oneInteraction(batch) {
  if (!batch.some(isInput)) return batch
  const first = batch.findIndex((a) => isInput(a) || a.name === 'wait')
  let end = first
  if (batch[end].messageReview) return batch.slice(0, end + 1)
  if (batch[end].name === 'click') end++
  if (batch[end]?.key === 'primary+a' && batch[end + 1]?.name === 'type') end++
  if (batch[end]?.name === 'type') end++
  if (end === first) end++
  while (batch[end]?.name === 'wait') end++
  return batch.slice(0, end)
}

// Share the same validation for ordinary JSON and a completed stream suffix.
function modelBatch(batch, adaptive, before, frame, allowUnchanged = false) {
  if (batch.slice(0, -1).some((a) => a.name === 'done')) throw Error('结束动作必须排在最后')
  // Moving the mask invalidates the rest of the frame, even for guide-only
  // annotations and planners that do not use adaptive input batching.
  const panel = batch.findIndex((a) => a.name === 'movePanel')
  if (panel >= 0) batch = batch.slice(0, panel + 1)
  // An input must be observed before a completion claim can be trusted.
  if (batch.at(-1)?.name === 'done' && batch.some(isInput)) batch.pop()
  const firstAx = batch.findIndex(isAxClick)
  let next
  if (firstAx >= 0) {
    const earlierBoundary = batch.slice(0, firstAx).findIndex((a) => isInput(a) || a.name === 'wait')
    if (earlierBoundary >= 0) {
      // An earlier input or wait invalidates later AX targets from the old frame.
      const beforeAx = batch.slice(0, firstAx)
      next = adaptive ? oneInteraction(beforeAx) : beforeAx
    } else {
      // An AX click ends this frame's batch regardless of adaptive mode.
      next = batch.slice(0, firstAx + 1)
    }
  } else {
    next = adaptive ? oneInteraction(batch) : batch
  }
  if (adaptive && before != null && (frame == null || (frame === before && !allowUnchanged)) && next.some(isInput))
    throw Error('未观察到界面变化，无法确认操作结果，请检查屏幕')
  return next
}

function batchSignature(task, config) {
  const signature = JSON.stringify(task.pending.map((a) => [repeatKey(a), a[ocrTarget]]))
  const allowSingle =
    task.pending.length === 1 &&
    (canRepeatClick(task, task.pending[0], config) || canRepeatNavigation(task, task.pending[0], config))
  if (
    !allowSingle &&
    task.previousBatch === signature &&
    (task.repeatedBatch || task.pending.some((a) => a.name === 'type'))
  ) {
    const fallbackError = Error('检测到连续重复的动作，请接管或换个说法')
    if (canRecoverValidation(task, config) && !task.pending.some((a) => a[ocrTarget] || isAxClick(a))) {
      throw new StalePlan('validation', {
        data: {
          rejectedAction: task.pending.map(describe).join(' → '),
          reason:
            'This batch repeats the previous step. Inspect the current screen and propose a different next action, or return done if the task is already satisfied.',
        },
        fallbackError,
      })
    }
    throw fallbackError
  }
  return signature
}

function scrubAxText(text, task) {
  if (typeof text !== 'string' || !text || !task?.axLabels?.size) return text
  const goalText = typeof task.goal === 'string' ? task.goal : JSON.stringify(task.goal ?? '')
  let out = text
  for (const label of [...task.axLabels].sort((a, b) => b.length - a.length)) {
    if (label.length >= 2 && !goalText.includes(label) && out.includes(label)) {
      out = out.replaceAll(label, '[control]')
    }
  }
  return out
}

function scrubAxAction(a, task) {
  if (!task?.axLabels?.size) return a
  if (a.review) {
    const scrubbed = scrubAxText(a.review, task).trim()
    a.review = scrubbed || '需要确认此操作'
  }
  if (a.expectedEffect) a.expectedEffect = scrubAxText(a.expectedEffect, task)
  if (a.label) a.label = scrubAxText(a.label, task)
  return a
}

// Keep the exact text for approval, dispatch and duplicate-input checks.
function sharedHistory(task) {
  if (!task.axLabels?.size) return task.history
  return task.history.map((a) => a.name === 'type' ? { ...a, text: scrubAxText(a.text, task) } : a)
}

function settleLiveTask(task, outcome) {
  if (!task?.live || task.live._settled) return
  task.live._settled = true
  task.live.settle?.(outcome)
}

const staleMessages = {
  capture_timeout: '屏幕画面读取超时，请重试',
  capture: '无法读取屏幕画面，请重试',
  display: '显示器状态持续变化，请稍后重试',
  target: '目标位置持续变化，请等界面稳定后重试',
  body: '界面持续变化，请等画面稳定后重试',
}

function liveErrorOutcome(task, error, dryRun = false) {
  const msg = error?.message || '操作中断'
  const executedActions = task.history.slice()
  // A driver can fail partway through a multi-chunk input, before history is updated.
  const acted = !dryRun && (task.inputInFlight || task.history.some(isInput))
  // Once at least one real input was already dispatched to the OS, any
  // subsequent verification failure, focus switch or error MUST report
  // status="unknown" with executed=true so the model never retries blindly.
  if (acted) {
    const reason = /未观察到界面变化|未能确认目标变化/.test(msg)
      ? 'no_visible_change'
      : /无法确认目标窗口|目标窗口已切换/.test(msg)
        ? 'post_action_focus_lost'
        : 'post_action_unverified'
    return {
      status: 'unknown',
      reason,
      error: msg,
      executed: true,
      verified: false,
      uncertain: true,
      executedActions,
    }
  }
  if (/未观察到界面变化/.test(msg)) {
    return {
      status: 'unknown',
      reason: 'no_visible_change',
      error: msg,
      executed: false,
      verified: false,
      uncertain: true,
      executedActions,
    }
  }
  if (/无法确认目标窗口/.test(msg)) {
    return { status: 'failed', reason: 'focus_lost', error: msg, executed: false, executedActions }
  }
  if (/视觉核验|两次定位不一致/.test(msg)) {
    return { status: 'failed', reason: 'verification_failed', error: msg, executed: false, executedActions }
  }
  if (/仅标注模式|纯本地模式/.test(msg)) {
    return { status: 'rejected', reason: 'guide_only', error: msg, executed: false, executedActions }
  }
  if (error?.cause instanceof StalePlan || /目标已变化|界面持续变化/.test(msg)) {
    return { status: 'failed', reason: 'target_changed', error: msg, executed: false, executedActions }
  }
  return { status: 'failed', reason: 'error', error: msg, executed: false, executedActions }
}

// One local digest per observation. Neither the digest nor a previous frame
// is serialized into the provider request, activity report or chat history.
async function modelPlan(host, task, config, memory, signal, { focus, inputHeld, clearApproval }) {
  const { goal, revisions, history, rounds, activity, voice, before } = task
  let frame
  task.reviewer = null
  let adaptive = false
  let unchangedTurn = false
  if (focus === undefined && config.desktop && !config.guide) focus = host.focusToken?.()
  task.planningFocus = focus
  if (revisions && !task.revisionTargetVerified) {
    if (focus === null || focus !== task.revisionTarget)
      throw Error('请在原窗口修改进行中的任务，或输入完整要求')
    task.revisionTargetVerified = true
  } else if (rounds === 1 && config.reviseGoal) {
    task.revisionTarget = focus
  }
  const turn = task.turn
  task.evidence = undefined
  function discardObservation() {
    task.axContext?.invalidate()
    task.axContext = null
  }
  discardObservation()
  const planTask = {
    watchFrame(frame, compact) {
      signal.throwIfAborted()
      if (config.desktop && host.watchPlanning) {
        turn.watch((options) =>
          host.watchPlanning({
            ...options, frame, compact, initialFocus: focus, baseline: task.evidence,
            strict: () => Boolean(turn.strictWatch),
          }),
        )
      }
    },
    isStreamPrefix: (actions) => turn.isPrefix(actions),
    streamActions(run, requestSignal, guarded) {
      const owner = config.desktop && host.previewAnnotation ? host.focusToken?.() : null
      const preview = owner == null ? null : {
        draw(a) {
          if (!inputHeld() && !task.flow?.hold && !focusChanged(host, owner))
            host.previewAnnotation(a)
        },
        clear: () => host.clearPreview?.(),
      }
      return turn.stream(run, requestSignal, guarded, preview)
    },
    goal: modelGoal(goal, revisions),
    history: sharedHistory(task),
    rounds,
    activity,
    voice,
    flow: task.flow,
    ...(task.live && { live: task.live }),
    ...(task.unresolvedInput && { unresolvedInput: task.unresolvedInput }),
    inputAt: task.inputAt,
    priorEvidence: task.priorEvidence,
    ...(task.validationFeedback && { validationFeedback: task.validationFeedback }),
    recordEvidence(value) {
      signal.throwIfAborted()
      if (task.evidence != null && task.evidence !== value) discardObservation()
      task.evidence = value
    },
    recordObservation(observation) {
      signal.throwIfAborted()
      discardObservation()
      const ctx = createAxContext(observation)
      task.axContext = ctx
      if (!task.axLabels) task.axLabels = new Set()
      for (const label of ctx.exposedLabels()) task.axLabels.add(label)
      if (turn) turn.axContext = ctx
      return ctx
    },
    get axContext() {
      return task.axContext
    },
    useGoal(text) {
      signal.throwIfAborted()
      if (task.flow && text) task.goal = text
    },
    setReviewer(check) {
      signal.throwIfAborted()
      task.reviewer = check
    },
    config,
    applicationPreferences: task.applicationPreferences?.forRequest,
    memory: memory.slice(),
    unchanged: (hash) => before != null && hash === before,
    onGoalVerified: () => {
      signal.throwIfAborted()
      task.verifiedTurn = turn
    },
    canVerifyGoal: () => before != null && frame != null && frame !== before,
    assertNextStep: (next) =>
      checkModelStep({ goal, revisions, history, before, frame, voice, flow: task.flow, focus: task.focus }, next, config),
    observe: ({ hash }) => {
      signal.throwIfAborted()
      if (frame != null && frame !== hash) discardObservation()
      frame = hash
    },
    // Inspect immediately, retry locally only when a mutation has not yet
    // appeared. Only the final sample goes through OCR or model inference.
    async observeAfterInput(capture, digest, sufficient) {
      adaptive = true
      const pauses = before != null && isInput(history.at(-1)) ? [0, 50, 150] : [0]
      let sample
      for (const pause of pauses) {
        if (pause) await delay(pause, signal)
        signal.throwIfAborted()
        // A click can open a new window. If the switch happened during
        // capture, discard the ambiguous sample and try the new target.
        if (focus !== undefined && pause) {
          const current = host.focusToken?.()
          if (current !== focus) clearApproval()
          focus = current
        }
        discardObservation()
        sample = await capture()
        signal.throwIfAborted()
        if (focusChanged(host, focus)) {
          clearApproval()
          if (pause !== pauses.at(-1)) continue
          throw Error('无法确认目标窗口，已取消输入')
        }
        frame = digest(sample)
        if (frame !== before && (!sufficient || sufficient(sample))) break
      }
      if (
        before != null &&
        frame != null &&
        frame === before &&
        (task.unchangedConsecutive ?? 0) === 0 &&
        canRecoverValidation({ ...task, frame }, config)
      ) {
        unchangedTurn = true
        if (!planTask.validationFeedback) {
          const prev = history.at(-1)
          planTask.validationFeedback = {
            ...(prev ? { rejectedAction: describe(prev) } : {}),
            reason:
              prev?.name === 'click'
                ? 'The previous click (' +
                  describe(prev) +
                  ') produced no visible change on the screen. If you clicked a text input to focus it, emit primary+a (if replacing) and type directly without clicking it again; otherwise adjust your coordinates or try another control (put any coordinate-adjustment explanation in "note", never in "review").'
                : 'The previous action (' +
                  (prev ? describe(prev) : 'input') +
                  ') produced no visible change on the screen. Try a different control, adjusted coordinates, or another key, or explain why you are blocked.',
          }
        }
      }
      if (task.inputAt != null) host.timing?.('screenFeedback', task.inputAt)
      return sample
    },
  }
  let plan
  try {
    plan = await untilAbort(host.plan(planTask, signal), signal)
  } catch (error) {
    signal.throwIfAborted()
    if (isModelOutputError(error) && !turn.streaming && canRecoverValidation({ ...task, frame }, config)) {
      throw new StalePlan('validation', {
        data: {
          reason:
            error.message +
            ' Return ONLY valid minified JSON {"actions":[...]} with integer coordinates 0..1000 and allowed actions/keys.',
        },
        fallbackError: error,
      })
    }
    throw error
  }
  signal.throwIfAborted()
  turn.select(plan)
  const rawValidated = plan.map(action)
  let next
  if (
    adaptive &&
    !config.guide &&
    !task.local &&
    !task.live &&
    !task.flow &&
    !task.workflow &&
    turn?.watcher?.isStable?.() &&
    rawValidated.length > 1
  ) {
    const stable = planStableBatch(rawValidated, {
      pageStable: true,
      approved: (step) =>
        evaluateApproval(step, config, {
          focus,
          local: task.local,
          external: task.external,
          voice: Boolean(task.voice),
          live: Boolean(task.live),
          flow: Boolean(task.flow || task.workflow),
          workflow: Boolean(task.workflow),
          sameApprovedFocus: task.approvedFocus === focus && focus != null,
        }).autoAllowed,
      guide: config.guide,
      live: Boolean(task.live),
      flow: Boolean(task.flow),
      local: Boolean(task.local),
      workflow: Boolean(task.workflow),
      stalled: Boolean(task.progress?.stallEpisode?.suggested),
      uncertain: Boolean(task.progress?.uncertain),
    })
    if (stable?.merged && stable.actions?.length > 1) {
      next = modelBatch(stable.actions, false, before, frame, unchangedTurn)
      if (before != null && (frame == null || (frame === before && !unchangedTurn)) && next.some(isInput))
        throw Error('未观察到界面变化，无法确认操作结果，请检查屏幕')
    }
  }
  next ??= modelBatch(rawValidated, adaptive && !config.guide, before, frame, unchangedTurn)
  task.adaptive = adaptive
  task.unchangedTurn = unchangedTurn
  task.focus = focus
  task.frame = frame
  task.inputAt = null
  return next
}

function findCanvasTargetAt(a, anchors) {
  if (!anchors || a.x == null || a.y == null) return ''
  let best = ''
  let bestDist = 45
  for (const [key, pos] of Object.entries(anchors)) {
    if (!pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.y)) continue
    const d = Math.hypot(a.x - pos.x, a.y - pos.y)
    if (d <= bestDist) {
      bestDist = d
      best = key
    }
  }
  return best
}

function buildRecordedStep(a, approvalContext, cfg, host) {
  const target =
    approvalContext.axBinding?.name ||
    approvalContext.axCandidate?.name ||
    approvalContext.observedLabel ||
    approvalContext.ocrTarget ||
    approvalContext.axFocusedControl?.name ||
    approvalContext.verifiedTarget?.label ||
    ''
  const role =
    approvalContext.axBinding?.role ||
    approvalContext.axCandidate?.role ||
    approvalContext.axFocusedControl?.role ||
    approvalContext.verifiedTarget?.role ||
    ''
  const subrole =
    approvalContext.axBinding?.subrole ||
    approvalContext.axFocusedControl?.subrole ||
    approvalContext.verifiedTarget?.subrole ||
    ''
  const context =
    approvalContext.axBinding?.context ||
    approvalContext.axCandidate?.context ||
    approvalContext.axFocusedControl?.context ||
    ''
  const sensitive = Boolean(
    approvalContext.sensitiveFocused ||
      approvalContext.protectedHit ||
      isSensitiveRole(role, subrole) ||
      isSensitiveLabel(target) ||
      isSensitiveLabel(context) ||
      (a.name === 'type' && containsSecretOrSensitive(a.text)) ||
      (a.messageReview &&
        (containsSecretOrSensitive(a.messageReview.text) ||
          containsSecretOrSensitive(a.messageReview.recipient) ||
          isSensitiveLabel(a.messageReview.recipient))),
  )
  // Never retain secret/password text or protected coordinates even in memory.
  if (sensitive) return { name: a.name, sensitiveFocused: true }
  const canvasTarget = !cfg.desktop ? findCanvasTargetAt(a, host.anchors?.()) : ''
  return {
    name: a.name,
    ...(target ? { target } : canvasTarget ? { target: canvasTarget } : {}),
    ...(role ? { role } : {}),
    ...(context ? { context } : {}),
    ...(canvasTarget ? { canvasTarget } : {}),
    ...(a.expectedEffect ? { expectedEffect: a.expectedEffect } : {}),
    ...(a.x != null && a.y != null ? { relativePos: { x: a.x, y: a.y } } : {}),
    ...(a.x2 != null && a.y2 != null ? { relativeEnd: { x: a.x2, y: a.y2 } } : {}),
    ...(a.text !== undefined ? { text: a.text } : {}),
    ...(a.key !== undefined ? { key: a.key } : {}),
    ...(a.dy !== undefined ? { dy: a.dy } : {}),
    ...(a.dx !== undefined ? { dx: a.dx } : {}),
    ...(a.ms !== undefined ? { ms: a.ms } : {}),
    ...(a.color !== undefined ? { color: a.color } : {}),
    ...(a.shape !== undefined ? { shape: a.shape } : {}),
    ...(a.width !== undefined ? { width: a.width } : {}),
    ...(a.height !== undefined ? { height: a.height } : {}),
    ...(a.label !== undefined ? { label: a.label } : {}),
    ...(a.messageReview ? { messageReview: { ...a.messageReview } } : {}),
  }
}

// One owner of the actuator at a time. Every await that can outlive its request
// is followed by an abort check, even for providers that ignore cancellation.
export class Session {
  constructor(
    host,
    publish,
    {
      countdownMs = COUNTDOWN_MS,
      revisionWaitMs = REVISION_WAIT_MS,
      answerTimeoutMs = 5000,
      classifyFollowUpTimeoutMs = 3000,
      roundsPerCheckpoint = ROUNDS_PER_CHECKPOINT,
      maxRounds = MAX_ROUNDS,
      stepsPerCheckpoint = STEPS_PER_CHECKPOINT,
      maxSteps = MAX_STEPS,
    } = {},
  ) {
    this.host = host
    this.publish = publish
    this.countdownMs = countdownMs
    this.revisionWaitMs = revisionWaitMs
    this.answerTimeoutMs = answerTimeoutMs
    this.classifyFollowUpTimeoutMs = classifyFollowUpTimeoutMs
    this.roundsPerCheckpoint = roundsPerCheckpoint
    this.maxRounds = maxRounds
    this.stepsPerCheckpoint = stepsPerCheckpoint
    this.maxSteps = maxSteps
    this.config = { ...defaults }
    this.state = { phase: 'idle', text: '', step: 0 }
    this.memory = []
    this.lastCompletedTask = null
    this.workflowPatterns = new Map()
    this.seq = 0
    this.escAt = -Infinity
  }

  observeFocus(focus, noForeground = false) {
    if (this.lastFocus !== undefined && focus !== this.lastFocus) {
      this.host.invalidateControlNumbers?.('focus_changed')
    }
    this.lastFocus = focus
    if (!this.task) return
    const prev = this.task.lastObservedFocus !== undefined ? this.task.lastObservedFocus : this.task.focus
    if (prev !== undefined && focus !== prev) {
      this.task.focusEpoch = (this.task.focusEpoch ?? 0) + 1
      if (this.task.voiceSendEligible && justTypedDraft(this.task.history)) this.task.voiceSendEligible = false
      this.task.verifiedTarget = null
    }
    // 同一段空值中只要有一次窗口归属不明，后续空采样就不能恢复资格。
    if (focus === null) {
      if (!noForeground) this.task.emptyForegroundEpoch = undefined
      else if (prev !== null) this.task.emptyForegroundEpoch = this.task.focusEpoch
    }
    this.task.lastObservedFocus = focus
    if (this.task.approvedFocus != null && this.task.approvedFocus !== focus) this.#setApprovedFocus()
  }

  #revisionTimer = null

  #clearRevisionTimer() {
    if (this.#revisionTimer) {
      clearTimeout(this.#revisionTimer)
      this.#revisionTimer = null
    }
  }

  // Approval can change between phase updates. Publish just the display name,
  // without replaying the phase or using the name to authorize an input.
  #setApprovedFocus(focus) {
    this.task.approvedFocus = focus
    const name = focus == null ? undefined : focusName(this.host, focus)
    if (this.state.approvedApp === name) return
    const { approvedApp, ...state } = this.state
    if (name) state.approvedApp = name
    this.state = state
    this.publish(state)
  }

  update(phase, text, extra = {}) {
    if (phase === 'paused' && this.config.reviseGoal && canReviseTask(this.task) && !this.task.walkthrough)
      extra.canRevise = true
    if (phase === 'paused' && this.task?.goal && extra.runningTaskTitle === undefined)
      extra.runningTaskTitle = this.task.displayGoal || this.task.goal
    const pauseMeta =
      phase === 'paused'
        ? {
            reason: extra.pauseReason ?? text,
            nextStep: extra.workflowPause?.candidates?.length ? 'choose-target' : extra.nextStep,
          }
        : { nextStep: extra.nextStep }
    this.task?.activity.change(phase, extra.kind, pauseMeta)
    if (this.task) {
      if (['paused', 'done', 'error', 'idle'].includes(phase)) {
        this.task.activity.interruptStep()
        extra.report = this.task.activity.report()
      }
      if (typeof this.task.activity.snapshot === 'function') {
        extra.progress = this.task.activity.snapshot({
          text,
          followUp: Boolean(extra.followUp),
          answer: extra.answer,
          verified: extra.verified,
          unverified: extra.unverified,
          dryRun: Boolean(this.config.dryRun),
          recovery: extra.recovery ?? null,
        })
      }
    }
    if (this.task?.approvedFocus != null && this.state.approvedApp) extra.approvedApp = this.state.approvedApp
    if (extra.report?.budget && phase === 'done') text += ' · ' + extra.report.budget
    this.state = { phase, text, step: this.task?.history.length ?? 0, ...extra }
    this.publish(this.state)
  }

  // Shortcut and IPC requests must never replace a running task's approval UI.
  async changeControlNumbers(action) {
    if (this.task || this.approval) return { ok: false, reason: 'busy' }
    const op = action === 'show' || action === 'hide' ? action : 'toggle'
    const controller = new AbortController()
    this.numberRequest?.abort()
    this.numberRequest = controller
    let result
    try {
      result = await this.host.controlNumbers(op, controller.signal)
    } catch (error) {
      result = { ok: false, message: error.message }
    }
    if (controller.signal.aborted) return { ok: false, reason: 'superseded' }
    this.numberRequest = null
    if (result.message && !this.task && !this.approval) {
      this.update(result.ok ? 'done' : 'error', result.message)
    }
    return result
  }

  interrupt(reason = 'cancelled') {
    this.cancelAnswer()
    this.cancelClassify()
    this.numberRequest?.abort()
    this.numberRequest = null
    if (this.task) {
      this.task.voiceSendEligible = false
      const keepRecovery =
        (reason === 'takeover' || reason === 'revise' || reason === 'revise-wait') &&
        Boolean(this.task.inputInFlight || this.task.interruptedInput)
      if (!keepRecovery) {
        const token = this.task.interruptedInput?.token ?? this.task.inputRecoveryToken
        if (token != null) this.host.releaseInputRecovery?.(token)
        this.task.interruptedInput = null
        this.task.inputRecoveryToken = null
        this.task.inputRecoveryAuth = null
      }
      if (keepRecovery && this.task.inputInFlight && this.task.dispatchedAction && !this.task.interruptedInput) {
        this.task.interruptedInput = {
          action: this.task.dispatchedAction,
          progress: this.task.inputProgress ? { ...this.task.inputProgress } : null,
          focus: this.task.dispatchedFocus,
          token: this.task.inputRecoveryToken,
          authorization: this.task.inputRecoveryAuth,
          settled: this.task.dispatchedSettled === true,
        }
      }
      if (this.task.localControlAction) this.host.invalidateControlNumbers?.(reason)
      if (this.task.live) {
        const acted = !this.config.dryRun && this.task.history.some(isInput)
        settleLiveTask(
          this.task,
          this.task.inputInFlight || acted
            ? {
                status: 'unknown',
                reason: this.task.inputInFlight ? 'interrupted_in_flight' : 'interrupted_after_action',
                executed: Boolean(acted || this.task.inputInFlight),
                verified: false,
                uncertain: true,
                executedActions: this.task.history.slice(),
              }
            : {
                status: 'cancelled',
                reason,
                executed: false,
                executedActions: this.task.history.slice(),
              },
        )
      }
      this.task.axContext?.invalidate()
      this.task.axContext = null
      this.task.verifiedTarget = null
      this.task.turn?.abort()
      this.task.turn = null
      this.task.reviewer = null
      this.task.progress?.invalidate?.()
      this.#setApprovedFocus()
    }
    this.approval?.clear?.()
    this.approval = null
    this.#clearRevisionTimer()
    this.controller?.abort()
    this.controller = null
    if (this.voiceHold) {
      this.voiceHold.wake()
      this.voiceHold = null
    }
    if (this.task?.walkthrough) this.host.walkthrough?.cancel?.(reason)
    if (reason !== 'takeover') this.host.onYieldInvalidate?.(reason)
    this.host.cancel?.(reason)
  }

  stop(message = '已停止', reason = 'cancelled') {
    this.scroll = null
    this.host.isolatedWorkflow?.stop?.('user-stopped')
    this.host.onYieldInvalidate?.(reason)
    this.interrupt(reason)
    this.update('idle', message)
    this.task = null
  }

  forget() {
    this.stop('已重置记忆', 'cancelled')
    this.memory.length = 0
    this.workflowPatterns.clear()
    this.lastCompletedTask = null
    this.host.invalidateControlNumbers?.('reset')
    this.host.forget?.()
  }

  escape(now = performance.now()) {
    this.host.invalidateControlNumbers?.('escape')
    if (now - this.escAt <= 1000 && now >= this.escAt) {
      this.escAt = -Infinity
      this.stop(undefined, 'escape')
      this.host.exit?.()
      return
    }
    this.escAt = now
    this.stop('再按一次 Esc 退出', 'escape')
  }

  async observeRegion(observe) {
    if (this.task || this.approval) throw Error('请先停止当前任务')
    const controller = this.controller = new AbortController()
    const task = this.task = {
      activity: new Activity(), local: true, external: true, observing: true,
      goal: '选区提醒', history: [], pending: [], rounds: 0,
    }
    task.activity.route = 'local'
    this.update('running', '本机正在观察选区，最长 10 分钟，可随时停止')
    try {
      const result = await observe(controller.signal)
      if (!controller.signal.aborted) this.update('done', result)
    } catch (error) {
      if (!controller.signal.aborted) this.update('error', error.message)
    } finally {
      if (this.task === task) this.task = this.controller = null
    }
  }

  takeOver(reason = '已由你接管', { voiceBargeIn = false } = {}) {
    if (this.task && !voiceBargeIn) this.task.voiceBargeIn = false
    if (!this.controller || !this.task) return false
    // A pointer binding is single-use. Never offer to resume it after takeover.
    if (this.task.pointing) {
      this.stop(reason, 'takeover')
      return true
    }
    if (this.task.observing) {
      this.stop('已停止选区提醒')
      return false
    }
    const isWalkthrough = Boolean(this.task.walkthrough)
    const prevWalkthrough = this.state.walkthrough
    this.task.pausedDuring = this.state.phase
    this.task.voiceBargeIn = Boolean(voiceBargeIn)
    this.task.activity?.takeOver?.(reason)
    this.host.isolatedWorkflow?.reportUserInput?.('session-takeover')
    this.interrupt('takeover')
    if (isWalkthrough) {
      this.update('paused', reason === '已由你接管' ? '引导教学已暂停，准备好后可继续' : reason, {
        walkthrough: {
          ...(prevWalkthrough ?? {}),
          active: true,
          status: 'paused',
          paused: true,
        },
      })
      return true
    }
    this.update('paused', reason)
    return true
  }

  holdVoiceInput(owner) {
    if (!this.controller || !this.task) return
    // A new utterance invalidates a verified prefix, including a pending approval.
    if (this.task.recovering) return this.takeOver('语音已中断输入恢复，请检查后继续')
    this.task.voiceEpoch = (this.task.voiceEpoch ?? 0) + 1
    const release = new AbortController()
    const previous = this.voiceHold
    const hold = (this.voiceHold = { task: this.task, owner, signal: release.signal, wake: () => release.abort() })
    // Rebind existing waiters to the new owner before retiring the old hold.
    previous?.wake()
    // Native input can be awaiting activation, travel or a text chunk. Cancel
    // that dispatch, not the task: the transcript still has to resolve the hold.
    const dispatch = this.task.dispatch
    if (dispatch && (!owner || dispatch.owner !== owner)) {
      dispatch.controller.abort(Error('指令未确认，已暂停操作'))
    }
    return () => {
      if (this.voiceHold === hold) this.voiceHold = null
      release.abort()
    }
  }

  async waitForVoiceInput(task, signal) {
    while (this.voiceHold?.task === task && !this.voiceHold.signal.aborted) {
      signal.throwIfAborted()
      const pending = AbortSignal.any([signal, this.voiceHold.signal])
      await new Promise((resolve) => pending.addEventListener('abort', resolve, { once: true }))
    }
    signal.throwIfAborted()
  }

  resume() {
    if (this.state.phase !== 'paused' || !this.task) return
    if (this.task.activity?.budget?.blocked) {
      this.update('paused', this.task.activity.budget.summary + ' · 请先调整 /budget')
      return
    }
    this.cancelAnswer()
    this.cancelClassify()
    this.task.pausedDuring = undefined
    this.task.voiceBargeIn = false
    if (this.task.awaitingRevision) return this.stop('修改未完成，请重新下令')
    if (this.task.backgroundBrowser) return this.stop('后台检索已中断，请重新发起')
    if (this.task.external) return this.stop('外部操作已中断，请重新下令')
    if (this.task.live) return this.stop('实时语音操作已中断，请重新下令')
    if (this.task.flow?.closed && !this.task.flow.finalText)
      return this.stop('语音步骤已中断，请重新下令')
    if (this.task.flow?.closed) {
      this.task.goal = this.task.flow.finalText
      this.task.flow = null
    }
    // The user may have changed the world. Re-observe instead of continuing a
    // model's stale coordinates. Offline commands retain their pending steps.
    // We cannot know whether an interrupted input landed or changed focus.
    // Never replay it or continue typing into an uncertain target.
    if (this.task.interruptedInput || this.task.inputInFlight) {
      return this.recoverInterruptedInput()
    }
    if (this.task.checkpoint) {
      if (Math.max(this.task.rounds, this.task.spentRounds ?? 0) >= this.task.roundLimit) {
        this.task.roundLimit = Math.min(this.maxRounds, this.task.roundLimit + this.roundsPerCheckpoint)
      }
      if (Math.max(this.task.history.length, this.task.spentSteps ?? 0) >= this.task.stepLimit) {
        this.task.stepLimit = Math.min(this.maxSteps, this.task.stepLimit + this.stepsPerCheckpoint)
      }
      this.task.checkpoint = null
    }
    if (this.task.walkthrough) {
      this.task.resumed = true
      return this.advance()
    }
    if (this.task.workflow) {
      this.task.workflow.disambiguation = null
    }
    if (!this.task.local) this.task.pending = []
    return this.advance()
  }

  async recoverInterruptedInput({ allowActive = false } = {}) {
    const task = this.task
    if (!task || (!allowActive && this.state.phase !== 'paused') || task.recovering) return
    const interrupted = task.interruptedInput
    if (!interrupted?.settled || !interrupted.action) {
      this.update('paused', '原操作结果尚未确认，请检查后继续', { recovery: { status: 'uncertain' } })
      return
    }
    if (interrupted.action.name !== 'type' || !interrupted.token ||
        interrupted.authorization?.granted !== true || typeof this.host.checkInputRecovery !== 'function') {
      this.update('paused', '无法核验原操作，请检查后停止并重新下令', { recovery: { status: 'uncertain' } })
      return
    }
    task.recovering = true
    const controller = (this.controller = new AbortController())
    try {
      const evidence = await untilAbort(
        this.host.checkInputRecovery(interrupted, controller.signal),
        controller.signal,
      )
      controller.signal.throwIfAborted()
      if (this.task !== task || (!allowActive && this.state.phase !== 'paused')) return
      if (evidence?.status === 'prefix' && Number.isInteger(evidence.prefixLength)) {
        if (interrupted.suffixSuperseded) {
          this.update('paused', '指令已更改，请核对已执行的步骤', { recovery: { status: 'uncertain' } })
          return
        }
        const chars = Array.from(interrupted.action.text)
        const prefixLength = evidence.prefixLength
        if (prefixLength <= 0 || prefixLength >= chars.length) {
          this.update('paused', '输入前缀无法确认，请检查或接管', { recovery: { status: 'uncertain' } })
          return
        }
        const suffix = chars.slice(prefixLength).join('')
        await untilAbort(this.ask(
          { name: 'type', text: suffix, review: '只补输经核验缺少的文字' },
          controller.signal,
          { required: true, countdownAllowed: false, recoveryApproval: true },
        ), controller.signal)
        controller.signal.throwIfAborted()
        if (this.task !== task) return
        if (!this.config.desktop) throw Error('桌面控制已退出')
        const assertTarget = () => {
          controller.signal.throwIfAborted()
          if (this.task !== task || this.host.focusToken?.() !== interrupted.focus)
            throw Error('输入目标已变化')
        }
        // Restore can change the focused field without changing the window.
        const verifyPrefix = async () => {
          assertTarget()
          const fresh = await untilAbort(this.host.checkInputRecovery(interrupted, controller.signal), controller.signal)
          assertTarget()
          if (fresh?.status !== 'prefix' || fresh.prefixLength !== prefixLength)
            throw Error('输入位置已变化')
        }
        interrupted.settled = false
        try {
          await this.host.perform(
            { name: 'type', text: suffix },
            { ...this.config },
            controller.signal,
            assertTarget,
            verifyPrefix,
          )
        } finally {
          interrupted.settled = true
        }
        controller.signal.throwIfAborted()
        const after = await untilAbort(this.host.checkInputRecovery(interrupted, controller.signal), controller.signal)
        controller.signal.throwIfAborted()
        if (after?.status !== 'complete') {
          this.update('paused', '补输结果尚未核实，请检查或接管', { recovery: { status: 'uncertain' } })
          return
        }
      } else if (evidence?.status !== 'complete') {
        this.update('paused', '原操作仍需人工核对', { recovery: { status: 'uncertain' } })
        return
      }
      // The effect is visible. Retire the old action without dispatching it again.
      const recovered = task.activity.timeline.at(-1)
      if (recovered?.kind === 'type') recovered.outcome = 'verified'
      task.history.push(interrupted.action)
      task.spentSteps = (task.spentSteps ?? 0) + 1
      task.recoveredVerified = true
      task.previousSend = false
      task.sensitiveDraft ||= needsDraftReview(interrupted.action.text) || needsDraftReview(justTypedDraft(task.history, true))
      task.inputInFlight = null
      task.inputProgress = null
      task.unresolvedInput = null
      if (interrupted.token != null) this.host.releaseInputRecovery?.(interrupted.token)
      task.inputRecoveryToken = null
      task.inputRecoveryAuth = null
      task.interruptedInput = null
      task.dispatchedAction = null
      task.dispatchedFocus = null
      // A fresh local plan would parse the original command and type it again.
      // Never replay pending shortcuts or send actions after a takeover.
      if (task.local && task.pending.some((step) => step.name !== 'done'))
        return this.stop('输入已核验，后续操作请重新下令')
      task.pending = task.local ? [{ name: 'done', text: '输入已核验' }] : []
      task.turn?.abort()
      task.turn = null
      task.priorEvidence = null
      task.evidence = null
      task.frame = null
      task.unchangedConsecutive = 0
      this.controller = null
      return this.advance()
    } catch (error) {
      if (!controller.signal.aborted && this.task === task)
        this.update('paused', '核验失败，请检查或接管', { recovery: { status: 'uncertain' } })
    } finally {
      if (this.controller === controller) this.controller = null
      task.recovering = false
    }
  }

  resolveWorkflowDisambiguation(candidateId) {
    const wf = this.task?.workflow
    if (this.state.phase !== 'paused' || !wf?.disambiguation) return
    const picked = wf.disambiguation.candidates.find((c) => c.id === candidateId)
    if (!picked) throw Error('所选控件不在候选列表中')
    wf.selectedCandidate = picked
    wf.disambiguation = null
    return this.resume()
  }

  review(id, accept, { verifyInput = false } = {}) {
    if (!this.approval || this.approval.id !== id) return
    if (!accept) {
      settleLiveTask(this.task, {
        status: 'rejected',
        reason: 'user_rejected',
        executed: false,
        executedActions: this.task?.history?.slice() ?? [],
      })
      return this.stop('已取消操作', 'user_rejected')
    }
    const { resolve, verifyInputAvailable } = this.approval
    this.approval = null
    resolve({ verifyInput: verifyInputAvailable && verifyInput === true, approvalId: id })
  }

  ask(a, signal, { grouped, required, messageReview, backgroundApproval, isolatedApproval, recoveryApproval, countdownAllowed = true, reviewReason = '' } = {}) {
    return new Promise((resolve, reject) => {
      const id = ++this.seq
      const verifyInputAvailable = a.name === 'type' && this.config.desktop &&
        !this.config.dryRun && !this.config.guide && !grouped && !recoveryApproval && !isolatedApproval &&
        !this.task?.live && !this.task?.external && !this.task?.workflow && !this.task?.flow &&
        !messageReview && !this.task?.axContext?.sensitiveFocused && !containsSecretOrSensitive(a.text) && !needsDraftReview(a.text) &&
        typeof this.host.captureInputRecovery === 'function'
      const countdownMs = !verifyInputAvailable && !required && !backgroundApproval && !isolatedApproval && countdownAllowed && canCountdown(a, this.config) ? this.countdownMs : 0
      let timer = null
      const clear = () => {
        if (timer) {
          clearTimeout(timer)
          timer = null
        }
      }
      const cancel = () => {
        clear()
        if (this.approval?.id === id) this.approval = null
        reject(signal.reason)
      }
      signal.addEventListener('abort', cancel, { once: true })
      this.approval = {
        id,
        verifyInputAvailable,
        clear,
        resolve(value) {
          clear()
          signal.removeEventListener('abort', cancel)
          resolve(value)
        },
      }
      if (this.task?.pointing) {
        // A forgotten review must release the captured controls, never approve.
        timer = setTimeout(() => {
          if (this.approval?.id === id) this.stop('指向操作确认已过期，请重新指向后再说一次')
        }, 60_000)
      } else if (countdownMs > 0) {
        timer = setTimeout(() => this.review(id, true), countdownMs)
      }
      const title = backgroundApproval
        ? '后台只读检索 · ' + backgroundApproval.domain
        : isolatedApproval
          ? `隔离工作流 · ${isolatedApproval.label || isolatedApproval.workflow}`
          : messageReview
            ? '确认发送消息'
            : this.task?.localControlAction && a.note
              ? describe(a) + ' · ' + a.note
              : describe(a)
      if (!backgroundApproval && !isolatedApproval && !recoveryApproval) this.task?.activity.propose?.(a.name)
      this.update('review', title, {
        id,
        review: a.review || reviewReason || '',
        countdownMs,
        ...(verifyInputAvailable && { verifyInputAvailable: true }),
        ...(grouped && { taskReview: true, kind: a.name }),
        ...(messageReview && { messageReview }),
        ...(backgroundApproval && { backgroundApproval }),
        ...(isolatedApproval && { isolatedApproval }),
      })
    })
  }

  #startBackgroundSearch(request, goal, { voice = false } = {}) {
    this.scroll = null
    if (!this.config.backgroundBrowser) {
      this.update('error', '实验性后台浏览器检索未开启，请在设置中启用后再试。已停止，未回退到前台操作。', {
        backgroundBrowser: { status: 'unavailable', reason: 'disabled', fallbackPrevented: true },
      })
      this.task = null
      return
    }
    if (typeof this.host.backgroundSearch !== 'function') {
      this.update('error', '当前环境不支持后台浏览器检索，已停止，未回退到前台操作。', {
        backgroundBrowser: { status: 'unavailable', reason: 'unsupported', fallbackPrevented: true },
      })
      this.task = null
      return
    }
    if (request?.error) {
      this.update('error', request.error, {
        backgroundBrowser: { status: 'blocked', reason: 'invalid_scope', fallbackPrevented: true },
      })
      this.task = null
      return
    }
    this.task = {
      activity: new Activity(),
      goal: String(goal || `${request.domain} ${request.query}`).slice(0, 300),
      voice: Boolean(voice),
      history: [],
      pending: [],
      rounds: 0,
      roundLimit: this.roundsPerCheckpoint,
      stepLimit: this.stepsPerCheckpoint,
      checkpoint: null,
      local: true,
      external: true,
      backgroundBrowser: request,
    }
    return this.advance()
  }

  submitBackgroundSearch(input, options = {}) {
    const prev = this.task
    this.interrupt('superseded')
    if (prev) this.remember(prev, '已被新指令打断')
    const allowLoopbackHttp =
      options?.allowLoopbackHttp !== undefined
        ? options.allowLoopbackHttp === true
        : Boolean(this.config.backgroundBrowserAllowLoopback)
    const normalized = normalizeBackgroundSearchRequest(input, { allowLoopbackHttp })
    return this.#startBackgroundSearch(
      normalized,
      normalized.error ? '' : `${normalized.domain} ${normalized.query}`,
    )
  }

  async runIsolatedWorkflow(request) {
    if (!this.host.isolatedWorkflow) throw Error('当前环境不支持临时隔离工作流')
    const prev = this.task
    this.interrupt('superseded')
    if (prev) this.remember(prev, '已被新指令打断')
    const controller = (this.controller = new AbortController())
    const signal = controller.signal
    const task = (this.task = {
      activity: new Activity(),
      goal: `隔离工作流 · ${request?.workflow || 'workflow'}`,
      history: [],
      pending: [],
      rounds: 0,
      local: true,
      external: true,
      isolatedWorkflow: true,
    })
    task.activity.route = 'isolated-workflow'
    try {
      const evidence = await this.host.isolatedWorkflow.run(request, {
        signal,
        requestApproval: async (proposal, stepSignal) => {
          const combined = stepSignal ? AbortSignal.any([signal, stepSignal]) : signal
          await this.ask(
            {
              name: 'isolatedWorkflowStep',
              review: `${proposal.scopeSummary || '临时无登录隔离窗口'} · ${proposal.label || ''}`,
            },
            combined,
            {
              required: true,
              countdownAllowed: false,
              isolatedApproval: proposal,
            },
          )
          return { accept: !combined.aborted, id: proposal.id }
        },
        onProgress: (progress) => {
          if (signal.aborted || this.task !== task) return
          const phase = progress.stage === 'review' ? 'review' : progress.stage === 'verified' ? 'done' : 'running'
          this.update(phase, progress.label || '', {
            kind: 'isolated-workflow',
            isolatedWorkflow: progress,
          })
        },
      })
      if (this.task === task) {
        const finalPhase =
          evidence.outcome === 'verified' ? 'done' : evidence.outcome === 'stopped' ? 'idle' : 'error'
        this.update(finalPhase, `${evidence.outcome} (${evidence.isolation}) · ${evidence.reason}`, {
          kind: 'isolated-workflow',
          isolatedResult: evidence,
        })
      }
      return evidence
    } finally {
      if (this.controller === controller) this.controller = null
      if (this.task === task) this.task = null
    }
  }

  isFollowUp(text) {
    if (!this.task || typeof text !== 'string') return false
    text = text.trim()
    return this.state.phase === 'paused' || Boolean(followUpKind(text))
  }

  // A completed but discarded utterance may be a question like
  // "Why did you stop?". It must never re-enter the command dispatcher.
  answerDiscardedQuestion(text) {
    if (!this.task || !text || text.length > 2500) return
    const kind = followUpKind(text.trim())
    if (['why', 'status', 'screen'].includes(kind)) return this.#answerPaused(kind, text)
  }

  #answer = null
  #classify = null

  cancelClassify() {
    this.#classify?.abort()
    this.#classify = null
  }

  async #classifyPausedFollowUp(task, text, options) {
    this.cancelAnswer()
    const paused = this.state
    const controller = (this.#classify = new AbortController())
    const timeout = setTimeout(() => controller.abort(), this.classifyFollowUpTimeoutMs)
    let decision
    try {
      const raw = await untilAbort(
        this.host.classifyFollowUp({
          runningTaskTitle: paused.runningTaskTitle,
          revisions: task.revisions?.slice() ?? [],
          utterance: text,
        }, controller.signal),
        controller.signal,
      )
      if (!controller.signal.aborted) decision = validateFollowUpDecision(raw)
    } catch {
      // A timeout, rejection or invalid decision leaves the manual pause intact.
    } finally {
      clearTimeout(timeout)
    }
    if (this.#classify !== controller) return
    this.#classify = null
    if (this.task !== task || this.state !== paused || this.state.phase !== 'paused') return
    if (!decision || decision.choice === 'wait') return this.#answerPaused('clarify', text)
    if (decision.choice === 'interrupt') return this.stop()
    return this.#submit(text, options, decision)
  }

  cancelAnswer() {
    this.#answer?.abort()
    this.#answer = null
  }

  async #answerPaused(kind, text) {
    this.takeOver()
    const task = this.task
    if (!task || this.state.phase !== 'paused') return
    task.voiceBargeIn = false
    this.cancelAnswer()
    this.cancelClassify()
    // A question is not the missing half of a correction. Retire its timeout
    // as well so a slow explanation cannot silently lose the paused task.
    if (task.awaitingRevision && (kind !== 'clarify' || /[?？]$/.test(text))) {
      this.#clearRevisionTimer()
      task.awaitingRevision = false
    }
    const zh = /\p{Script=Han}/u.test(text)
    const progress = progressOf(task, this.config.dryRun)
    const show = (answer) => {
      // Leave the pause (including checkpoint and workflow controls) intact.
      const { awaitingRevision, ...state } = this.state
      this.state = { ...state, text: answer, followUp: true }
      if (task.awaitingRevision) this.state.awaitingRevision = true
      this.publish(this.state)
    }
    if (kind !== 'why') return show(localReply(kind, progress, zh, this.state.canRevise))
    const controller = (this.#answer = new AbortController())
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(this.answerTimeoutMs)])
    const config = this.config
    const { displayId, region } = config
    let answer
    try {
      const provider = canReviseTask(task) && !task.walkthrough && !config.dryRun ? this.host.answerQuestion : undefined
      answer = await untilAbort(explain(provider, progress, signal, zh), signal)
      signal.throwIfAborted()
    } catch {
      answer = zh ? '暂时无法解释，任务仍已暂停。' : 'Explanation unavailable. The task is still paused.'
    }
    if (this.#answer !== controller) return
    this.#answer = null
    if (this.task !== task || this.state.phase !== 'paused' || this.config !== config) return
    if (config.displayId === displayId && config.region === region) show(answer)
  }

  startTutorial(title, reader) {
    if (!this.config.guide || this.task) throw Error('请先结束任务并开启只标注模式')
    this.interrupt()
    this.scroll = null
    this.task = {
      activity: new Activity(), goal: title, tutorial: reader, walkthrough: true, completedSteps: [],
      local: true, skipMemory: true, history: [], pending: [], rounds: 0,
    }
    return this.advance()
  }

  budgetCommand(options) {
    if (options.goal) {
      if (this.task) throw Error('请先停止当前任务')
      return this.submit(options.goal, { budget: options })
    }
    const budget = this.task?.activity?.budget
    if (!budget?.blocked || this.state.phase !== 'paused') throw Error('请输入新任务或在预算暂停时调整上限')
    budget.change(options)
    return this.resume()
  }

  submit(text, options = {}) {
    this.cancelClassify()
    return this.#submit(text, options)
  }

  #submit(text, options, decision) {
    const { voice = false, voiceActivity, flow, route, live, budget, displayGoal, historyLabel } = options
    text = text.trim()
    const paused = !live && this.task && this.state.phase === 'paused'
    if (!text || text.length > 2500)
      return paused ? this.#answerPaused('clarify', text) : this.stop('请输入 1 到 2500 个字符')
    if (!live && /^(停止|停下|取消|stop|cancel)[。.!！]?$/i.test(text)) return this.stop()
    if (!live && !this.task && !flow) {
      const grid = this.host.gridCommand?.(text)
      if (grid != null) return grid
    }
    if (paused && /^(继续|resume)[。.!！]?$/i.test(text)) return this.resume()
    if (!live && this.task) {
      const kind = followUpKind(text)
      if (kind === 'pause') {
        const result = this.takeOver()
        if (this.task?.interruptedInput && (this.task.awaitingRevision || goalCorrection(text)))
          this.task.interruptedInput.suffixSuperseded = true
        return result
      }
      if (kind) return this.#answerPaused(kind, text)
    }
    if (
      !live && !paused &&
      ((this.config.desktop && withdrawnAddress(text)) ||
        ((this.config.mode === 'local' || (voice && this.config.incremental)) && withdrawn(text)))
    )
      return this.stop()
    const prev = this.task
    if (!live && prev?.walkthrough && this.host.walkthrough?.isPause?.(text)) {
      return this.takeOver('引导教学已暂停，准备好后可继续')
    }
    if (prev?.tutorial) return this.takeOver('请继续或结束当前教程后再下新指令')
    const guide = !live && this.config.guide ? this.host.walkthrough : null
    const guideRevision = guide && prev?.walkthrough
      ? (guide.parseRevision?.(text) ?? (route === 'revise' ? text : null))
      : null
    const replacement = paused && newTask.exec(text)
    const awaitingRevision = Boolean(!live && prev?.awaitingRevision && !replacement)
    // A bare selection can complete a choice, but is ambiguous without one.
    // Never restrict the vocabulary of an explicit revision or a new task.
    if (awaitingRevision && !guideRevision && /^(?:[a-z]+|\p{Script=Han}{1,3})[.!。！]?$/iu.test(text) &&
        !/(?:\b(?:choose|select|pick)\b|选择|选中)/i.test(prev.goal) && goalCorrection(text) === undefined)
      return this.#answerPaused('clarify', text)
    const draft = paused && /^(?:(?:leave|keep) (?:it|this) as a draft|(?:只|先)?(?:存为|保留为|保存为|留作)草稿)[。.!！]?$/i.test(text)
    let correction = guideRevision ?? (
      !live && this.config.reviseGoal
        ? (goalCorrection(text) ?? (draft || (!paused && route === 'revise') || awaitingRevision ? text : undefined))
        : undefined
    )
    const voiceReplace =
      paused &&
      voice &&
      route === 'replace' &&
      Boolean(prev?.voiceBargeIn) &&
      !prev?.awaitingRevision
    if (paused && correction === undefined) {
      if (replacement) text = replacement[1]
      // A switch uses the user's exact words. Classifier text may only revise a task.
      else if (!voiceReplace && decision?.choice !== 'switch') {
        if (decision) {
          if (!this.state.canRevise || !this.config.reviseGoal || !canReviseTask(prev))
            return this.#answerPaused('clarify', text)
          correction = formatFollowUpRevision(prev.goal, decision.choice, text, decision.mergedText)
          if (!correction || (!decision.mergedText && correction === text)) return this.#answerPaused('clarify', text)
        } else if (!prev.walkthrough && prev.goal && typeof this.host.classifyFollowUp === 'function') {
          return this.#classifyPausedFollowUp(prev, text, options)
        } else return this.#answerPaused('clarify', text)
      }
    }
    if (paused || (!live && prev && this.state.phase === 'review')) {
      // Preserve constraints such as "日期范围别动" on an explicit
      // revision, but never convert a withdrawn URL or draft into an action.
      const request = correction ?? text
      if (withdrawnAddress(request) || withdrawn(changeIntent(request))) {
        if (correction && prev.interruptedInput) prev.interruptedInput.suffixSuperseded = true
        return this.#answerPaused('clarify', text)
      }
    }
    // A background lookup replaces a running foreground task, even on a spoken revision.
    const bgGoal = correction || text
    const bgRequest = !live && parseBackgroundSearchRequest(bgGoal, {
      allowLoopbackHttp: Boolean(this.config.backgroundBrowserAllowLoopback),
    })
    if (decision && correction && bgRequest) return this.#answerPaused('clarify', text)
    let goal = text
    let revisions
    if (correction !== undefined && !bgRequest) {
      const canRevise = canReviseTask(prev)
      if (!correction) {
        if (!canRevise) return this.stop('请在原窗口修改进行中的任务，或输入完整要求')
        this.interrupt('revise-wait')
        prev.pending = []
        prev.voiceBargeIn = false
        prev.awaitingRevision = true
        this.task = prev
        this.update('paused', '请说出修改后的要求，或说“取消”停止', { awaitingRevision: true })
        if (this.revisionWaitMs > 0) {
          this.#revisionTimer = setTimeout(() => {
            if (this.task === prev && prev.awaitingRevision) {
              this.stop('修改已超时，已停止原任务', 'timeout')
            }
          }, this.revisionWaitMs)
          this.#revisionTimer.unref?.()
        }
        return
      }
      if (!canRevise) return this.stop('请在原窗口修改进行中的任务，或输入完整要求')
      prev.awaitingRevision = false
      goal = prev.goal
      revisions = [...(prev.revisions ?? []), correction]
      if (JSON.stringify(modelGoal(goal, revisions)).length > 2500)
        return this.stop('改口后的任务太长，请重新输入完整要求')
    }
    this.interrupt(revisions ? 'revise' : 'superseded')
    if (prev && !revisions) this.remember(prev, '已被新指令打断')
    const previous = this.scroll
    this.scroll = null
    if (bgRequest) {
      flow?.cancel()
      return this.#startBackgroundSearch(bgRequest, bgGoal, { voice })
    }
    // An explicit background query can itself contain "how to". Never capture
    // a foreground frame for it, even when a guide is already running.
    const walkthrough = Boolean(guideRevision || guide?.shouldStart?.(text, this.config))
    if (walkthrough) flow?.cancel()
    // Direct URL commands are accepted only here, from a complete user request.
    // Model actions and MCP actions cannot dispatch browser launches.
    const navigation =
      !live &&
      (this.host.openAddress || this.config.dryRun) &&
      this.config.desktop &&
      !this.config.guide &&
      this.config.quick !== false &&
      !revisions &&
      !flow?.started
        ? browserAddress(goal)
        : null
    const carriedHistory = revisions ? prev.history.slice(-MAX_CARRIED_HISTORY) : []
    const carriedSteps = revisions && prev.recordedSteps ? prev.recordedSteps.slice(-MAX_CARRIED_HISTORY) : []
    const carriedSettled = revisions ? (prev.settledRounds ?? 0) : 0
    const carriedRounds = revisions && prev.history.length > 0 ? prev.rounds : 0
    const carriedSpentRounds = revisions ? (prev.spentRounds ?? prev.rounds ?? 0) : 0
    const carriedSpentSteps = revisions ? (prev.spentSteps ?? prev.history.length) : 0
    const unresolvedInput = revisions
      ? (prev.inputInFlight ? String(prev.inputInFlight) : prev.unresolvedInput)
      : undefined
    const carriedInterrupted = revisions && prev.interruptedInput ? prev.interruptedInput : null
    if (carriedInterrupted && !keepsInterruptedText(correction)) carriedInterrupted.suffixSuperseded = true
    const carriedInputInFlight = revisions ? (prev.inputInFlight ?? null) : null
    const carriedInputProgress = revisions && prev.inputProgress ? { ...prev.inputProgress } : null
    const carriedRecoveryToken = revisions ? (prev.inputRecoveryToken ?? carriedInterrupted?.token ?? null) : null
    const carriedRecoveryAuth = revisions ? (prev.inputRecoveryAuth ?? carriedInterrupted?.authorization ?? null) : null
    this.task = {
      activity: (voice && !revisions && !navigation && voiceActivity) || new Activity(),
      goal,
      ...(displayGoal ? { displayGoal: String(displayGoal).slice(0, 120) } : {}),
      ...(historyLabel ? { historyLabel: String(historyLabel).slice(0, 120) } : {}),
      revisions,
      progress: createTaskProgress(),
      revisionTarget: revisions ? prev.revisionTarget : undefined,
      ...(revisions && { revisionTargetVerified: false }),
      ...(revisions && prev.axLabels?.size ? { axLabels: new Set(prev.axLabels) } : {}),
      ...(unresolvedInput && { unresolvedInput }),
      ...(carriedInterrupted && { interruptedInput: carriedInterrupted }),
      ...(carriedInputInFlight && { inputInFlight: carriedInputInFlight }),
      ...(carriedInputProgress && { inputProgress: carriedInputProgress }),
      ...(carriedRecoveryToken != null && { inputRecoveryToken: carriedRecoveryToken }),
      ...(carriedRecoveryAuth && { inputRecoveryAuth: carriedRecoveryAuth }),
      voice: Boolean(voice || live),
      // Streaming tasks can lose their flow on resume. Never infer completion from !task.flow.
      voiceSendEligible: Boolean(voice && !live && !flow && !revisions && !navigation && !walkthrough),
      flow: revisions || navigation || live || walkthrough ? undefined : flow,
      ...(walkthrough && { walkthrough: true, completedSteps: [] }),
      ...(live && { live, liveSource: live.provider || 'gemini-live' }),
      history: carriedHistory,
      recordedSteps: carriedSteps,
      pending: [],
      rounds: carriedRounds,
      settledRounds: carriedSettled,
      spentRounds: carriedSpentRounds,
      spentSteps: carriedSpentSteps,
      roundLimit: revisions ? (prev.roundLimit ?? this.roundsPerCheckpoint) : this.roundsPerCheckpoint,
      stepLimit: revisions ? (prev.stepLimit ?? this.stepsPerCheckpoint) : this.stepsPerCheckpoint,
      checkpoint: null,
      local: !live && !walkthrough && (this.config.mode === 'local' || !!navigation),
      ...(navigation && { navigation, external: true }),
    }
    if (budget) {
      const ledger = new TaskBudget(budget, (message, blocked) => {
        if (this.task?.activity?.budget !== ledger || !this.controller) return
        if (blocked) this.takeOver(message)
        else this.publish({ ...this.state, text: message })
      })
      this.task.activity.budget = ledger
    } else if (revisions && prev.activity.budget) this.task.activity.budget = prev.activity.budget
    // A local follow-up can only use the immediately preceding scroll. Never
    // include its direction or timestamp in the task given to a model planner.
    if (revisions) {
      prev.activity.interruptStep()
      this.task.activity.timeline = prev.activity.report().timeline
      if (this.task.interruptedInput || this.task.inputInFlight) {
        return this.recoverInterruptedInput({ allowActive: true })
      }
    }
    return this.advance(previous)
  }

  // Only our local parser can create deferred OCR steps. Never send an external
  // command to the desktop's selected cloud planner or resume it after takeover.
  submitLocalCommand(text, { onAccepted } = {}) {
    if (typeof text !== 'string' || !text.trim() || text.length > 2500) {
      throw Error('请输入 1 到 2500 个字符')
    }
    const plan = planLocal(text.trim())
    // The last step is the local parser's completion marker.
    if (plan.length - 1 > 8) throw Error('每次必须提供 1 到 8 个动作')
    return this.#startExternal(plan, text, { onAccepted })
  }

  submitActions(list, goal = 'MCP action', options = {}) {
    if (!Array.isArray(list) || !list.length || list.length > 8) {
      throw Error('每次必须提供 1 到 8 个动作')
    }
    if (
      list.some(
        (item) =>
          item &&
          typeof item === 'object' &&
          (item[axTarget] !== undefined || item.target !== undefined || item.observationId !== undefined),
      )
    ) {
      throw Error('外部动作暂不支持无障碍目标标识')
    }
    const validated = list.map(action)
    if (validated.slice(0, -1).some((a) => a.name === 'done')) {
      throw Error('结束动作必须排在最后')
    }
    if (validated.at(-1).name !== 'done') validated.push({ name: 'done', text: '已完成' })
    if (validated.slice(0, -2).some((a) => a.name === 'movePanel'))
      throw Error('移动控制条后请重新观察屏幕再提交动作')
    return this.#startExternal(validated, goal, options)
  }

  submitTarget(label, hint) {
    if (!this.config.desktop || !this.config.localAx || !this.host.resolveNarrowTarget || this.task || !label || !hint)
      throw Error('请开启本地控件读取并结束当前任务')
    return this.#startExternal(
      [{ name: 'locate', gesture: 'click', label }, { name: 'done', text: '已完成' }],
      'Target · ' + label, { resolveTarget: signal => this.host.resolveNarrowTarget({ label, hint }, signal) },
    )
  }

  // A one-shot resolver captured in the main process, never a renderer
  // coordinate or a string that can fall through to OCR or a cloud planner.
  async submitPointedControl(resolvePoint, gesture = 'click') {
    if (!this.config.desktop || !this.config.localAx || this.task) throw Error('请开启本地控件读取并结束当前任务')
    if (!this.config.pointAndSpeak) throw Error('请开启指向操作并结束当前任务')
    if (typeof resolvePoint !== 'function' || !['click', 'drag'].includes(gesture))
      throw Error('请先指向前台窗口中的可见控件，再按住快捷键说话')
    const goal = gesture === 'drag' ? '拖动鼠标指向的控件' : '点击鼠标指向的控件'
    return this.#startExternal(
      [{ name: 'locate', gesture, label: '鼠标指向的控件' }, { name: 'done', text: '已完成' }],
      goal, { resolveTarget: resolvePoint, voice: true, pointing: true },
    )
  }

  #startExternal(pending, goal, { onAccepted, prepare, assertTarget, checkClick, resolveTarget, voice = false, pointing = false }) {
    if (
      this.config.guide &&
      pending.some((a) => !visibleOnly.has(a.name === 'locate' ? a.gesture : a.name))
    ) {
      throw Error('仅标注模式下不能操作界面，请改用“圈出”或“指出”')
    }
    if (!resolveTarget && !this.config.localOcr && pending.some((a) => a.name === 'locate')) {
      throw Error('请在设置中启用本地文字定位')
    }
    onAccepted?.()
    const prev = this.task
    this.interrupt()
    if (prev) this.remember(prev, '已被新指令打断')
    this.scroll = null
    this.task = {
      activity: new Activity(),
      goal: String(goal || 'MCP action').slice(0, 200),
      voice,
      history: [],
      recordedSteps: [],
      pending,
      resolveTarget,
      pointing,
      prepare,
      assertTarget,
      checkClick,
      rounds: 1,
      roundLimit: this.roundsPerCheckpoint,
      stepLimit: this.stepsPerCheckpoint,
      checkpoint: null,
      local: true,
      external: true,
    }
    return this.advance()
  }

  // Replay a validated, parameter-substituted workflow step-by-step through
  // Session, safety-floor, and current askPolicy. Explicitly retains flow: true
  // and preserves voice: true whenever triggered by a voice command.
  submitWorkflow(workflowPlan, { voice = false } = {}) {
    if (!workflowPlan || typeof workflowPlan !== 'object' || !Array.isArray(workflowPlan.steps) || !workflowPlan.steps.length) {
      throw Error('工作流缺少可执行步骤')
    }
    const prev = this.task
    this.interrupt('superseded')
    if (prev) this.remember(prev, '已被新指令打断')
    this.scroll = null
    const wfName = String(workflowPlan.name || '工作流').slice(0, 80)
    this.task = {
      activity: new Activity(),
      goal: String(workflowPlan.goal || ('工作流 · ' + wfName)).slice(0, 200),
      voice: Boolean(voice),
      flow: true,
      workflow: {
        id: String(workflowPlan.id || ''),
        name: wfName,
        appHint: workflowPlan.appHint,
        steps: workflowPlan.steps.slice(),
        index: 0,
        resolveStep: typeof workflowPlan.resolveStep === 'function' ? workflowPlan.resolveStep : null,
        verifyStep: typeof workflowPlan.verifyStep === 'function' ? workflowPlan.verifyStep : null,
        selectedCandidate: null,
        disambiguation: null,
        currentStep: null,
        currentControlLabel: '',
        currentMode: 'local',
        stepMeta: null,
        initialFocus: undefined,
        initialFocusName: '',
      },
      history: [],
      recordedSteps: [],
      pending: [],
      rounds: 0,
      roundLimit: Math.max(this.roundsPerCheckpoint, workflowPlan.steps.length + 2),
      stepLimit: Math.max(this.stepsPerCheckpoint, workflowPlan.steps.length + 2),
      checkpoint: null,
      local: false,
    }
    return this.advance()
  }

  remember(task, result) {
    if (task.skipMemory || task.external || task.workflow || (task.local && this.config.mode !== 'local')) return
    this.memory.push({
      goal: task.historyLabel || modelGoal(task.goal, task.revisions),
      actions: sharedHistory(task).slice(-5).map(describe),
      result: scrubAxText(result, task),
    })
    if (this.memory.length > 4) this.memory.shift()
  }

  async advance(previous) {
    const cfg = { ...this.config }
    const task = this.task
    // A resumed task can return to paused with the same identity and a
    // null controller. Speech captured in the previous run is then stale.
    task.runId = (task.runId ?? 0) + 1
    const controller = (this.controller = new AbortController())
    let stale = 0, progress = task.history.length
    for (;;) {
      try {
        await this.runTask(task, cfg, previous, controller.signal)
        return
      } catch (error) {
        if (controller.signal.aborted) return
        if (error instanceof StalePlan && !task.inputInFlight) {
          task.activity.interruptStep()
          if (task.turn) {
            this.host.timing?.('planInterrupted', task.turn.started)
            this.host.timing?.('invalidated' + error.reason, task.turn.started)
          }
          task.axContext?.invalidate()
          task.axContext = null
          task.verifiedTarget = null
          task.turn?.abort(error)
          task.turn = null
          task.reviewer = null
          this.#setApprovedFocus()
          task.pending = []
          this.host.discardPlan?.(task)
          if (error.reason === 'focus') {
            // A recent click or Enter cannot establish which app took focus.
            const acted = !cfg.dryRun && task.history.some(isInput)
            settleLiveTask(
              task,
              acted
                ? {
                    status: 'unknown',
                    reason: 'post_action_focus_lost',
                    error: '目标窗口已切换，请确认后继续',
                    executed: true,
                    verified: false,
                    uncertain: true,
                    executedActions: task.history.slice(),
                  }
                : {
                    status: 'failed',
                    reason: 'focus_lost',
                    error: '目标窗口已切换，请确认后继续',
                    executed: false,
                    executedActions: task.history.slice(),
                  },
            )
            return this.takeOver('目标窗口已切换，请确认后继续')
          }
          if (progress !== task.history.length) {
            stale = 0
            progress = task.history.length
          }
          if (task.live) {
            error = error.feedback
              ? (error.feedback.fallbackError ?? Error('检测到连续重复的动作，请接管或换个说法'))
              : Error(staleMessages[error.reason] ?? staleMessages.body, { cause: error })
          } else if (error.feedback) {
            if (task.validationFeedback) {
              error = error.feedback.fallbackError ?? Error('检测到连续重复的动作，请接管或换个说法')
            } else {
              task.validationFeedback = error.feedback.data
              task.activity.retry?.()
              continue
            }
          } else {
            // Loading screens can invalidate several plans. Each retry starts a new
            // observation and may issue a new model request, so keep it bounded.
            const limit = error.reason === 'body' || error.reason === 'target' ? 8 : 2
            if (++stale <= limit) {
              task.activity.retry?.()
              continue
            }
            error = Error(staleMessages[error.reason] ?? staleMessages.body, { cause: error })
          }
        }
        settleLiveTask(task, liveErrorOutcome(task, error, cfg.dryRun))
        this.interrupt()
        this.update('error', scrubAxText(error.message || '操作中断', task))
        this.task = null
        return
      }
    }
  }

  async runWalkthrough(task, cfg, parent) {
    if (!cfg.guide || !this.host.walkthrough?.run) {
      throw Error('当前模式不支持引导教学')
    }
    task.activity.route = !task.tutorial && cfg.mode === 'vision' ? 'vision' : 'local'
    const resumed = Boolean(task.resumed)
    task.resumed = false
    const result = await untilAbort(
      this.host.walkthrough.run({
        goal: task.goal,
        revisions: task.revisions,
        resumed,
        completedSteps: task.completedSteps,
        signal: parent,
        update: (phase, text, extra = {}) => {
          if (parent.aborted || this.task !== task) return
          this.update(phase, text, extra)
        },
      }),
      parent,
    )
    parent.throwIfAborted()
    if (this.task !== task) return
    if (Array.isArray(result?.completedSteps)) task.completedSteps = result.completedSteps
    if (result?.status === 'cancelled') return
    if (result?.status === 'paused') {
      this.controller = null
      this.update('paused', result.message || '引导教学已暂停，准备好后可继续', {
        walkthrough: {
          active: true,
          status: 'paused',
          paused: true,
          reason: result.reason || 'ambiguous',
          stepNumber: result.step?.stepNumber,
          generationId: result.generationId,
          blockedInput: Boolean(result.blockedInput),
        },
      })
      return
    }
    if (result?.status === 'complete') {
      const message = result.message || '引导教学已完成'
      this.remember(task, message)
      this.update('done', message, {
        walkthrough: {
          active: false,
          status: 'complete',
          paused: false,
          alreadyComplete: Boolean(result.alreadyComplete),
          completedSteps: result.completedSteps?.length ?? 0,
          generationId: result.generationId,
        },
      })
      parent.throwIfAborted()
      this.controller = this.task = null
      return
    }
    throw Error('无法确认引导教学进度，请重试')
  }

  async runTask(task, cfg, previous, parent) {
    // Start external preflight under the same cancellation as the input it guards.
    if (task.prepare) {
      await untilAbort(task.prepare(parent), parent)
      parent.throwIfAborted()
      task.assertTarget?.()
    }
    if (task.navigation) {
      task.activity.route = 'local'
      if (cfg.dryRun) {
        const summary = '预演：打开网址 ' + task.navigation.url + '（未执行真实输入）'
        this.host.previewAnnotation?.({
          name: 'mark',
          x: 500,
          y: 500,
          shape: 'label',
          color: 'blue',
          label: '预演：打开网址',
          preview: true,
        })
        this.update('done', summary, { dryRun: true, executed: false })
        this.controller = this.task = null
        return
      }
      this.update('running', '正在打开网址', { kind: 'navigate' })
      while (this.voiceHold?.task === task) await this.waitForVoiceInput(task, parent)
      parent.throwIfAborted()
      await untilAbort(this.host.openAddress(task.navigation, parent), parent)
      parent.throwIfAborted()
      this.update('done', '已将网址交给浏览器')
      this.controller = this.task = null
      return
    }
    if (task.walkthrough) {
      await this.runWalkthrough(task, cfg, parent)
      return
    }
    if (task.backgroundBrowser) {
      const bg = task.backgroundBrowser
      task.activity.route = 'background-browser'
      if (cfg.dryRun) {
        this.update('done', '预演：后台只读检索 · ' + bg.domain, { dryRun: true, executed: false })
        this.controller = this.task = null
        return
      }
      const backgroundApproval = {
        domain: bg.domain,
        entryUrl: bg.entryUrl,
        query: bg.query,
        allowedHosts: bg.allowedHosts,
        readonly: true,
        followResult: bg.followResult,
        scopeSummary: bg.scopeSummary,
      }
      await this.ask(
        {
          name: 'backgroundSearch',
          review: '将在独立无登录临时浏览器中只读检索。',
        },
        parent,
        {
          required: true,
          countdownAllowed: false,
          backgroundApproval,
        },
      )
      parent.throwIfAborted()
      this.update('running', '正在后台检索 · ' + bg.domain, {
        kind: 'background-browser',
        backgroundBrowser: {
          stage: 'connecting',
          domain: bg.domain,
          entryUrl: bg.entryUrl,
          query: bg.query,
        },
      })
      const onProgress = (info) => {
        if (parent.aborted || this.task !== task) return
        const stageText =
          info?.stage === 'verifying'
            ? '正在核验页面内容 · ' + bg.domain
            : info?.stage === 'following_result'
              ? '正在打开范围内结果页 · ' + bg.domain
              : '正在后台加载 · ' + bg.domain
        this.update('running', stageText, {
          kind: 'background-browser',
          backgroundBrowser: {
            stage: info?.stage || 'loading',
            domain: bg.domain,
            entryUrl: bg.entryUrl,
            url: info?.url || bg.entryUrl,
            query: bg.query,
          },
        })
      }
      while (this.voiceHold?.task === task) await this.waitForVoiceInput(task, parent)
      parent.throwIfAborted()
      const result = await untilAbort(this.host.backgroundSearch(bg, parent, onProgress), parent)
      parent.throwIfAborted()
      const finalPhase = result?.status === 'blocked' || result?.status === 'timeout' ? 'error' : 'done'
      this.update(finalPhase, result?.summary || '后台检索已结束', {
        backgroundResult: result,
      })
      this.controller = this.task = null
      return
    }
    while (true) {
      parent.throwIfAborted()
      let signature
      if (!task.pending.length && task.turn) {
        const candidate = await task.turn.next()
        parent.throwIfAborted()
        if (candidate) task.pending.push(candidate)
        else {
          task.turn.abort()
          task.turn = null
        }
      }
      if (!task.pending.length && task.workflow) {
        const signal = parent
        const wf = task.workflow
        if (wf.index >= wf.steps.length) {
          task.pending = [{ name: 'done', text: '工作流已完成：' + wf.name }]
        } else {
          if (task.rounds >= this.maxRounds) throw Error('已达到 ' + this.maxRounds + ' 轮上限，请重新下令')
          task.rounds++
          const step = wf.steps[wf.index]
          if (cfg.guide && !visibleOnly.has(step.name)) {
            throw Error('仅标注模式下不能操作界面，请改用“圈出”或“指出”')
          }
          const focus = cfg.desktop && !visibleOnly.has(step.name) ? this.host.focusToken?.() : undefined
          if (cfg.desktop && !visibleOnly.has(step.name)) {
            if (focus == null) throw Error('无法确认目标窗口，已停止工作流重放')
            const currentFocusName = focusName(this.host, focus) || ''
            if (wf.initialFocus === undefined) {
              wf.initialFocus = focus
              wf.initialFocusName = currentFocusName
            } else if (!isSameFocusOwner(wf.initialFocus, wf.initialFocusName, focus, currentFocusName)) {
              throw Error('目标窗口已切换到其他应用，已停止工作流重放')
            }
          }
          this.update('thinking', `${wf.name} · 第 ${wf.index + 1}/${wf.steps.length} 步`, {
            workflowStep: {
              id: wf.id,
              name: wf.name,
              index: wf.index,
              total: wf.steps.length,
              target: step.target || step.canvasTarget || step.name,
            },
          })
          signal.throwIfAborted()
          task.axContext?.invalidate()
          task.axContext = null
          task.evidence = undefined
          const resolver = wf.resolveStep || this.host.resolveWorkflowStep
          if (typeof resolver !== 'function') throw Error('工作流重定位处理器未就绪')
          const selectedCandidate = wf.selectedCandidate
          wf.selectedCandidate = null
          const resolved = await untilAbort(
            resolver(
              step,
              wf.index,
              {
                task,
                config: cfg,
                focus,
                selectedCandidate,
                recordEvidence(value) {
                  signal.throwIfAborted()
                  task.evidence = value
                },
                recordObservation(observation) {
                  signal.throwIfAborted()
                  task.axContext?.invalidate()
                  const ctx = createAxContext(observation)
                  task.axContext = ctx
                  if (!task.axLabels) task.axLabels = new Set()
                  for (const label of ctx.exposedLabels()) task.axLabels.add(label)
                  return ctx
                },
              },
              signal,
            ),
            signal,
          )
          signal.throwIfAborted()
          if (focus !== undefined && focusChanged(this.host, focus)) {
            throw Error('目标窗口已切换，已停止工作流重放')
          }
          if (!resolved || resolved.status === 'blocked') {
            throw Error(resolved?.message || '检测到受保护或敏感目标，已阻止工作流重放')
          }
          if (resolved.status === 'pause') {
            const candidates = Array.isArray(resolved.candidates) ? resolved.candidates : null
            if (resolved.reason === 'ambiguous_target' && candidates?.length) {
              wf.disambiguation = {
                workflowId: wf.id,
                workflowName: wf.name,
                stepIndex: wf.index,
                target: step.target || '',
                candidates,
              }
            }
            this.interrupt('workflow-pause')
            this.update('paused', resolved.message || '工作流已暂停，请确认后继续', {
              workflowPause: {
                reason: resolved.reason || 'paused',
                workflowId: wf.id,
                workflowName: wf.name,
                stepIndex: wf.index,
                totalSteps: wf.steps.length,
                target: step.target || step.name,
                ...(candidates ? { candidates } : {}),
              },
            })
            return
          }
          if (resolved.status !== 'ready' || !resolved.action) {
            throw Error(resolved.message || '工作流步骤解析失败')
          }
          const built = action(resolved.action)
          if (cfg.guide && !visibleOnly.has(built.name)) {
            throw Error('仅标注模式下不能操作界面，请改用“圈出”或“指出”')
          }
          task.focus = focus
          wf.currentStep = step
          wf.currentControlLabel = resolved.controlLabel || ''
          wf.currentMode = resolved.mode || 'local'
          wf.stepMeta = resolved.meta || null
          task.activity.route = wf.currentMode === 'vision' ? 'vision' : 'local'
          task.pending = [built]
        }
      }
      if (!task.pending.length) {
        const signal = parent
        if (Math.max(task.rounds, task.spentRounds ?? 0) >= this.maxRounds)
          throw Error('已达到 ' + this.maxRounds + ' 轮上限，请重新下令')
        if (Math.max(task.rounds, task.spentRounds ?? 0) >= task.roundLimit) {
          task.checkpoint = 'rounds'
          task.pending = []
          this.interrupt()
          this.update('paused', '已完成 ' + Math.max(task.rounds, task.spentRounds ?? 0) + ' 轮操作，请确认进度后点「继续执行」', {
            checkpoint: true,
          })
          return
        }
        task.rounds++
        task.spentRounds = (task.spentRounds ?? 0) + 1
        // Sample an existing grant before publishing thinking, then use that
        // same observation as the next plan's initial focus.
        const focus = task.approvedFocus != null ? this.host.focusToken?.() : undefined
        if (task.approvedFocus !== focus) task.approvedFocus = undefined
        task.activity.route = 'local'
        const quick = !task.live && task.rounds === 1 && !task.flow && !task.revisions
          ? quickPlan(task.goal, cfg, previous, performance.now(), this.host.knownApps?.())
          : null
        task.local = !task.live && (cfg.mode === 'local' || !!quick)
        task.applicationPreferences = cfg.desktop && !task.local && !task.live && !task.voice && !task.flow &&
          cfg.brain !== 'dual' && cfg.modelSlot !== 'valen'
          ? this.host.preferences?.({
              goal: task.goal,
              instructions: cfg.instructions,
              local: task.local,
              live: Boolean(task.live),
              voice: Boolean(task.voice),
              flow: Boolean(task.flow),
            })
          : undefined
        const prefs = task.applicationPreferences
        this.update('thinking', task.revisions?.at(-1) ?? task.displayGoal ?? task.goal,
          prefs
            ? {
                preferences: {
                  app: prefs.app,
                  notes: prefs.notes,
                  ...(prefs.globalNotes?.length ? { globalNotes: prefs.globalNotes } : {}),
                  ...(prefs.recipient ? { recipient: prefs.recipient } : {}),
                },
              }
            : {})
        signal.throwIfAborted()
        if (!task.local) task.activity.route = task.live ? (task.live.provider || 'gemini-live') : cfg.mode
        if (!task.local) task.turn = new PlanningTurn(parent, this.host.timing)
        const next =
          quick ??
          (task.local
            ? planLocal(task.goal, this.host.anchors?.(), { voice: task.voice })
            : await modelPlan(this.host, task, cfg, this.memory, task.turn.signal, {
                focus,
                inputHeld: () => this.voiceHold?.task === task,
                clearApproval: () => this.#setApprovedFocus(),
              }))
        signal.throwIfAborted()
        task.settledRounds = (task.settledRounds ?? 0) + 1
        task.pending = next
        if (!task.pending.length) throw Error('没有可执行的动作')
        if (!task.local && !task.live && !task.workflow && task.progress && cfg.desktop && task.frame != null) {
          const visibleChanged =
            task.priorEvidence && task.evidence && this.host.hasVisibleProgress
              ? this.host.hasVisibleProgress(task.priorEvidence, task.evidence, task.history.at(-1))
              : task.before != null && task.frame !== task.before
          const obsVerdict = task.progress.recordObservation({
            round: task.rounds,
            focus: task.focus,
            frameHash: task.frame,
            url: task.pageUrl,
            redirected: task.pageRedirected,
            visibleChanged,
            ocrRows: task.latestOcrRows,
            generation: task.progress.generation,
          })
          if (obsVerdict?.status === 'verified' && obsVerdict.skipAction) {
            task.recoveredVerified = true
          } else if (obsVerdict?.status === 'pause') {
            this.interrupt('stall')
            this.update('paused', obsVerdict.message, { stall: obsVerdict })
            return
          }
        }
        if (!task.local) signature = batchSignature(task, cfg)
        if (
          cfg.guide &&
          task.pending.some((item) => {
            if (item.name === 'controlNumbers' || item.name === 'controlNumber') return false
            if (item.name === 'locate' && cfg.localAx) return false
            return !visibleOnly.has(item.name === 'locate' ? item.gesture : item.name)
          })
        ) {
          throw Error('仅标注模式下不能操作界面，请改用“圈出”或“指出”')
        }
      }
      const signal = task.turn?.signal ?? parent
      signal.throwIfAborted()
      let a = scrubAxAction(task.pending[0], task)
      if (a.name === 'controlNumbers') {
        task.skipMemory = true
        if (!cfg.desktop || typeof this.host.controlNumbers !== 'function') {
          throw Error('控件编号仅在桌面模式下可用，请先切换到桌面屏幕。')
        }
        const res = await untilAbort(this.host.controlNumbers(a.action, signal), signal)
        signal.throwIfAborted()
        if (!res?.ok) throw Error(res?.message || '无法使用控件编号')
        task.pending.shift()
        if (task.pending.length === 1 && task.pending[0].name === 'done' && res.message) {
          task.pending[0] = { name: 'done', text: res.message }
        }
        continue
      }
      if (a.name === 'app') {
        task.skipMemory = true
        if (!cfg.desktop || typeof this.host.runKnownApp !== 'function') {
          throw Error('应用打开或切换仅在桌面模式下可用')
        }
        const res = await untilAbort(
          this.host.runKnownApp(a, {
            guide: Boolean(cfg.guide),
            dryRun: Boolean(cfg.dryRun),
            signal,
            approve: async (req, sig) => {
              await this.ask(req, sig, { required: true, countdownAllowed: false })
              return true
            },
          }),
          signal,
        )
        signal.throwIfAborted()
        task.pending.shift()
        if (res?.cancelled) {
          this.update('idle', '已取消应用操作')
          this.controller = this.task = null
          return
        }
        if (task.pending.length === 1 && task.pending[0].name === 'done' && res?.message) {
          task.pending[0] = { name: 'done', text: res.message }
        }
        continue
      }
      const previewControlTarget = (resolved, gesture) => {
        const item = resolved.item
        const drag = gesture === 'drag'
        const label =
          (cfg.dryRun ? '预演：' : '仅标注：') +
          describe({ name: gesture }) +
          (item?.number ? ' #' + item.number : '') +
          (drag ? ' ' + resolved.label : item?.name ? ' ' + item.name : '')
        const markAction = drag ? {
          name: 'arrow',
          x: resolved.action.x, y: resolved.action.y,
          x2: resolved.action.x2, y2: resolved.action.y2,
          color: 'blue', label, preview: true,
        } : {
          name: 'mark',
          shape: 'box',
          x: resolved.action.x,
          y: resolved.action.y,
          width: item?.width ?? 68,
          height: item?.height ?? 36,
          color: 'blue',
          label,
          preview: true,
        }
        if (typeof this.host.previewAnnotation === 'function') {
          this.host.previewAnnotation(markAction)
        } else {
          this.host.preview?.(markAction)
        }
        task.history.push(resolved.action)
        task.pending.shift()
        const prefix = cfg.dryRun ? '预演完成（未执行真实输入）：' : '仅标注模式（未执行真实输入）：已高亮目标 '
        const targetText = drag ? resolved.label :
          (item?.number ? '#' + item.number + ' ' : '') + (item?.name || describe(resolved.action))
        const msg = prefix + targetText.trim()
        if (task.pending.length === 1 && task.pending[0].name === 'done') {
          task.pending[0] = { name: 'done', text: msg, controlPreview: true }
        }
      }
      const byName = a.name === 'locate' && cfg.desktop && cfg.localAx && (task.resolveTarget || this.host.resolveControlName)
      if (a.name === 'locate' && task.resolveTarget && !byName) throw Error('请开启本地控件读取并结束当前任务')
      if (a.name === 'controlNumber' || byName) {
        task.skipMemory = true
        if (!cfg.desktop || (!byName && !this.host.resolveControlNumber)) {
          throw Error('控件编号仅在桌面模式下可用，请先切换到桌面屏幕。')
        }
        this.update('thinking', byName ? a.label : '#' + a.number)
        signal.throwIfAborted()
        const request = task.resolveTarget
          ? task.resolveTarget(signal)
          : byName ? this.host.resolveControlName(a, signal) : this.host.resolveControlNumber(a, signal)
        const resolved = await untilAbort(request, signal)
        signal.throwIfAborted()
        if (resolved.status === 'disambiguate') {
          this.update('done', resolved.message, { disambiguate: true, candidates: resolved.items })
          this.controller = this.task = null
          return
        }
        if (task.pointing && (resolved.action?.name !== a.gesture || typeof resolved.verify !== 'function' ||
            !resolved.axContext?.active || (a.gesture === 'click' && !isAxClick(resolved.action))))
          throw Error('无障碍目标绑定已失效')
        // Marks borrow coordinates only. The controller keeps its binding for the next command.
        if (a.gesture !== 'mark') {
          if (cfg.guide || cfg.dryRun) {
            previewControlTarget(resolved, a.gesture)
            continue
          }
          task.axContext = resolved.axContext
          task.localVerify = resolved.verify
          task.localNearProtected = Boolean(resolved.nearProtected)
          task.localControlAction = true
        }
        a = resolved.action
      } else if (a.name === 'locate') {
        if (!cfg.desktop || !cfg.localOcr) throw Error('请在设置中启用本地文字定位或本地控件读取')
        this.update('thinking', a.label)
        signal.throwIfAborted()
        a = action(await this.host.locate(a, signal))
        signal.throwIfAborted()
        if (a.name !== task.pending[0].gesture) throw Error('文字定位结果无效')
      }
      if (a.name === 'movePanel' && !cfg.desktop) throw Error('只能在桌面模式下移动控制条')
      if (cfg.guide && !visibleOnly.has(a.name)) throw Error('仅标注模式下不能操作界面，请改用“圈出”或“指出”')
      if (!task.local && !task.workflow) checkModelStep(task, a, cfg)
      if (
        !task.local &&
        !task.live &&
        !task.workflow &&
        task.progress &&
        cfg.desktop &&
        task.frame != null &&
        task.rounds > 1 &&
        task.history.length > 0 &&
        a.name !== 'done'
      ) {
        const visibleChanged =
          task.priorEvidence && task.evidence && this.host.hasVisibleProgress
            ? this.host.hasVisibleProgress(task.priorEvidence, task.evidence, task.history.at(-1))
            : task.before != null && task.frame !== task.before
        const stallVerdict = task.progress.evaluateProposal([a], {
          focus: task.focus,
          frameHash: task.frame,
          visibleChanged,
          guide: cfg.guide,
          generation: task.progress.generation,
        })
        const extendedStall =
          stallVerdict &&
          ['nearby_no_change', 'readonly_stall', 'redirect_loop', 'file_timeout', 'uncertain_replay'].includes(
            stallVerdict.kind,
          )
        if (extendedStall && stallVerdict.status === 'suggest' && canRecoverValidation(task, cfg)) {
          throw new StalePlan('validation', {
            data: stallVerdict.feedback,
            fallbackError: Error(stallVerdict.message),
          })
        }
        if (extendedStall && stallVerdict.status === 'pause') {
          this.interrupt('stall')
          this.update('paused', stallVerdict.message, { stall: stallVerdict })
          return
        }
      }
      if (a.name === 'done') {
        await task.turn?.check(a)
        signal.throwIfAborted()
        task.axContext?.invalidate()
        task.axContext = null
        task.turn?.abort()
        if (!cfg.dryRun && task.local && !task.external && task.history.length === 1 && task.history[0].name === 'scroll') {
          const first = task.history[0]
          const horizontal = Boolean(first.dx && !first.dy)
          this.scroll = {
            axis: horizontal ? 'x' : 'y',
            direction: Math.sign(horizontal ? first.dx : first.dy),
            time: performance.now(),
          }
        }
        const cleanDone = scrubAxText(a.text, task)
        this.remember(task, cleanDone)
        let canSaveWorkflow = false
        if (!task.workflow && task.recordedSteps?.length) {
          const focusNow = cfg.desktop && !cfg.guide ? this.host.focusToken?.() : undefined
          const appName = focusNow != null ? focusName(this.host, focusNow) : ''
          this.lastCompletedTask = {
            desktop: Boolean(cfg.desktop),
            scope: cfg.desktop ? 'desktop' : 'canvas',
            appHint: appName || '',
            steps: task.recordedSteps.slice(),
          }
          canSaveWorkflow = task.recordedSteps.some((s) => !s.sensitiveFocused)
        }
        task.approvedFocus = undefined
        if (task.live) {
          if (cfg.dryRun) {
            settleLiveTask(task, {
              status: 'previewed',
              reason: 'dry_run',
              dryRun: true,
              executed: false,
              verified: false,
              executedActions: task.history.slice(),
            })
          } else {
            const requestedInputs = Array.isArray(task.live.actions) ? task.live.actions.filter(isInput) : []
            const executedInputs = task.history.filter(isInput)
            if (requestedInputs.length > 0 && executedInputs.length < requestedInputs.length) {
              settleLiveTask(task, {
                status: executedInputs.length > 0 ? 'partial' : 'failed',
                reason: executedInputs.length > 0 ? 'partial_execution' : 'not_executed',
                executed: executedInputs.length > 0,
                verified: executedInputs.length > 0,
                executedActions: task.history.slice(),
                unexecutedActions: requestedInputs.slice(executedInputs.length),
              })
            } else {
              settleLiveTask(task, {
                status: 'executed',
                reason: 'ok',
                executed: true,
                verified: true,
                executedActions: task.history.slice(),
              })
            }
          }
        }
        if (cfg.dryRun) {
          const previewed = task.history.filter((step) => !visibleOnly.has(step.name)).map(describe)
          const message = previewed.length && !a.controlPreview
            ? '预演完成（未执行真实输入）：' + previewed.join(' → ')
            : cleanDone
          this.update('done', message, { dryRun: true, executed: false, previewed })
        } else {
          const suggest = canSaveWorkflow && task.turn && task.verifiedTurn === task.turn &&
            !task.revisions && !task.live && !task.flow && !task.external && !cfg.guide &&
            (!cfg.desktop || (task.recordingApp && task.recordingApp === this.lastCompletedTask.appHint)) &&
            suggestWorkflow(this.workflowPatterns, this.lastCompletedTask)
          this.update('done', cleanDone, {
            ...(canSaveWorkflow ? { canSaveWorkflow: true } : {}),
            ...(suggest ? { suggestWorkflow: true } : {}),
          })
        }
        parent.throwIfAborted()
        this.controller = this.task = null
        return
      }
      if (Math.max(task.history.length, task.spentSteps ?? 0) >= this.maxSteps)
        throw Error('已达到 ' + this.maxSteps + ' 步上限，请重新下令')
      if (Math.max(task.history.length, task.spentSteps ?? 0) >= task.stepLimit) {
        task.checkpoint = 'steps'
        task.pending = []
        this.interrupt()
        this.update('paused', '已完成 ' + Math.max(task.history.length, task.spentSteps ?? 0) + ' 步操作，请确认进度后点「继续执行」', {
          checkpoint: true,
        })
        return
      }
      const focus =
        cfg.desktop && !visibleOnly.has(a.name)
          ? task.local
            ? this.host.focusToken?.()
            : task.focus
          : undefined
      const startFocusEpoch = task.focusEpoch ?? 0
      if (focus !== undefined) task.lastObservedFocus = focus
      let reuseApproval = false
      const assertFocus = (handoff) => {
        if (task.flow?.hold) throw Error('指令未确认，已暂停操作')
        // 第二次按下前只接受直接接焦，或中间只有一段已确认的空前台。
        // 第一次按下仍使用常规检查，任何更早的焦点变化都会撤销审批。
        const desktopTransition = task.focusEpoch === startFocusEpoch + 1 ||
          (task.focusEpoch === startFocusEpoch + 2 && task.emptyForegroundEpoch === startFocusEpoch + 1)
        const desktopFocus = handoff?.id
        const knownStart = focus != null || (focus === null && handoff?.panelOnly && task.focusEpoch === startFocusEpoch + 1)
        if (desktopFocus && knownStart && desktopFocus !== focus && a.name === 'doubleClick' &&
            !reuseApproval && !task.external && !task.workflow && !task.live && !task.pending.some(isInput) &&
            desktopTransition && task.lastObservedFocus === desktopFocus &&
            this.host.focusToken?.() === desktopFocus) return
        // A focus change during review or revalidation revokes approval even if the app returns.
        if (
          focusChanged(this.host, focus) ||
          (focus !== undefined && (task.focusEpoch ?? 0) !== startFocusEpoch) ||
          (reuseApproval && task.approvedFocus !== focus)
        )
          throw Error('无法确认目标窗口，已取消输入')
      }
      // A second model call runs alongside the human decision. It only
      // has veto power. Never release a stale approval after a takeover.
      const crossCheck = cfg.brain === 'dual' && !task.local && !task.workflow && clicks.has(a.name)
      if (crossCheck && !task.reviewer) throw Error('视觉核验未完成，已取消点击')
      const checked = (cfg.fastDecision || task.turn?.streaming) && crossCheck
        ? Promise.resolve(task.reviewer(a, signal)).then(() => null, (error) => error)
        : null
      const verifyTarget = async () => {
        if (!checked) return task.reviewer(a, signal)
        const error = await checked
        if (error) throw error
      }
      const explicitPolicy = isValidAskPolicy(cfg.askPolicy) ? cfg.askPolicy : null
      const groupReview =
        !explicitPolicy && cfg.taskReview && cfg.desktop && !task.local && !task.voice && !task.flow
      const groupKeyboard = groupReview && focus != null
      const hitsProtected = (act) => {
        const axArea = task.axContext?.scope?.area
        if (!cfg.desktop || axArea == null) return false
        if (act.name === 'drag' && act.x != null && act.x2 != null) {
          return task.axContext.hitsProtectedDrag(
            toPoint(act, axArea),
            toPoint({ x: act.x2, y: act.y2 }, axArea),
          )
        }
        return (
          !isAxClick(act) &&
          clicks.has(act.name) &&
          act.x != null &&
          task.axContext.hitsProtected(toPoint(act, axArea))
        )
      }
      const draft = explicitPolicy === 'turbo' && a.messageReview ? justTypedDraft(task.history, true) : ''
      const sendContext = {
        draft,
        voiceSend: Boolean(
          task.voiceSendEligible && draft && task.history.findLast(isInput)?.[actionFocus] === focus &&
          justTypedDraft(task.history) === draft && matchesVoiceSendRequest(task.goal, a.messageReview),
        ),
        previousSend: task.previousSend,
        sensitiveDraft: task.sensitiveDraft,
        multilineDraft: task.multilineDraft,
        local: task.local,
        external: task.external,
        voice: Boolean(task.voice),
        live: Boolean(task.live),
        flow: Boolean(task.flow || task.workflow),
        workflow: Boolean(task.workflow),
        focus,
      }
      if (cfg.fastDecision && !task.local && !task.workflow && isInput(a)) {
        if (task.flow?.hold) await task.flow.wait(signal, true)
        assertFocus()
        // A fresh sample and the risk vote are independent read-only work.
        // The approved input still needs its own post-review check.
        const prevAx = a[axTarget]
        const allowGroupedRisk = groupKeyboard && !isAxClick(a) && !hitsProtected(a)
        const [assessed] = await untilAbort(Promise.all([
          this.host.assessAction(a, task, signal, allowGroupedRisk, {
            ...sendContext,
            // Only an identified send with a locally typed draft gets the relaxed risk question.
            allowTurboSend: !!sendContext.draft && canUseTurboSend(cfg, sendContext, { ignoreRisk: true }),
          }),
          task.turn?.check(a),
        ]), signal)
        if (prevAx && assessed && !assessed[axTarget]) {
          const rebuilt = action({ ...assessed, [axTarget]: prevAx })
          if (assessed[actionRisk] !== undefined) {
            Object.defineProperty(rebuilt, actionRisk, { value: assessed[actionRisk], enumerable: false, configurable: true })
          }
          if (assessed[lowRiskClick]) rebuilt[lowRiskClick] = true
          a = rebuilt
        } else a = assessed
        signal.throwIfAborted()
      }
      const axClick = isAxClick(a)
      let resolvedAx = null
      if (axClick) {
        const resolved = resolveAxBinding(a, task.axContext)
        if (!resolved || !task.axContext.lock(resolved.id)) throw new StalePlan('ax')
        const entry = task.axContext.lookup(resolved.id)
        resolvedAx = { ...resolved, candidate: entry?.candidate ?? null }
      }
      const needsSingleLabel =
        !cfg.fastDecision &&
        (!cfg.axTree || task.workflow?.currentMode === 'vision') &&
        cfg.desktop &&
        !task.local &&
        (!task.workflow || task.workflow.currentMode === 'vision') &&
        !axClick &&
        clicks.has(a.name) &&
        a.x != null &&
        !a[ocrTarget] &&
        !a[observedLabel] &&
        (explicitPolicy === 'smart' || explicitPolicy === 'turbo' || cfg.autoOrdinary || cfg.turbo) &&
        typeof this.host.observeLabel === 'function'
      if (needsSingleLabel) {
        const label = await untilAbort(this.host.observeLabel(a, task, signal), signal)
        signal.throwIfAborted()
        if (typeof label === 'string' && label.trim()) a[observedLabel] = label.trim()
      }
      const protectedHit = hitsProtected(a)
      const sameApprovedFocus = task.approvedFocus === focus && focus != null
      const isOrdinaryLegacyClick = (act) => !isAxClick(act) && !hitsProtected(act) &&
        cfg.desktop && !explicitPolicy && cfg.fastClicks && act.name === 'click' &&
        !act.review && !act.messageReview && !act[ocrTarget] && !task.voice && !task.flow
      if (
        task.turn?.streaming &&
        groupKeyboard &&
        !sameApprovedFocus &&
        !explicitPolicy &&
        !cfg.autoOrdinary &&
        !cfg.turbo &&
        cfg.brain === 'single' &&
        !crossCheck &&
        isOrdinaryLegacyClick(a)
      ) {
        const suffix = await task.turn.finish()
        signal.throwIfAborted()
        if (suffix) {
          task.pending = modelBatch(suffix, task.adaptive && !cfg.guide, task.before, task.frame, task.unchangedTurn)
          signature = batchSignature(task, cfg)
          a = task.pending[0]
        }
      }
      const needsBatchKeyboardConsent =
        groupKeyboard && !sameApprovedFocus && task.pending.some((p) => p !== a && canShareTaskApproval(p))
      const hasAxContext = Boolean(task.axContext?.active && !task.axContext.consumed)
      const sensitiveFocused = Boolean(hasAxContext && task.axContext.sensitiveFocused)
      const axControls = task.axContext?.promptControls?.()
      const focusedControls = axControls?.filter((c) => c.focused === true) ?? []
      const axFocusedControl = focusedControls.length === 1 ? focusedControls[0] : null
      const activeFocusName = focus != null ? focusName(this.host, focus) : undefined
      const resolvedRisk = cfg.fastDecision
        ? a[actionRisk] ?? (a[lowRiskClick] ? 'low' : a.review ? 'needs_review' : null)
        : null
      const approvalContext = {
        ...sendContext,
        focusName: activeFocusName,
        axClick,
        hasAxContext,
        sensitiveFocused,
        axBinding: resolvedAx?.binding ?? null,
        axCandidate: resolvedAx?.candidate ?? null,
        axFocusedControl,
        observedLabel: a[observedLabel],
        ocrTarget: a[ocrTarget],
        controlLabel:
          task.workflow && task.workflow.currentMode !== 'vision'
            ? task.workflow.currentControlLabel || undefined
            : undefined,
        riskTargetHint: task.workflow?.currentStep?.target || undefined,
        protectedHit,
        nearProtected: Boolean(task.localNearProtected),
        verifiedTarget: task.verifiedTarget,
        sameApprovedFocus,
        groupReview,
        groupKeyboard,
        canShareTaskApproval: canShareTaskApproval(a),
        needsBatchKeyboardConsent,
        risk: resolvedRisk,
        lowRiskClick: Boolean(a[lowRiskClick]),
        crossCheck,
      }
      let policyTicket = null
      if (cfg.desktop && !visibleOnly.has(a.name) && typeof this.host.checkPolicyBeforeApproval === 'function') {
        const policyCheck = await untilAbort(
          Promise.resolve(this.host.checkPolicyBeforeApproval({ action: a, task, focus, config: cfg }, signal)),
          signal,
        )
        signal.throwIfAborted()
        if (policyCheck && policyCheck.allowed === false) {
          throw Error(policyCheck.message || '当前应用受隐私策略限制，已阻止操作')
        }
        if (policyCheck?.ticket) policyTicket = policyCheck.ticket
      }
      const decision = evaluateApproval(a, cfg, approvalContext)
      // A matching goal cannot prove that the new coordinates point at
      // the corrected control. Review the actual input even in Turbo.
      const continuing = task.live?.continuation && isInput(a)
      const review = continuing || !!task.checkClick || !!task.resolveTarget || decision.requiresReview
      const strictWatch = Boolean(decision.safetyFloor || resolvedRisk === 'unknown')
      if (task.turn) task.turn.strictWatch = strictWatch
      const startApproval = decision.allowGrouped
      reuseApproval = decision.reuseApproval
      if (decision.safetyFloor || (!decision.reuseApproval && !decision.autoAllowed) || !sameApprovedFocus) {
        this.#setApprovedFocus()
      }
      const recheckTarget =
        (axClick && (!task.workflow || (task.evidence != null && typeof this.host.recheck === 'function'))) ||
        (task.evidence &&
          clicks.has(a.name) &&
          this.host.recheck &&
          (review || decision.policy === 'smart' || decision.policy === 'turbo'))
      if (task.turn && a.name !== 'wait' && a.name !== 'movePanel') {
        // The parallel capture may predate a risk vote that made this click sensitive.
        if (!cfg.fastDecision || !isInput(a) || (strictWatch && clicks.has(a.name)))
          await task.turn.check(a)
        signal.throwIfAborted()
        task.turn.preview = !!(review && a.x != null && this.host.preview)
        // Do not mistake our own annotation for an obscured click target.
        if (visibleOnly.has(a.name)) task.turn.target = undefined
      }
      let inputReview
      if (review) {
        if (task.flow?.hold) await task.flow.wait(signal, true)
        assertFocus()
        this.host.preview?.(a)
        signal.throwIfAborted()
        const start = performance.now()
        const approval = this.ask(a, signal, {
          grouped: startApproval,
          required:
            continuing ||
            !!task.checkClick ||
            !!task.resolveTarget ||
            Boolean(decision.safetyFloor) ||
            !decision.allowCountdown ||
            groupReview ||
            explicitPolicy != null ||
            cfg.autoOrdinary ||
            cfg.turbo ||
            axClick ||
            protectedHit ||
            !!a.messageReview,
          countdownAllowed: decision.allowCountdown,
          reviewReason: decision.reviewReason,
          messageReview: a.messageReview,
        }).then((answer) => {
          inputReview = answer
          signal.throwIfAborted()
          this.host.timing?.('approval', start)
          if (crossCheck) this.update('thinking', '正在核对点击位置…', { checkingTarget: true })
        })
        if (crossCheck) await untilAbort(Promise.all([approval, verifyTarget()]), signal)
        else await approval
      } else if (crossCheck) await untilAbort(verifyTarget(), signal)
      signal.throwIfAborted()
      if (review || crossCheck) task.reviewer = null
      // A wait or panel move is also a boundary. Do not take a subsequent click from
      // the old frame just because the two actions arrived separately.
      if (
        task.turn &&
        (!visibleOnly.has(a.name) ||
          a.name === 'movePanel' ||
          (a.name === 'wait' && task.turn.streaming))
      ) {
        const suffix = await task.turn.finish()
        signal.throwIfAborted()
        if (suffix) {
          // A streamed click may be followed by one field edit. Keep
          // exactly the same one-interaction boundary as a JSON plan.
          task.pending = modelBatch(suffix, task.adaptive && !cfg.guide, task.before, task.frame, task.unchangedTurn)
          signature = batchSignature(task, cfg)
        }
        if (axClick && !resolveAxBinding(a, task.axContext)) throw new StalePlan('ax')
        if (a.name === 'movePanel') {
          task.turn.stopWatching()
        } else if (a.name !== 'wait') {
          // The approval badge masks the point. Remove it before looking
          // there again. The native click checks below already do this and
          // wait for the compositor, so avoid a duplicate acquisition.
          const nativeCheck = (cfg.fastDecision && isInput(a)) || recheckTarget
          if (!nativeCheck && task.turn.watcher && (review || suffix || crossCheck)) {
            if (task.turn.preview) {
              this.host.clearPreview?.()
              await delay(40, signal)
              task.turn.preview = false
            }
            await task.turn.check(a)
            signal.throwIfAborted()
          }
          task.turn.stopWatching()
        }
      }
      // A spoken interruption also guards a task started from the keyboard.
      const guardVoice = !visibleOnly.has(a.name)
      const needsRevalidate = cfg.fastDecision && !task.local && !task.workflow && isInput(a)
      let announced = false
      for (;;) {
        if (guardVoice && this.voiceHold?.task === task) await this.waitForVoiceInput(task, signal)
        if (task.flow?.hold) await task.flow.wait(signal, true)
        signal.throwIfAborted()
        const epoch = task.voiceEpoch
        if (needsRevalidate) {
          if (axClick && (task.evidence == null || typeof this.host.revalidatePlan !== 'function')) {
            throw Error('缺少目标复检证据，已取消点击')
          }
          assertFocus()
          if (axClick) this.host.clearPreview?.()
          const current = await untilAbort(this.host.revalidatePlan(a, task, signal), signal)
          signal.throwIfAborted()
          if (!current) throw new StalePlan('revalidation')
        } else if ((axClick || a.name === 'drag') && task.local && typeof task.localVerify === 'function') {
          assertFocus()
          this.host.clearPreview?.()
          await untilAbort(task.localVerify(a, signal), signal)
          signal.throwIfAborted()
        } else if (recheckTarget) {
          if (axClick && (task.evidence == null || typeof this.host.recheck !== 'function')) {
            throw Error('缺少目标复检证据，已取消点击')
          }
          assertFocus()
          if (axClick) this.host.clearPreview?.()
          await untilAbort(this.host.recheck(task.evidence, a, signal, cfg.speed === 'fast' && !cfg.localOcr), signal)
          signal.throwIfAborted()
        }
        if (task.workflow?.stepMeta?.recheckFocus) {
          await untilAbort(task.workflow.stepMeta.recheckFocus(), signal)
          signal.throwIfAborted()
        }
        if (!announced) this.update('running', describe(a), { kind: a.name })
        announced = true
        signal.throwIfAborted()
        // A voice hold can begin and end during the final capture. Refresh
        // the evidence once it clears, even if no new command was submitted.
        if (task.flow?.hold) continue
        if (!guardVoice || (epoch === task.voiceEpoch && this.voiceHold?.task !== task)) break
      }
      assertFocus()
      if (inputReview?.verifyInput && a.name === 'type') {
        task.inputRecoveryAuth = {
          granted: true,
          taskId: String(task.recoveryTaskId ??= ++this.seq),
          approvalId: inputReview.approvalId,
        }
        const captureEpoch = task.voiceEpoch
        const capture = this.host.captureInputRecovery({ action: a, focus, authorization: task.inputRecoveryAuth, signal })
        await untilAbort(Promise.resolve(capture).then((result) => {
          if (result?.status !== 'captured') {
            if (!signal.aborted) task.inputRecoveryAuth = null
          } else if (signal.aborted || this.task !== task) {
            this.host.releaseInputRecovery?.(result.token)
          } else {
            task.inputRecoveryToken = result.token
          }
        }), signal)
        signal.throwIfAborted()
        if (captureEpoch !== task.voiceEpoch || this.voiceHold?.task === task)
          return this.takeOver('指令已变化，请检查后继续')
        assertFocus()
      }
      if (axClick && !resolveAxBinding(a, task.axContext)) throw new StalePlan('ax')
      if (startApproval && review) {
        this.#setApprovedFocus(focus)
        signal.throwIfAborted()
      }
      // A takeover can discard an unapproved plan. Count the batch only at its first dispatch.
      if (signature !== undefined) {
        task.repeatedBatch = task.previousBatch === signature
        task.previousBatch = signature
      }
      // Dequeue before dispatch so a partially delivered key or drag isn't replayed.
      task.recoveredVerified = false
      task.inputInFlight = !cfg.dryRun && isInput(a) ? a.name : null
      if (task.inputInFlight) {
        task.dispatchedAction = a
        task.dispatchedSettled = false
        task.dispatchedFocus = focus
      }
      const inputProgress = task.inputInFlight === 'type'
        ? { dispatched: 0, total: Array.from(a.text).length, uncertain: false, complete: false }
        : null
      task.inputProgress = inputProgress
      let progressOpen = true
      let reportInputProgress = inputProgress
        ? (update) => {
            if (!progressOpen || this.task !== task || task.inputProgress !== inputProgress) return
            if (Number.isInteger(update.dispatched) &&
                update.dispatched >= inputProgress.dispatched &&
                update.dispatched <= inputProgress.total) {
              inputProgress.dispatched = update.dispatched
            }
            if (update.uncertain) inputProgress.uncertain = true
            if (update.complete && inputProgress.dispatched === inputProgress.total)
              inputProgress.complete = true
          }
        : undefined
      // Desktop clicks can be interrupted while aiming. Other hosts may
      // dispatch immediately, so keep their conservative in-flight status.
      if (task.live && cfg.desktop && this.host.reportsMouseDown && clicks.has(task.inputInFlight)) {
        task.inputInFlight = null
        task.live.inputStarted = false
        reportInputProgress = ({ mouseDown }) => {
          if (!mouseDown || !progressOpen || this.task !== task) return
          task.inputInFlight = a.name
          task.live.inputStarted = true
        }
      } else if (task.live && task.inputInFlight) task.live.inputStarted = true
      task.pending.shift()
      let dispatchEpoch = task.voiceEpoch
      // The endpoint of the SAME utterance can land during pointer travel.
      // Only resume a still-identical issued clause after final ASR and a
      // new screen check. New speech, a revision or a second hold still vetoes.
      const issued = guardVoice && a.name === 'click' && task.flow?.issued
      const dispatch = guardVoice ? { controller: new AbortController(), owner: issued && task.flow } : null
      const beforePress = issued ? async () => {
        dispatch.owner = null
        const hold = this.voiceHold
        if (hold?.task !== task || hold.owner !== task.flow || task.flow.ended ||
            task.voiceEpoch !== (dispatchEpoch ?? 0) + 1) return
        const epoch = task.voiceEpoch
        await this.waitForVoiceInput(task, signal)
        const flow = task.flow
        if (flow.closed || !flow.ended || flow.issued !== issued || flow.units[flow.index]?.key !== issued.key ||
            epoch !== task.voiceEpoch) throw Error('指令已更改，已暂停操作')
        assertFocus()
        if (needsRevalidate) {
          if (!await untilAbort(this.host.revalidatePlan(a, task, signal), signal))
            throw Error('目标已变化，请重新下令')
        } else if (task.evidence && typeof this.host.recheck === 'function') {
          await untilAbort(this.host.recheck(task.evidence, a, signal, cfg.speed === 'fast' && !cfg.localOcr), signal)
        }
        signal.throwIfAborted()
        dispatchEpoch = epoch
      } : task.checkClick ? () => task.checkClick(signal) : undefined
      let verifyAx
      if (axClick) {
        const resolved = resolveAxBinding(a, task.axContext)
        if (!resolved) throw Error('无障碍目标绑定已失效')
        const { ctx, id, binding } = resolved
        const assertBinding = () => {
          if (this.task !== task || task.axContext !== ctx || !resolveAxBinding(a, ctx)) {
            throw Error('无障碍目标绑定已失效')
          }
        }
        const runHitTest = typeof this.host.hitTest === 'function' ? this.host.hitTest.bind(this.host) : null
        verifyAx = {
          binding,
          scope: ctx.scope,
          assertBinding,
          ...(runHitTest
            ? {
                hitTest(req, sig) {
                  assertBinding()
                  return runHitTest({ binding, ...req }, sig)
                },
              }
            : {}),
        }
      } else if (
        cfg.desktop &&
        (clicks.has(a.name) || a.name === 'drag') &&
        !protectedHit &&
        task.axContext?.protectedRects?.length > 0
      ) {
        const ctx = task.axContext
        verifyAx = {
          checkProtected: (pt) => ctx.hitsProtected(pt),
          checkProtectedDrag: (start, end) => ctx.hitsProtectedDrag(start, end),
        }
      }
      if (a.name === 'drag' && task.pointing) {
        if (protectedHit || !task.axContext?.active || typeof task.localVerify !== 'function')
          throw Error('无障碍目标绑定已失效')
        verifyAx = { ...verifyAx, verifyDrag: task.localVerify }
      }
      const stepRecord = task.activity.dispatch(a.name)
      const dispatchEntry = !cfg.dryRun && isInput(a) && task.progress
        ? task.progress.markDispatched(a, {
            focus,
            frameHash: task.frame,
            beforeOcrRows: task.latestOcrRows,
            generation: task.progress.generation,
          })
        : null
      if (a.name === 'wait') await delay(a.ms, signal)
      else if (cfg.dryRun && typeof this.host.perform !== 'function' && !visibleOnly.has(a.name)) {
        if (a.x != null && a.y != null) {
          this.host.previewAnnotation?.({
            name: 'mark',
            shape: 'box',
            x: a.x,
            y: a.y,
            width: 68,
            height: 36,
            color: 'blue',
            label: '预演：' + describe(a),
            preview: true,
          })
        }
        if (axClick) {
          task.axContext?.consume(a[axTarget].id)
          task.axContext = null
        }
      } else {
        task.dispatch = dispatch
        if (policyTicket) task.policyTicket = policyTicket
        try {
          await this.host.perform(
            a,
            cfg,
            dispatch ? AbortSignal.any([signal, dispatch.controller.signal]) : signal,
            (position, desktopFocus) => {
              // A new utterance can start during pointer travel or focus restore.
              // Never send a key or mouse-down on the preceding approval then.
              if (guardVoice && (dispatchEpoch !== task.voiceEpoch || this.voiceHold?.task === task))
                throw Error('指令未确认，已暂停操作')
              if (axClick) verifyAx.assertBinding()
              // A scroll sampled after the last hit test invalidates both drag endpoints.
              if (verifyAx?.verifyDrag && !task.axContext?.active) throw Error('无障碍目标绑定已失效')
              assertFocus(inputReview ? desktopFocus : undefined)
              task.assertTarget?.(position)
            },
            beforePress,
            verifyAx,
            reportInputProgress,
          )
          if (dispatchEntry) task.progress?.confirmDispatched?.(dispatchEntry, { verified: true })
        } catch (error) {
          if (dispatchEntry && (error?.dispatched || error?.name === 'TimeoutError' || error?.code === 'ETIMEDOUT')) {
            const pause = task.progress?.markDispatchedTimeout?.(dispatchEntry, { reason: 'timeout' })
            if (pause?.status === 'pause') return this.takeOver(pause.message)
          }
          if (!dispatch?.controller.signal.aborted || parent.aborted) throw error
          // A released hold still needs recovery if text may have reached the app.
          // Keep the pre-press failure when speech invalidated an old approval.
          if (this.voiceHold?.task !== task && !inputProgress?.dispatched && !inputProgress?.uncertain) throw error
        } finally {
          if (policyTicket) {
            if (task.policyTicket === policyTicket) task.policyTicket = null
            this.host.releasePolicyTicket?.(policyTicket)
          }
          if (task.dispatchedAction === a) task.dispatchedSettled = true
          if (task.interruptedInput?.action === a) {
            task.interruptedInput.settled = true
            task.interruptedInput.progress = inputProgress ? { ...inputProgress } : null
          }
          if (task.dispatch === dispatch) task.dispatch = null
          progressOpen = false
          if (axClick) {
            task.axContext?.consume(a[axTarget].id)
            task.axContext = null
          }
          if (task.localControlAction) {
            this.host.onControlNumberActionComplete?.()
            task.localVerify = null
            task.localNearProtected = false
            task.localControlAction = false
          }
        }
        if (dispatch?.controller.signal.aborted) {
          // Let the transcript pause or stop the task. A transient may unblock
          // a queued action, but never replay a partially delivered one.
          while (this.voiceHold?.task === task) await this.waitForVoiceInput(task, parent)
          parent.throwIfAborted()
          return this.takeOver('输入已中断，请确认后重新下令')
        }
      }
      signal.throwIfAborted()
      if (typeof task.activity.settleStep === 'function') {
        task.activity.settleStep(stepRecord, cfg.dryRun ? 'previewed' : 'executed')
      } else {
        stepRecord.outcome = cfg.dryRun ? 'previewed' : 'executed'
      }
      if (!cfg.dryRun && isInput(a)) {
        this.host.onActionDispatched?.({
          taskId: task.activity,
          taskVersion: task.revisions?.length ?? 0,
          action: a,
          dispatched: true,
        })
      }
      if (a.name === 'scroll' && !cfg.dryRun) {
        this.host.invalidateControlNumbers?.('scroll')
      }
      if (!task.local && task.inputInFlight) {
        // Only a dispatched input advances the comparison baseline.
        task.priorEvidence = task.evidence
        task.before = task.frame
        task.unchangedConsecutive = task.unchangedTurn ? (task.unchangedConsecutive ?? 0) + 1 : 0
        task.inputAt = performance.now()
        if (cfg.fastDecision) this.host.recordAction(a, task)
        // Clicking into an inactive window can legitimately change focus.
        // Confirm its contents before proposing any follow-up keystrokes.
        if (focusChanged(this.host, focus)) {
          this.#setApprovedFocus()
          task.verifiedTarget = null
          if (a.name === 'click' && task.pending.some(isInput)) task.pending = []
        } else if (a.name === 'click' && focus != null) {
          if (axClick && resolvedAx) {
            const label = String(resolvedAx.binding?.name || resolvedAx.candidate?.name || '').trim()
            const role = String(resolvedAx.binding?.role || resolvedAx.candidate?.role || '').trim()
            const subrole = String(resolvedAx.binding?.subrole || '').trim()
            task.verifiedTarget =
              !isSensitiveRole(role, subrole) && !isSensitiveLabel(label)
                ? { focus, role, subrole, label, editable: isEditableRole(role) || isEditableLabel(label) }
                : null
          } else if (a[observedLabel] || a[ocrTarget]) {
            const label = String(a[observedLabel] || a[ocrTarget] || '').trim()
            task.verifiedTarget =
              label && !isSensitiveLabel(label)
                ? { focus, role: '', subrole: '', label, editable: isEditableLabel(label) }
                : null
          } else {
            task.verifiedTarget = null
          }
        } else if (a.name === 'key' && focusShiftKeys.has(a.key)) {
          task.verifiedTarget = null
        }
      }
      task.validationFeedback = null
      if (focus != null) Object.defineProperty(a, actionFocus, { value: focus, enumerable: false, configurable: true })
      task.history.push(a)
      task.spentSteps = (task.spentSteps ?? 0) + 1
      if (task.workflow) {
        const wf = task.workflow
        const verifier = wf.verifyStep || this.host.verifyWorkflowStep
        const currentStep = wf.currentStep
        const stepMeta = wf.stepMeta
        if (!cfg.dryRun && typeof verifier === 'function' && currentStep) {
          const check = await untilAbort(
            verifier(currentStep, a, wf.index, { task, config: cfg, focus, meta: stepMeta }, signal),
            signal,
          )
          signal.throwIfAborted()
          if (!check?.ok) throw Error(check?.message || '未能确认步骤预期效果，已停止工作流重放')
          if (currentStep.expectedEffect && isInput(a)) {
            if (typeof task.activity.settleStep === 'function') task.activity.settleStep(stepRecord, 'verified')
            else stepRecord.outcome = 'verified'
          }
        }
        wf.index++
        wf.currentStep = null
        wf.currentControlLabel = ''
        wf.stepMeta = null
      } else if (!cfg.dryRun && !task.external && !task.live) {
        task.recordedSteps ??= []
        if (cfg.desktop) {
          const app = approvalContext.focusName
          if (task.recordingApp === undefined) task.recordingApp = app || null
          else if (task.recordingApp !== app) task.recordingApp = null
        }
        task.recordedSteps.push(buildRecordedStep(a, approvalContext, cfg, this.host))
      }
      // An interrupted verification must never make Resume repeat a dispatched input.
      task.inputInFlight = null
      task.inputProgress = null
      if (task.inputRecoveryToken != null) this.host.releaseInputRecovery?.(task.inputRecoveryToken)
      task.inputRecoveryToken = null
      task.inputRecoveryAuth = null
      task.dispatchedAction = null
      task.dispatchedFocus = null
      // Keep only risk flags across clicks, scrolling and cursor movement. A failed
      // or rejected action must never clear the pending draft or count as a send.
      if (explicitPolicy === 'turbo') {
        if (a.name === 'type') {
          task.previousSend = false
          const currentDraft = justTypedDraft(task.history, true)
          task.sensitiveDraft ||= isSensitiveDraftText(a.text) || isSensitiveDraftText(currentDraft)
          task.multilineDraft = hasMultilineText(currentDraft)
        } else if (a.name === 'key' && a.key === 'shift+enter') {
          task.multilineDraft = true
        } else if (isSendAction(a, approvalContext)) {
          task.voiceSendEligible = false
          task.previousSend = true
          task.sensitiveDraft = false
          task.multilineDraft = false
        }
      }
      if (task.live) {
        task.live.inputStarted = false
        task.live.executedActions = cfg.dryRun ? [] : task.history.slice()
      }
      // An explicit wait or panel move already settled the screen for the next observation.
      if (
        a.name !== 'wait' &&
        a.name !== 'movePanel' &&
        ((!task.local && !task.pending.length && !(task.adaptive && isInput(a))) ||
          task.pending[0]?.name === 'locate')
      ) {
        const simple = ['move', 'type', 'mark', 'clear'].includes(a.name)
        const fastClick = !task.local && a.name === 'click' && task.frame != null
        const settleMs = simple ? 72 : fastClick ? 80 : 160
        await delay(cfg.speed === 'fast' ? settleMs : 160, signal)
      }
    }
  }
}
