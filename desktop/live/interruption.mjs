import { goalCorrection, newTask } from '../../src/session.mjs'
import { questionKind } from '../../src/paused-questions.mjs'
import { isSensitiveLabel } from '../../src/safety-floor.mjs'
import { containsSecretOrSensitive } from '../../src/workflows.mjs'
import { localControl, voiceLabel } from '../voice-intent.mjs'
import { isIndefiniteTarget, LiveFollowUpGuard } from './follow-up.mjs'
import { isLiveInput } from './tools.mjs'

export const CONTINUATION_POLICY =
  ' After interruption wait for explicit continuation. Use a new frame and call ID. ' +
  'For the goal repeat the user’s request or latest corrected target. Never repeat a completed or uncertain input.'

export const continuation = /^(?:(?:please\s+)?(?:continue|resume)|请?(?:继续(?:执行|操作)?|接着做))[.!。！]?$/i

function summary(text) {
  if (isSensitiveLabel(text) || containsSecretOrSensitive(text)) return '[redacted]'
  if (/\b(?:type|write|enter)\s|输入|写入/i.test(text)) return '[redacted]'
  return text.replace(/\s+/g, ' ').trim().slice(0, 200)
}

// Match the requested label, not a substring ("Active" vs "Inactive").
// Coordinates and the actual control still need review on the new frame.
export function target(text) {
  return text.trim().toLowerCase().replace(/[.!。！]+$/, '')
    .replace(/^(?:(?:use|choose|select|pick|click)\s+|点击|选择|[改换][成为用])/, '')
    .replace(/\s+instead$/, '').replace(/^["“]|["”]$/g, '').trim()
}

// Validate the same selection whether "Continue" arrives separately or not.
// Undefined is an unrelated request. An empty edit retires the old target.
function selectionRevision(text) {
  if (text.length > 200) return ''
  const change = /^(?:switch|change)\s/i.test(text) ? goalCorrection(text) : undefined
  const edit = (change ?? text).replace(/[.!。！]$/, '').trim()
  const selection = /^(?:use|choose|select|pick|click)\s+(.+?)\s+instead\b/i.exec(edit)
  const raw = change !== undefined ? edit : selection?.[1] ?? /^[改换][成为用](.*)$/.exec(edit)?.[1]
  if (raw === undefined) return
  if (selection && selection[0] !== edit) return ''
  const label = raw.trim().replace(/^"([^"]+)"$|^“([^”]+)”$/, '$1$2').trim()
  if (!label || questionKind(text) || questionKind(label) || localControl(label)) return ''
  if (continuation.test(label) || /\bcontinue\b/i.test(label)) return ''
  if (isIndefiniteTarget(label) || /^(?:something else|other one|none|随便|随意|其它|其他)$/i.test(label)) return ''
  const click = 'Click ' + label
  // A stripped prefix or suffix can hide a control word ("the Continue button").
  if (voiceLabel(click)?.label !== label || !explicitRequest(click)) return ''
  const revision = summary(change ?? text)
  return target(revision) === label.toLowerCase() ? revision : ''
}

function explicitRequest(text) {
  const guard = new LiveFollowUpGuard()
  guard.waitForInput()
  guard.transcript(text)
  return !guard.readOnly
}

// The panel provides text only. Never accept proposed actions, frame IDs,
// approval settings or a previous goal from the renderer.
export function panelRevision(options) {
  if (options?.revision === undefined) return ''
  const text = typeof options.revision === 'string' ? options.revision.trim() : ''
  if (!text || text.length > 200 || summary(text) === '[redacted]' || !explicitRequest(text))
    throw Error('请重新说明要执行的操作和目标')
  return text
}

// Keep a description of the request, never the live entry, frame or approval.
// One spoken request may produce several single-interaction tool calls.
export class LiveGoal {
  #panelResume = null
  #selectionOnly = false

  constructor() {
    this.clear()
  }

  get resuming() {
    return this.#panelResume !== null || this.readyToContinue
  }

  cancelResume() {
    const wasReady = this.readyToContinue
    this.#panelResume = null
    this.readyToContinue = false
    return wasReady
  }

  #revise(text, selectionOnly = false) {
    this.revision = text
    this.#selectionOnly = selectionOnly
  }

  clear() {
    this.goal = ''
    this.effects = []
    this.uncertain = false
    this.wasSpeaking = false
    this.pendingAction = null
    this.paused = false
    this.pendingSpeech = null
    this.turnEnded = false
    // null keeps the original goal. An empty correction needs a replacement.
    this.#revise(null)
    this.scope = null
    this.cancelResume()
    this.completed = false
    this.awaitingSpeech = false
    this.confirmedTarget = null
  }

  hear(text, handlers, { final = false } = {}) {
    text = text.trim()
    if (this.paused) {
      this.readyToContinue = false
      const replacement = newTask.exec(text)
      if (replacement && explicitRequest(replacement[1])) {
        this.clear()
        this.goal = summary(replacement[1])
        return true
      }
      if (!continuation.test(text)) {
        const parts = /^([^,.!?，。！？;；]+)([,.!?，。！？;；])\s*(.+)$/.exec(text)
        const correction = selectionRevision(parts ? parts[1].trim() : text)
        if (correction === undefined) {
          const edit = goalCorrection(text)
          const selection = (edit ?? text).replace(/^(?:等一下|等等|慢着)[\s,，.。!！:：…]*/, '')
          if (/^[改换][成为用]/.test(selection)) this.#revise(selectionRevision(selection) ?? '', true)
          else if (edit !== undefined && !questionKind(edit)) this.#revise(summary(edit))
          return false
        }
        const resume = parts && !/[?？]/.test(parts[2]) && continuation.test(parts[3])
        this.#revise(parts && !resume ? '' : correction, true)
        // An unmarked Gemini fragment may still end in a question.
        if (!correction || !resume || !final) return false
      }
      if (this.uncertain) {
        handlers.onError?.('上次输入结果不确定，请先核对，再下达新指令')
        return false
      }
      const expected = this.revision ?? this.goal
      if (!expected || expected === '[redacted]') {
        handlers.onError?.(expected ? '已隐藏上次输入内容，请重新说明目标' : '请重新说明目标')
        return false
      }
      if (this.confirmedTarget === target(expected)) return false
      this.readyToContinue = true
      return true
    }
    if (this.completed) this.clear()
    // Transcription can finish after the tool, even during playback. It
    // must not restore a masked payload or erase that turn's dispatches.
    if (this.goal !== '[redacted]') this.goal = summary(text)
  }

  // A single continuation can authorize at most one new proposal. Never
  // carry the original actions or consent across this boundary.
  accept(entry) {
    if (this.completed) return false
    if (!this.paused) return true
    const frame = entry.frameContext
    if (!this.readyToContinue || !frame.reliable) return false
    if (this.scope && (frame.displayId !== this.scope.displayId ||
        frame.regionKey !== this.scope.regionKey || frame.focusToken !== this.scope.focusToken)) return false
    const expected = this.revision ?? this.goal
    const label = target(expected)
    if (!label || label === '[redacted]' || target(entry.goal) !== label) return false
    if (this.#selectionOnly) {
      const [click, ...rest] = entry.actions
      if (click?.name !== 'click' || click.messageReview || rest.some(a => a.name !== 'done')) return false
    }
    if (entry.actions.some((a) => a.name === 'type' && a.text.trim().toLowerCase() !== label))
      return false
    this.readyToContinue = false
    entry.continuation = true
    return true
  }

  propose(entry) {
    this.goal ||= summary(entry.goal)
    // The transcript or step description can repeat the entire payload.
    if (entry.actions.some((a) => a.name === 'type')) this.goal = '[redacted]'
    if (entry.actions.some((a) => a.messageReview) && !/^(?:send(?: (?:reply|message))?|发送|发送回复)[.!。！]?$/i.test(this.goal))
      this.goal = '[redacted]'
  }

  record(entry, outcome) {
    const inputs = entry.actions.filter(isLiveInput)
    const dispatched = (outcome?.executedActions ?? entry.executedActions).filter(isLiveInput).length
    const verified = outcome?.verified === true && outcome.executed && !outcome.uncertain
    const confirmedCount = !verified ? 0 : outcome.status === 'executed' ? inputs.length : dispatched
    // A dispatched prefix is not proof that the target changed. A later input
    // may still be in flight and will not yet appear in executedActions.
    const inFlight = entry.inputStarted || (!dispatched && (outcome?.uncertain || outcome?.executed))
    const attempted = outcome?.dryRun ? 0 : dispatched + (inFlight ? 1 : 0)
    for (const [i, action] of inputs.entries()) {
      const status = i < confirmedCount ? 'confirmed' : i < attempted ? 'uncertain' : 'cancelled'
      // Retain the safety decision even after the bounded effect log rolls over.
      if (status === 'uncertain') this.uncertain = true
      this.effects.push({ name: action.name, status })
    }
    this.effects = this.effects.slice(-8)
    // A verified interaction (e.g. opening a menu) may only be an intermediate step.
    if (inputs.length && confirmedCount === inputs.length) {
      this.confirmedTarget = this.goal === '[redacted]' ? null : target(summary(entry.goal))
      if (!entry.continuation) return
      if (this.revision) this.goal = this.revision
      this.#revise(null)
      this.paused = false
      this.completed = true
    }
  }

  pause(frame, wasSpeaking, entry) {
    this.wasSpeaking = Boolean(wasSpeaking || (this.paused && this.wasSpeaking))
    const action = entry?.actions.find(isLiveInput)
    this.pendingAction = action ? (action.messageReview ? 'send' : action.name) : null
    this.pendingSpeech = null
    this.cancelResume()
    if (!this.goal) return
    this.awaitingSpeech = true
    if (!this.paused && frame) {
      const { displayId, regionKey, focusToken } = frame
      this.scope = { displayId, regionKey, focusToken }
    }
    this.paused = true
    this.completed = false
  }

  pausedState() {
    if (!this.paused || this.readyToContinue) return null
    const label = this.revision ?? this.goal
    return {
      active: true,
      reason: this.uncertain ? 'interrupted_in_flight' : 'interrupted',
      goal: label === '[redacted]' ? '' : label,
      pendingAction: this.pendingAction,
      wasSpeaking: this.wasSpeaking,
      uncertain: this.uncertain,
      unclearIntent: !label || label === '[redacted]',
    }
  }

  async continueFromPanel(live, options, send) {
    if (!this.paused || this.readyToContinue || live.pendingCalls.size || !live.screenSharing || !live.ready)
      throw Error('没有可继续的暂停任务')
    if (this.uncertain) throw Error('上次输入结果不确定，请先核对，再下达新指令')
    const revision = panelRevision(options)
    live.interrupt('continue')
    const { sessionId, turnId } = live
    // A whole utterance can start and finish while the screenshot is pending.
    // Even when no transcript is left in flight, that speech supersedes the panel.
    const resume = Symbol('panel resume')
    this.#panelResume = resume
    try {
      await live.handlers.onFreshFrame?.()
      if (this.#panelResume !== resume || !live.ready || !live.screenSharing ||
          live.sessionId !== sessionId || live.turnId !== turnId || !live.frameContext?.reliable ||
          !this.paused || live.pendingCalls.size || this.pendingSpeech)
        throw Error('画面或任务已变化，请重新下令')
    } finally {
      if (this.#panelResume === resume) this.#panelResume = null
    }
    if (revision) this.#revise(revision)
    if (!this.hear('Continue', live.handlers)) throw Error('无法继续，请重新说明目标')
    this.awaitingSpeech = false
    if (!send(revision || 'Continue')) {
      this.readyToContinue = false
      throw Error('实时语音连接已断开')
    }
  }

  snapshot() {
    if (!this.paused) return
    return {
      goal: this.goal,
      ...(this.revision && { revision: this.revision }),
      effects: this.effects.map((effect) => ({ ...effect })),
    }
  }
}
