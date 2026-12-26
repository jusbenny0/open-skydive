import { cancelled, unfinished, voiceDraft, voiceLabel } from './voice-intent.mjs'

// A clause must fit the entire grammar. Arbitrary dictation, conditionals,
// quoted separators and an ambiguous "and" never open the input gate.
const boundary = /\s*[,，。.]?\s*(?:然后再?|接着|随后|(?:\band\s+)?\bthen\b)\s*[,，]?\s*/iu
// Punctuation left inside a clause can introduce a qualification or a
// different addressee ("click Help, John"). Wait for the complete utterance.
const uncertainContext = (parts) => parts.some((part) => /[,，:：]/u.test(part))
const unsafe =
  /[「」“”"‘’？?;；\p{C}]|(?:如果|要是|先别|除非|不要|不想|等等|取消|停止|别点|并非|撤回|暂时|等一下|别再|只有|是否|的话|别动|不是|我是说|说错了|讲错了)|\b(?:if|whether|unless|except|never|before|wait|without|not|don't|instead|actually|sorry|stop|cancel|until|maybe|ignore|or|i mean(?:t)?|make that|change (?:that|it) to)\b/iu
const nextVerb =
  /^(?:请|帮我|点击|单击|点一下|圈出|标注|向[上下]|往[上下]|选中|选择|切换|打开|输入|查找|查看|把|再|(?:please|click|circle|mark|scroll|select|switch|open|type|find|show|choose)\b)/i
const strip = (s) =>
  s
    .trim()
    .replace(/[。.!！]$/, '')
    .trim()
const normalized = (s) => strip(s).replace(/\s+/g, ' ').toLowerCase()
const changed = () => Error('指令已更改，请核对已执行的步骤')
const uncertain = () => Error('无法确认后续步骤，请重新下令')
const explicitCorrectionMarker =
  /(?:\bactually\b|\bcorrection\b|\bi mean(?:t)?\b|\bmake that\b|\bchange (?:that|it) to\b|(?:不对|说错了|讲错了)\s*[，,。.!！]?\s*(?:改成|改为|换成|换为)|(?:不对|说错了|讲错了)(?=[，,。.!！\s]|$|(?:请|帮我|点击|单击|点一下|圈出|标注|向[上下]|往[上下]|选中|选择|切换|打开|输入|查找|查看|把|再))|我是说)/iu
const bareCorrectionMarker = /(?:改成|改为|换成|换为)/iu
const reservation =
  /(?:没说|不要|不要了|不用了|不是|等我|先等|先不|还没|除非|假如|只要|等到|先停|再说|别|撤销|等会|不对|不想|当我|以后再|算了|没事了|忘了吧?)|\b(?:no|nope|only|when|once|after|provided|otherwise|but|pause|undo|hold on|never ?mind|forget it|scratch that|drop it|abort|(?:did|do|does|should|could|would|ca|wo)n['’]?t)\b/iu
const trailingCancel =
  /(?:^|[，,。.!！?？\s])(?:还是算了|算了吧?|不用了|不要了|没事了|当我没说|忘了吧?|不点了|不改了|别做了|不执行了|取消吧?|先取消|取消(?:这个|操作|任务)|停吧?|cancel(?: that| it)?|never ?mind|forget it|scratch that|drop it|abort|stop(?: it| that)?|do(?: not|n['’]?t) do (?:that|it)|no thanks)[。.!！?？\s]*$/iu
const declinedRepairTail =
  /^(?:no|nope|no thanks|not now|not yet|算了|算了吧|还是算了|不用了|不要了|没事了|忘了吧?|取消|停|停下|停止|先别|别点|别做了)[。.!！?？\s]*$/iu

function splitCorrection(text) {
  const explicit = text.split(explicitCorrectionMarker)
  if (explicit.length === 2) return explicit
  if (explicit.length > 2) return null
  const bare = text.split(bareCorrectionMarker)
  return bare.length === 2 ? bare : null
}

export function isCancelUtterance(text) {
  if (typeof text !== 'string') return false
  const phrase = text.normalize('NFC').trim()
  if (!phrase) return false
  if (cancelled(phrase) || trailingCancel.test(phrase)) return true
  const pieces = splitCorrection(phrase)
  if (pieces) {
    const tail = pieces[1].trim().replace(/^[，,。.!！:：\s]+/, '')
    if (tail && declinedRepairTail.test(tail)) return true
  }
  return false
}

export function vetoSpeech(text) {
  return unsafe.test(text) || bareCorrectionMarker.test(text) || reservation.test(text) || isCancelUtterance(text)
}

export function awaitingReplacement(text) {
  if (typeof text !== 'string') return false
  const phrase = strip(text)
  const pieces = splitCorrection(phrase)
  if (!pieces) return false
  const tail = pieces[1]
    .trim()
    .replace(/^[，,。.!！]\s*/, '')
    .replace(/\s+instead[.!]?$/i, '')
  if (isCancelUtterance(phrase) || vetoSpeech(tail) || (tail && !unfinished(tail))) return false
  return !!amendSpeech(phrase).pending
}

// Check selection labels with the same restrictions as click labels. Keep the
// spoken verb for the planner without adding new speculative click commands.
function repairUnit(text) {
  const goal = strip(text)
  const unit = voiceUnit(goal.replace(/^(?:select |选择|选中)/i, 'click '))
  if (unit) return { goal, gesture: unit.gesture }
  // A Chinese theme command ("把配色改成日落") uses 改成/换成 as its own verb,
  // not as a mid-clause repair marker. Allow it when no other veto cues exist.
  if (goal && !unsafe.test(goal) && !reservation.test(goal) && !cancelled(goal)) {
    const intent = voiceLabel(goal)
    if (intent?.desired) return { goal, gesture: intent.gesture }
  }
  return null
}

// A self-repair only replaces the last explicit operation, never an already
// applied prefix. Keep unfamiliar free-form requests with the normal planner.
export function amendSpeech(text) {
  if (typeof text !== 'string' || text.length > 480 || isCancelUtterance(text)) return { text }
  const pieces = splitCorrection(text)
  if (!pieces) return { text }
  const base = pieces[0]
    .trim()
    .replace(/(?:\.{3}|[，,。.!！…])$/, '')
    .trim()
  const suffix = pieces[1]
    .trim()
    .replace(/^[，,。.!！]\s*/, '')
    .replace(/\s+instead[.!]?$/i, '')
  const parts = base.split(boundary)
  const previous = repairUnit(parts.at(-1))
  if (!previous || parts.length > 8 || unsafe.test(base) || parts.slice(0, -1).some((p) => !voiceUnit(p)))
    return { text }
  let replacement = repairUnit(suffix)
  // A short label can inherit the last verb, but a new instruction cannot.
  if (!replacement && /^[a-z\p{Script=Han}]+$/iu.test(strip(suffix)) &&
      !nextVerb.test(suffix) && !consequential.test(suffix)) {
    const verb = previous.goal.match(
      /^(?:click (?:on )?|select |点击|单击|点一下|选择|选中|(?:(?:把|将)?(?:海报|(?:海报的?)?(?:主题|配色|颜色|底色|背景色?)))?(?:切换到|切换成|切换为|换成|改为|改成|设置为|设为|选用|选择|选中|用)\s*)/i,
    )?.[0]
    if (verb) replacement = repairUnit(verb + suffix)
  }
  if (!replacement || replacement.gesture !== previous.gesture) return { text, pending: true, base }
  parts[parts.length - 1] = replacement.goal
  return { text: parts.join(/[\p{Script=Han}]/u.test(text) ? '，然后' : ' then '), revised: true }
}

export function voiceUnit(text) {
  const goal = strip(text)
  if (!goal || vetoSpeech(goal)) return null
  const wheel =
    /^(?:(?:please )?scroll (up|down)|(?:请)?(?:向|往)(上|下)(?:滚动|滚|翻)(?:一页|一点)?)$/i.exec(goal)
  if (wheel)
    return {
      goal,
      key: normalized(goal),
      gesture: 'scroll',
      dy: /^(up|上)$/i.test(wheel[1] || wheel[2]) ? -460 : 460,
    }
  const intent = voiceLabel(goal)
  if (!intent || ['reset', 'title'].includes(intent.target)) return null
  return { ...intent, goal }
}

export function splitSpeech(text) {
  if (typeof text !== 'string' || !text.trim() || text.length > 480 || vetoSpeech(text)) return null
  const parts = text.trim().split(boundary)
  if (parts.length < 2 || parts.length > 8 || parts.some((p) => !p.trim())) return null
  const units = parts.map(voiceUnit)
  const last = parts.at(-1)
  if (!units.at(-1) && !nextVerb.test(last)) return null
  if (units.slice(0, -1).some((u) => !u)) return null
  // Leave an open-ended final clause to the normal same-model planner.
  if (!units.at(-1)) units[units.length - 1] = { key: normalized(last), goal: last, gesture: 'other' }
  return units
}

// Keep confirmations and state changes on the full-context planner.
const consequential =
  /\b(?:yes|ok|accept|agree|continue|discard|destroy|empty|trash|erase|overwrite|replace|save|apply|grant|enable|disable|start|run|uninstall|disconnect|exit|purchase|order|cancel|proceed|allow|deny|reject|block|sign|archive)\b|同意|确认|继续|丢弃|放弃|销毁|清空|回收站|覆盖|替换|保存|应用更改|允许|拒绝|授权|启用|禁用|取消|执行|归档|购买|退出/iu

// Only fully parsed, literal click requests can use frame-local control IDs.
// Keep open-ended tails, edits, goals and mixed gestures on the full planner.
export function literalClicks(task) {
  const { config, goal, history } = task
  if (task.voice || task.flow || typeof goal !== 'string' || !config.desktop || !config.fastDecision ||
      config.speed !== 'fast' || config.modelSlot !== 'deepseek' || config.guide || config.instructions ||
      config.quick === false || history.some(a => a.name !== 'click')) return
  const units = splitSpeech(goal) ?? [voiceUnit(goal)]
  if (history.length > units.length || units.some(unit =>
      unit?.gesture !== 'click' || unit.desired || !unit.label || consequential.test(unit.label) ||
      /(?: icon|图标)$/i.test(unit.label))) return
  return units
}

export function supportsFlow(cfg) {
  return (
    cfg.incremental &&
    cfg.speed === 'fast' &&
    !cfg.instructions &&
    !cfg.verifyGoal &&
    cfg.mode === 'vision' &&
    !cfg.textOnly &&
    !cfg.localOcr
  )
}

// One utterance owns one Session and one monotonically advancing history.
// This object schedules work. Only Session can approve or dispatch it.
export class VoiceFlow {
  index = 0
  units = []
  completed = []
  ready = 0
  closed = false
  started = false
  ended = false
  constructor({ config, start, stop, stage, focus, canLocate, prepare, prime, timing }) {
    Object.assign(this, { config, start, stop, stage, focus, canLocate, prepare, prime, timing })
    this.origin = this.#readFocus()
  }

  #readFocus() {
    try {
      const id = this.focus()
      if (Number.isFinite(id) || (typeof id === 'string' && id.trim())) return id
    } catch {
      // A foreground window can disappear between two ASR packets.
    }
  }

  #sameFocus() {
    // Two failed reads cannot establish that the window stayed the same.
    return this.origin !== undefined && this.#readFocus() === this.origin
  }

  // An early unit can look like a whole command until its suffix arrives.
  // Only a finalized, standalone click qualifies for local completion.
  get confirmedSingle() {
    return !!(this.ended && this.finalText && this.sequence === false && !this.started && !this.closed)
  }

  // Only extend a recognized repair, never an arbitrary dictated suffix.
  awaitingReplacement(text) {
    return !this.closed && !this.ended && awaitingReplacement(text)
  }

  canStart(unit) {
    if (!unit || (this.config.guide && unit.gesture !== 'mark')) return false
    // A partial addressee decision may only lead to a human-reviewed click.
    // This applies to every prefix step, including a growing middle clause.
    if (this.config.fastDecision && (!this.config.desktop || unit.gesture !== 'click')) return false
    if (!this.config.desktop) return !!unit.target && ['click', 'mark'].includes(unit.gesture)
    if (unit.gesture === 'scroll') return this.config.quick !== false
    // The step has a full boundary and a following verb by this point.
    // Unfamiliar labels require either fresh visual localization or an
    // explicitly enabled native route and manual approval of the target.
    return (
      ['mark', 'click'].includes(unit.gesture) &&
      !!(
        voiceDraft(unit.goal) ||
        (this.config.prelocate && this.canLocate?.(unit)) ||
        (this.config.continuous && unit.label && unit.gesture === 'click')
      )
    )
  }

  notify() {
    this.wake?.()
    this.wake = null
  }

  // Keep a decision alive as the recognizer extends the second clause.
  // Any change of the first instruction or a restriction invalidates it.
  decisionPrefix(text) {
    if (!this.config.desktop || this.started || this.closed || text.length > 480 || vetoSpeech(text)) return
    const parts = text.split(boundary)
    if (parts.length < 2 || parts.length > 8 || uncertainContext(parts)) return
    const first = voiceUnit(parts[0])
    if (first?.gesture === 'click' && this.canStart(first)) return first.goal
  }

  // A driver ACK alone cannot unlock another lookup. Wait for the
  // post-click observation, even if the user spoke several steps ahead.
  observed(after, signal) {
    if (!this.index || !Number.isFinite(after) || this.closed || this.ended || signal.aborted) return
    this.observation = { after, signal }
    this.previewClause(this.partial)
  }

  discardLookup() {
    this.lookup?.controller.abort()
    this.lookup = null
  }

  // One read-only request per step. Never queue inputs or inherit the
  // previous step's evidence, even when two labels are identical.
  previewClause(text) {
    if (this.config.axTree || !this.prepare || this.issued || this.planning) return
    const index = this.index
    if (index && (!this.observation || this.observation.signal.aborted)) return this.discardLookup()
    if (typeof text !== 'string' || text.length > 480 || vetoSpeech(text) || this.hold)
      return this.discardLookup()
    const parts = text.split(boundary)
    if (parts.length > 8 || !this.completed.every((u, i) => voiceUnit(parts[i] || '')?.key === u.key))
      return this.discardLookup()
    const unit = parts[index] && voiceUnit(parts[index])
    const sealed = parts.length > index + 1
    if (this.lookup && (!sealed || this.lookup.key !== unit?.key)) this.discardLookup()
    // An existing lookup must also retire when focus moves, even if
    // this step has already spent its one speculative request.
    if (!this.#sameFocus()) return this.discardLookup()
    if (this.attempted === index || this.ready > index || unit?.gesture !== 'click' || !this.canStart(unit))
      return
    if (!sealed) {
      if (index && this.primed !== index) {
        this.primed = index
        this.prime?.(this.observation.after)
      }
      return
    }
    this.attempted = index
    const controller = new AbortController()
    const start = performance.now()
    const signal = index ? AbortSignal.any([controller.signal, this.observation.signal]) : controller.signal
    const entry = { index, controller, signal, start, key: unit.key }
    this.lookup = entry
    const attach = (work) => {
      if (this.lookup !== entry) return
      if (!work || signal.aborted) return this.discardLookup()
      Object.assign(entry, work)
    }
    try {
      const work = this.prepare(unit, signal, this.observation?.after)
      if (work?.then) work.then(attach, () => attach(null))
      else attach(work)
    } catch {
      this.discardLookup()
    }
  }

  claim(unit, hash) {
    const found = this.lookup
    if (!found) return
    if (
      found.index !== this.index ||
      found.signal.aborted ||
      found.key !== unit.key ||
      !found.hash ||
      found.hash !== hash ||
      performance.now() - found.start > 2200 ||
      !this.#sameFocus()
    ) {
      return this.discardLookup()
    }
    this.lookup = null
    this.inflight = found.controller
    return found
  }

  // The visible control changed before dispatch. Keep the spoken units and
  // acknowledged prefix, discarding only the unexecuted proposal and reads.
  discardProposal() {
    this.discardLookup()
    this.inflight?.abort()
    this.inflight = null
    this.issued = null
    this.expected = null
    this.planning = null
    this.observation = null
  }

  cancel() {
    this.discardLookup()
    this.partial = undefined
    this.observation = null
    this.inflight?.abort()
    this.inflight = null
    this.closed = true
    clearTimeout(this.timer)
    this.notify()
  }

  reject() {
    if (this.closed) return
    this.cancel()
    if (this.started) this.stop()
  }

  matches(units) {
    const current = this.issued ?? this.planning
    return (
      this.completed.every((u, i) => units?.[i]?.key === u.key) &&
      (!current || units?.[this.index]?.key === current.key)
    )
  }

  freeze({ discardLookup = false } = {}) {
    clearTimeout(this.timer)
    if (discardLookup) {
      this.discardLookup()
      this.partial = undefined
    }
    this.key = undefined
    this.ready = this.index
    this.stable = undefined
  }

  update(text) {
    if (this.closed || this.ended) return
    this.partial = text
    if (isCancelUtterance(text)) return this.reject()
    if (this.config.fastDecision && uncertainContext(text.split(boundary))) {
      this.freeze({ discardLookup: true })
      if (this.started) this.hold = true
      return
    }
    this.previewClause(text)
    const edit = amendSpeech(text)
    if (edit.pending && !cancelled(text) && !vetoSpeech(splitCorrection(text)?.[1] || '')) {
      const prior = splitSpeech(edit.base)
      if (!this.matches(prior)) return this.reject()
      if (this.issued || this.planning) {
        // A slow lookup for the first clause can overlap a repair to
        // the last one. Keep the gate closed until final recognition
        // confirms both the repair and the identical earlier action.
        if (!this.config.fastDecision || !prior || this.index >= prior.length - 1)
          return this.reject()
        this.awaitRepair = true
        this.hold = true
      }
      this.freeze()
      this.stage('revising')
      return
    }
    if (this.awaitRepair) {
      // A partial "but[ton]" may temporarily make the suffix invalid.
      // No input can resume before finalize validates the entire request.
      if (cancelled(text) || !this.matches(edit.text.split(boundary).map(voiceUnit)))
        return this.reject()
      return
    }
    text = edit.text
    // A recognizer may split “button” at “but”. Suspend an in-flight
    // decision until the next packet disambiguates it. A real restriction,
    // changed prefix or ambiguous endpoint must still cancel the request.
    if (this.started && / but$/i.test(text)) {
      // A correction can itself end in the partial word "but[ton]".
      // Check the amended prefix before deciding that the goal changed.
      const preceding = splitSpeech(amendSpeech(text.slice(0, -4)).text)
      if (preceding && this.matches(preceding)) {
        if (!this.issued && !this.planning) return this.freeze()
        this.hold = true
        return
      }
    }
    if (this.hold) {
      this.hold = false
      this.notify()
    }
    // ASR often emits "then", "then c", "then click" over three
    // packets. Do not interpret the trailing partial as a revision to
    // an already sealed prefix, or as permission for the next step.
    const units = splitSpeech(text)
    if (!units && !vetoSpeech(text) && this.started) {
      const parts = text.split(boundary)
      if (parts.length >= 2 && parts.length <= 8 && this.matches(parts.map(voiceUnit))) {
        const kept = parts.slice(0, -1).map(voiceUnit)
        if (this.key && this.units.slice(0, -1).every((unit, i) => unit.key === kept[i]?.key)) return
        this.freeze()
        return
      }
    }
    if (!this.matches(units)) return this.reject()
    const prefix = []
    if (units)
      for (const u of units.slice(0, -1)) {
        if (!this.canStart(u)) break
        prefix.push(u.key)
      }
    const key = JSON.stringify(prefix)
    this.units = units ?? []
    if (key === this.key) return
    this.key = key
    clearTimeout(this.timer)
    let common = 0
    while (common < this.ready && prefix[common] === this.stable?.[common]) common++
    this.ready = common
    if (prefix.length <= common) return
    this.timer = setTimeout(() => {
      if (this.closed || this.ended || key !== this.key) return
      if (!this.#sameFocus()) return this.reject()
      this.ready = prefix.length
      this.stable = prefix
      this.notify()
      if (!this.started) {
        this.started = true
        this.start(this.units[0].goal)
      }
    }, 140)
  }

  finish(text) {
    clearTimeout(this.timer)
    if (this.closed) return
    this.ended = true
    this.hold = false
    this.partial = undefined
    if (this.lookup && splitSpeech(text)?.[this.index]?.key !== this.lookup.key) this.discardLookup()
    if (!this.index && !this.issued && !this.#sameFocus()) {
      this.reject()
      if (!this.started) this.stop()
      return
    }
    try {
      this.finalize(text)
    } catch {
      this.reject()
      if (!this.started) this.stop()
      return
    }
    this.notify()
  }

  finalize(text) {
    if (this.closed || isCancelUtterance(text)) throw changed()
    const edit = amendSpeech(text)
    if (edit.pending || (this.awaitRepair && !edit.revised)) throw changed()
    if (edit.revised) {
      this.stage('revising')
      text = edit.text
    }
    const units = splitSpeech(text)
    if (!this.matches(units)) throw changed()
    if (
      units &&
      !unfinished(text) &&
      !this.config.guide &&
      units.every((u, i) =>
        u.gesture === 'other'
          ? i === units.length - 1
          : u.gesture === 'scroll'
            ? this.config.desktop && this.config.quick !== false
            : this.config.desktop || u.target,
      )
    ) {
      this.units = units
      this.ready = units.length
      this.sequence = true
    } else if (this.started) {
      if (!units || unfinished(text) || (this.config.guide && units.some((u) => u.gesture !== 'mark')))
        throw changed()
      this.units = units
      this.ready = units.length
      this.sequence = true
    } else {
      this.units = []
      this.ready = 0
      this.sequence = false
    }
    this.finalText = text
  }

  async wait(signal, dispatch = false) {
    while (!this.closed && !this.ended && (this.hold || (!dispatch && this.index >= this.ready))) {
      signal.throwIfAborted()
      this.stage('following')
      await new Promise((resolve, reject) => {
        const abort = () => {
          this.wake = null
          reject(signal.reason)
        }
        this.wake = () => {
          signal.removeEventListener('abort', abort)
          resolve()
        }
        signal.addEventListener('abort', abort, { once: true })
      })
    }
    signal.throwIfAborted()
    if (this.closed) throw changed()
    if (dispatch) return
    if (this.index === 0 && !this.#sameFocus()) throw changed()
    if (!this.ended) {
      this.planning = this.units[this.index]
      if (!this.planning || !this.#sameFocus()) throw changed()
    }
    if (this.lookup) this.timing?.('clauseLead', this.lookup.start)
  }

  async issueWhenReady(unit, actions, signal, controls) {
    // A lookup can finish after the ASR endpoint froze the prefix but
    // before the final decision. Never turn this short hold into a failure
    // or release an action for a clause that has subsequently changed.
    if (this.hold || (!this.ended && this.index >= this.ready)) await this.wait(signal)
    signal.throwIfAborted()
    if (this.planning && !this.#sameFocus()) throw changed()
    return this.issue(unit, actions, controls)
  }

  issue(unit, actions, controls) {
    if (
      this.closed ||
      this.issued ||
      this.index >= this.ready ||
      this.units[this.index]?.key !== unit.key ||
      (this.planning && this.planning.key !== unit.key)
    )
      throw changed()
    const [first, ...rest] = actions
    if (!first || first.name !== unit.gesture || rest.length > 1 || rest.some((a) => a.name !== 'done'))
      throw uncertain()
    const click = first.name === 'click'
    if (this.config.desktop && click) first.review ||= 'Voice · ' + unit.label
    this.issued = unit
    this.planning = null
    if (controls && click)
      this.expected = unit.target === 'star' ? { favorite: !controls.favorite } : { selected: unit.target }
    return [first]
  }

  acknowledge(last, controls) {
    if (!this.issued) return
    if (
      last?.name !== this.issued.gesture ||
      (this.expected && !Object.entries(this.expected).every(([k, v]) => controls?.[k] === v))
    )
      throw Error('未能确认目标变化，请检查屏幕')
    this.expected = null
    this.completed.push(this.issued)
    this.discardLookup()
    this.observation = null
    this.inflight = null
    this.index++
    this.issued = null
  }
}
