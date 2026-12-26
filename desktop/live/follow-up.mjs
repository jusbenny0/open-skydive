import { createHash } from 'node:crypto'
import { parseCorrectionWithContinue } from '../../src/follow-up.mjs'
import { expectsLabel, planLocal, shortcut } from '../../src/local.mjs'
import { changeIntent, hasQuestionEnding, questionKind, requestClauses } from '../../src/paused-questions.mjs'
import { vetoSpeech } from '../voice-flow.mjs'
import { unfinished, voiceIntent, voiceLabel, voicePreview } from '../voice-intent.mjs'

// Live also accepts goals outside the offline grammar ("Use Active instead").
// Require an operation and an object, not just a label from the old request.
const goalVerbs = new Set([
  'use', 'choose', 'select', 'pick', 'switch', 'change', 'set', 'turn', 'open', 'close',
  'drag', 'move', 'search', 'find', 'tap', 'send', 'go', 'create',
])
const goalVerbsZh = ['点击', '点一下', '单击', '双击', '选择', '选中', '选', '切换到', '打开', '关闭', '拖动', '移动', '搜索', '查找', '保存']
const auxiliaries = new Set(['was', 'were', 'is', 'has', 'had'])
const questionAuxiliaries = new Set([...auxiliaries, 'do', 'does', 'did', 'are', 'can', 'could', 'will', 'would', 'have'])
const subjects = new Set(['i', 'you', 'it', 'we', 'they', 'this', 'that'])
const questionWords = new Set(['what', 'which', 'who', 'whose', 'whether'])
const indefiniteTargets = new Set(['any', 'anything', 'anywhere', 'everything', 'nothing', 'something', 'now', 'yet', 'again'])

export function isIndefiniteTarget(label) {
  return indefiniteTargets.has(label.toLowerCase())
}

function explicitRequest(command) {
  if (unfinished(command) || /\b(?:the|a|an|and|to|for|or)$|切换到$/i.test(command)) return false
  // For a text field the value itself can be a complete sentence. In a
  // report, the aspect marker follows the verb before the value.
  const field = /^(?:在.+?框)?输入(.*)$/.exec(command)
  if (field) return Boolean(field[1].trim()) && !/^\s*[了过]/.test(field[1])
  if (command === '保存') return true
  const operation = goalVerbsZh.find((v) => command.startsWith(v))
  if (operation) {
    const target = command.slice(operation.length).trim()
    if (!target || /^(?:了|过|好了|的是)/.test(target)) return false
    // Unquoted first-person button text can itself end in 了.
    return !target.endsWith('了') || (expectsLabel(operation) && target.startsWith('我'))
  }
  if (/^(?:把|将).+(?:切换到|保存|关闭|关掉)|^用.+代替/.test(command)) return !command.endsWith('了')
  // Reports like "Save was clicked" can start with the same words as
  // instructions. Do not interpret dictated text as a report.
  const [verb, object, predicate] = command.toLowerCase().split(' ', 3)
  if (verb !== 'type' && verb !== 'search' && (auxiliaries.has(object) || auxiliaries.has(predicate))) return false
  if (verb === 'save') return true
  if (goalVerbs.has(verb)) return Boolean(object && (object !== 'on' || predicate))
  if (verb === 'look' && object === 'up') return Boolean(predicate)
  // "Take a look" and "make sure" can be requests for information.
  if (verb === 'take' || verb === 'make') {
    const target = command.toLowerCase().replace(/^\w+ (?:a |the )?(?:new )?/, '').split(' ', 1)[0]
    return verb === 'take' ? target === 'screenshot' : ['folder', 'file', 'document'].includes(target)
  }
  if (voicePreview(command)) return true
  // Reuse the offline grammar for gestures, coordinates and key sequences.
  // Live never dispatches the resulting plan.
  try {
    return planLocal(command, null, { voice: true })[0].name !== 'wait'
  } catch {
    return false
  }
}

function spokenQuestion(part, index) {
  if (hasQuestionEnding(part) || (index > 0 && part.toLowerCase() === 'right')) return true
  // Keep the shared parser's distinction between a question about a search
  // and the search term itself. Only mask a leading interrogative in a value.
  const subject = part.replace(/^(?:tell me |告诉我|(?:please )?do not )/i, '')
    .replace(/^((?:search(?: for)? |look up |type |(?:在\S+框)?(?:输入|搜索|查找)\s*))(?:what|which|where|who|how)(?= \S)/i, '$1""')
    .replace(/^((?:在\S+框)?(?:输入|搜索|查找)\s*)什么是(?=\s*\S)|^(输入\s*)(?:为什么|怎么)(?=\S)/, '$1$2""')
  if (questionKind(subject) || /啥|哪[里儿项]|第几|还是|对吧|(?:对不对|了吧|[哪谁][啊呀]?)$/.test(subject)) return true
  // ASR often drops the break before a follow-up ("Click Save did it work").
  const words = subject.toLowerCase().match(/[a-z]+/g) ?? []
  return ['was', 'were', 'if'].includes(words[0]) || words.some((word, i) =>
    questionWords.has(word) || (questionAuxiliaries.has(word) && subjects.has(words[i + 1])))
}

// A negative clause may constrain a selection, but only when it names a
// second, distinct control. A pronoun or an unfinished veto is not a label.
function selectionLabel(value) {
  if (!value) return
  const target = value.trim().normalize('NFKC')
  if (isIndefiniteTarget(target)) return
  const label = /^[a-z]+$/i.test(target) ? voiceLabel('click ' + target) : voiceIntent('点击' + target)
  return label?.label.toLowerCase()
}

function selectionRequest(text) {
  // Re-read only the two candidate labels. Two identical quote masks cannot
  // establish that a positive and a negative refer to different controls.
  const parts = requestClauses(text, (label) => label.slice(1, -1))
  if (parts.length !== 2) return
  const selected = selectionLabel(/^(?:选择|选中|choose |select )(.+)$/i.exec(parts[0])?.[1])
  const excluded = selectionLabel(/^(?:不要点击?|别点击?|do not click |don['’]t click )(.+)$/i.exec(parts[1])?.[1])
  if (selected && excluded && selected !== excluded) return parts[0]
}

function maskControlLabel(clause) {
  // "Click Cancel" names a control. "Click Save, cancel" withdraws it.
  const part = clause.replace(/^点(?:击)?(?:一下)?/, '点击').replace(/\bbutton that (says|reads)\b/i, 'button $1')
  const masked = part.replace(/(?:\b(?:no|cancel|pause|stop|resume|undo)(?: button)?|(?:取消|暂停|停止|继续|撤销)(?:按钮)?吧?)$/i,
    (word, offset) => expectsLabel(part.slice(0, offset)) ? '""' : word)
  return expectsLabel(masked.split(' ', 1)[0]) ? masked.replaceAll('""', 'label') : masked
}

function classifySpeech(text, paused, { final = false } = {}) {
  // Only a completed final utterance may release a paused Live turn via one-breath
  // correction + continue; unmarked fragments can still end in a question.
  if (paused && final) {
    const combined = parseCorrectionWithContinue(text)
    if (combined) {
      const inner = classifySpeech(combined.rawCorrection, true)
      if (inner === 'correction' || inner === 'request') return 'correction'
    }
  }
  // A polite wrapper can be a question even when the request inside it
  // is an imperative. Only strip its ending when there is such a wrapper.
  const phrase = text.trim().replace(/\s+/g, ' ')
    .replace(/^(?:wait\b|hold on\b|actually\b|等等|等一下|不对)[\s,，.。!！…]*/i, '')
  const body = phrase.replace(/^(?:(?:can|could|would|will) you |¿?puedes (?:hacer )?|你?(?:可不可以|能不能|能否|可以|能))/i, '')
    .replace(/^(?:please[ ,]+|help me |请你?|麻烦你?)?(?:帮我)?\s*/i, '')
    .replace(/(?:,? please|好吗|可以吗)[?？.!。！]?$/i, '')
  // Preserve a spoken key for validation by planLocal before masking
  // arbitrary quoted labels and dictation.
  const normalized = body.replace(/^now /i, '').replace(/^(在.+?框)[里中](?=输入)/, '$1')
    .replace(/^按(?:一下|下)?(.+?)键?([。.!！?？]?)$/, '按下$1$2')
    .replace(/^(press |key |按下)["“「]([\p{L}\d+ ]+)["”」](?=[。.!！?？]?$)/iu, '$1$2')
  const parts = requestClauses(normalized)
  if (body !== phrase && parts.length === 1) parts[0] = parts[0].replace(/吗?[?？]?$/, '')
  // A restriction can itself contain a question. Check every clause
  // before changeIntent removes restrictions such as "do not send".
  const clauses = parts.map(maskControlLabel)
  if (clauses.some(spokenQuestion)) return 'question'
  const intent = changeIntent(clauses.join(', '))
  if (!intent) return
  // Keep ordinary, free-form voice goals on their existing review path.
  if (!paused && !questionKind(text)) return 'request'
  const selection = clauses.length === 2 ? selectionRequest(normalized) : null
  const goal = (selection ?? intent).replaceAll('""', 'label')
  // Parse both sides of "instead of" before considering the replacement.
  // The provider still receives the entire request including constraints.
  const [requestPart, restriction, ...extra] = goal.split(/ instead\b/i)
  if (extra.length || (restriction && (!/^ of \S/i.test(restriction) || vetoSpeech(restriction)))) return
  // Keep 换用 inside labels like 点击切换用户 and dictated text literal.
  const command = requestPart.replace(/^(?:换为|改用|换用)|换成|改成|改为/, '切换到')
  try {
    if (shortcut(command)) return 'request'
  } catch {
    return
  }
  if (vetoSpeech(command) || !explicitRequest(command)) return
  return selection || goal !== command ? 'correction' : 'request'
}

// Gemini can repeat an input without its punctuation or capitalization. Keep
// only a short-lived comparison key, never the transcript or proposed goal.
function inputKey(text) {
  const normalized = text.normalize('NFKC').toLowerCase().replace(/[\p{P}\s]/gu, '')
  return createHash('sha256').update(normalized).digest('hex')
}

// A fresh frame or tool ID says nothing about the user's intent. After an
// interruption, fail closed while transcription is pending. Once a question
// is heard, later fragments of the same turn cannot turn it into a command.
export class LiveFollowUpGuard {
  #state = 'idle'
  #interruption = null
  #interruptedInput = null

  interrupt(source = 'local') {
    // Neither an acknowledgement of local barge-in nor a repeated server
    // interruption can clear a question by itself.
    if (source === 'local' || !this.interrupted) this.#interruption = source
    else if (this.#interruption === 'server' && this.#state === 'question') this.#interruption = 'repeated'
    this.waitForInput()
  }

  // Gemini can finish the interrupted model turn after the next question
  // was transcribed. That boundary belongs to the old response.
  finishModelTurn() {
    const question = this.#state === 'question'
    if (!this.interrupted || !question) this.#interruptedInput = null
    if (question && (!this.interrupted || this.#interruptedInput)) this.#state = 'waiting'
    this.#interruption = null
  }

  // A committed OpenAI item or a time-bound Gemini utterance identifies
  // new input independently of the model's response.
  beginInput() {
    this.#interruption = null
    this.#interruptedInput = null
    this.#state = this.#state === 'idle' || this.#state === 'pending' ? 'pending' : 'waiting'
  }

  waitForInput() {
    if (this.#state === 'idle' || this.#state === 'pending') this.#state = 'waiting'
  }

  waitForTranscript() {
    if (this.#state === 'idle') this.#state = 'pending'
  }

  transcript(text, { final = false } = {}) {
    const intent = classifySpeech(text, this.#state === 'waiting' || this.#state === 'question', { final })
    this.#observeIntent(intent, text)
    return intent
  }

  #observeIntent(intent, text) {
    if (this.#state === 'question' && !this.interrupted) return
    if (!intent || intent === 'question') {
      this.#state = 'question'
      if (this.#interruption === 'repeated') this.#interruption = 'server'
      return
    }
    if (this.interrupted) {
      // Only a correction after a second server barge-in can be repeated
      // after turnComplete. An ordinary command may be an old transcript.
      if (this.#interruption === 'repeated' && intent === 'correction') this.#state = 'waiting'
      // Remember at most one candidate for a replay across turnComplete.
      // Multiple different candidates have no unambiguous attribution.
      const key = inputKey(text)
      this.#interruptedInput = this.#interruptedInput && this.#interruptedInput !== key ? 'ambiguous' : key
      return
    }
    if (this.#interruptedInput && (this.#interruptedInput === 'ambiguous' || this.#interruptedInput === inputKey(text))) return
    this.#interruptedInput = null
    this.#state = 'idle'
  }

  get readOnly() {
    return this.#state !== 'idle'
  }

  get interrupted() {
    return this.#interruption !== null
  }
}
