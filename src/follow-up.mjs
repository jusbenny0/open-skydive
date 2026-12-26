// Pure follow-up classification, quote-aware parsing, and goal-merging helpers (#332 / #350).
// Browser-safe: no Node built-ins so src/session.mjs and ui/app.mjs can import it directly.
import { declined, expectsLabel, withdrawn, withdrawnCommand } from './local.mjs'
import { changeIntent, hasQuestionEnding, questionKind, requestClauses } from './paused-questions.mjs'

export const FOLLOW_UP_CHOICES = Object.freeze(['revise', 'append', 'switch', 'interrupt', 'wait'])

const MAX_TEXT_LENGTH = 2500

const QUOTED_SPAN_RE = /"[^"]*"|“[^”]*”|「[^」]*」|『[^』]*』/g
const CONTINUATION_CLAUSE_RE =
  /^(?:(?:please\s+)?(?:continue|resume|go\s+ahead|proceed)|(?:请|然后)?(?:继续(?:执行|操作)?|接着(?:做|执行)?))[.!。！]*$/i
const BARE_RESUME_RE =
  /^(?:(?:please\s+)?(?:continue|resume)|请?继续(?:执行|操作)?|接着(?:做|执行)?)[。.!！]*$/i
const STOP_COMMAND_RE =
  /^(?:(?:please\s+)?(?:stop|cancel|abort)(?:\s+(?:the\s+)?(?:whole\s+)?(?:task|action|it|everything))?(?:\s+now)?|请?(?:停|停下|停止|取消|终止|别做了|不做了|算了)(?:(?:这个|当前)?(?:操作|任务|执行))?|算了吧(?:[，,\s]*(?:今天)?(?:不弄|不做|不用|取消)(?:这个)?了?)?)[。.!！]*$/i
const WAIT_COMMAND_RE =
  /^(?:(?:please\s+)?(?:wait|hold\s+on|pause|hang\s+on|one\s+moment|just\s+a\s+second|wait\s+a\s+(?:sec|second|moment)|i(?:'m|\s+am)\s+not\s+done(?:\s+yet)?|hold\s+off|not\s+yet)|请?(?:先)?(?:等一下|等等|稍等|等一等|等会|慢着|暂停|先暂停|先停一下|停一下|先别动|别动|我还没说完|先等我说完|先别操作|先不要操作|等一下[，,\s]*(?:我)?还没说完)|ok(?:ay)?|hmm+|嗯+|好吧|好的?)[。.!！…]*$/i
const REPORTED_TEXT_RE =
  /^(?:(?:the\s+)?(?:screen|button|message|page|prompt|window|dialog|model)\s+(?:says?|reads?|shows?|answered|replied)|(?:屏幕|页面|按钮|消息|提示|窗口|模型)(?:上)?(?:写着|显示|说|回答)(?:的是)?)\s*[\s\S]*$/i
const EXPLICIT_SWITCH_RE =
  /^(?:(?:new\s+task|新任务)\s*[:：]\s*([\s\S]+)|(?:(?:先)?(?:别做了|不要做了|不做这个了|停掉这个|放弃这个|不用管这个了|先放一放|算了)[，,。\s]+)?(?:换个任务|换一个任务|改做|切换(?:任务)?到|转而|switch\s+tasks?(?:\s+to)?|instead\s+do)\s*[:：,，]?\s*([\s\S]+)|(?:forget|drop)\s+(?:that|this|it)[,.\s]+(?:and\s+)?([\s\S]+)|never\s?mind[,.\s]+(?:instead\s+)?(?:do\s+|let(?:'s|\s+us)\s+)?([\s\S]+))$/i
const EXPLICIT_APPEND_RE =
  /^(?:(?:补充(?:一下|要求)?|另外|还有(?:就是)?|还要|顺便|顺带|同时(?:还要)?|附带|加上)\s*[:：,，]?\s*([\s\S]+)|再((?:加上|补充|顺便|加一?个|附带|帮我|把|选|点|写|填|查|找|发)[\s\S]+)|(?:also|additionally|plus|and\s+also|in\s+addition|on\s+top\s+of\s+that|by\s+the\s+way|one\s+more\s+thing|append|supplement)\s*[:：,，]?\s*([\s\S]+))$/i
const INDEFINITE_TARGET_RE =
  /^(?:that|this|it|one|other\s+one|something|something\s+else|anything|nothing|none|which|what|continue|resume|cancel|stop|the\s+continue\s+button|那个|这个|它|随便|随意|其它|其他|哪项|哪个|继续|继续按钮|取消|停止)$/i
const SENSITIVE_ONE_BREATH_RE =
  /\b(?:and\s+send|delete|remove|erase|pay|purchase|submit|send)\b|删除|清空|发送|提交|付款|支付/i

export function validateFollowUpDecision(raw, { minConfidence = 0.5 } = {}) {
  if (!raw || typeof raw !== 'object') return null
  const choice = typeof raw.choice === 'string' ? raw.choice.trim().toLowerCase() : ''
  if (!FOLLOW_UP_CHOICES.includes(choice)) return null

  if (raw.confidence !== undefined && raw.confidence !== null) {
    if (typeof raw.confidence !== 'number' || !Number.isFinite(raw.confidence)) return null
    if (raw.confidence < minConfidence || raw.confidence > 1) return null
  }

  const mergedText = typeof raw.mergedText === 'string' ? raw.mergedText.trim() : ''
  if (mergedText.length > MAX_TEXT_LENGTH) return null

  return {
    choice,
    mergedText,
    confidence: typeof raw.confidence === 'number' ? raw.confidence : undefined,
  }
}

// Build a self-contained revision or supplement string that preserves the original
// task context when a bare fragment (e.g. "改口：...") is supplied.
export function formatFollowUpRevision(originalGoal, choice, utterance, mergedText = '') {
  const explicit = typeof mergedText === 'string' ? mergedText.trim() : ''
  if (explicit) return explicit
  const base = typeof originalGoal === 'string' ? originalGoal.trim() : ''
  const rawUtterance = typeof utterance === 'string' ? utterance.trim() : ''
  if (!rawUtterance) return ''
  if (!base) return rawUtterance

  const zh = /\p{Script=Han}/u.test(base + rawUtterance)
  if (choice === 'append') {
    const merged = zh ? `${base}，补充要求：${rawUtterance}` : `${base}; additionally: ${rawUtterance}`
    return merged.length <= MAX_TEXT_LENGTH ? merged : rawUtterance
  }
  if (choice === 'revise') {
    const merged = zh ? `${base}，修改要求：${rawUtterance}` : `${base}; updated request: ${rawUtterance}`
    return merged.length <= MAX_TEXT_LENGTH ? merged : rawUtterance
  }
  return rawUtterance
}

export function normalizeFollowUpKey(text) {
  if (typeof text !== 'string') return ''
  return text.normalize('NFKC').trim().toLowerCase().replace(/[\p{P}\s]+/gu, '')
}

// Detect unbalanced double or CJK quotation marks so truncated or malformed
// utterances never leak quoted text into command parsing.
export function hasUnbalancedQuotes(text) {
  if (typeof text !== 'string') return false
  let straight = 0
  const pairs = [
    ['“', '”'],
    ['「', '」'],
    ['『', '』'],
  ]
  const depth = [0, 0, 0]
  for (const ch of text) {
    if (ch === '"') straight++
    for (let i = 0; i < pairs.length; i++) {
      if (ch === pairs[i][0]) depth[i]++
      else if (ch === pairs[i][1]) {
        if (depth[i] === 0) return true
        depth[i]--
      }
    }
  }
  return straight % 2 !== 0 || depth.some((n) => n !== 0)
}

export function maskQuotedSpans(text, token = '""') {
  if (typeof text !== 'string') return ''
  return text.replace(QUOTED_SPAN_RE, token)
}

// Distinguish purely quoted or screen-reported text from commands whose arguments
// happen to contain quoted text (e.g. `Click the "Continue" button`, `输入“停下”`).
export function isQuotedOrReportedText(text) {
  if (typeof text !== 'string') return false
  const trimmed = text.trim()
  if (!trimmed || hasUnbalancedQuotes(trimmed)) return false
  const masked = maskQuotedSpans(trimmed).replace(/[。.!！…]+$/, '').trim()
  if (masked === '""') return true
  if (REPORTED_TEXT_RE.test(masked)) return true
  return false
}

// Split an utterance on clause punctuation outside balanced quotes while preserving
// exact original offsets and the separator after each clause.
function splitUnquotedClauses(text) {
  const parts = []
  let start = 0
  let inStraight = false
  let cjkDepth = 0
  const openCjk = new Set(['“', '「', '『'])
  const closeCjk = new Set(['”', '」', '』'])
  const sepRe = /[,，。;；!！?？…]/
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch === '"') {
      inStraight = !inStraight
      continue
    }
    if (openCjk.has(ch)) {
      cjkDepth++
      continue
    }
    if (closeCjk.has(ch) && cjkDepth > 0) {
      cjkDepth--
      continue
    }
    if (inStraight || cjkDepth > 0) continue
    const isPeriod = ch === '.' && (i === text.length - 1 || /\s/.test(text[i + 1]))
    if (sepRe.test(ch) || isPeriod) {
      const clause = text.slice(start, i).trim()
      if (clause) parts.push({ text: clause, sep: ch, start, end: i })
      start = i + 1
    }
  }
  const tail = text.slice(start).trim()
  if (tail) parts.push({ text: tail, sep: '', start, end: text.length })
  return parts
}

// Extract an explicit correction payload matching Session.goalCorrection plus natural
// Chinese replacement forms ("改成进行中", "换为进行中", "把筛选改成进行中").
export function extractCorrectionPayload(text) {
  const trimmed = text.trim()
  const masked = maskQuotedSpans(trimmed)

  const marked =
    /^(?:改口\s*[:：,，。…]*\s*|(?:revise|modificar)\s*[:：]\s*|revise\s+the\s+current\s+task\b\s*[:：,]?\s*)([\s\S]*)$/i.exec(
      trimmed,
    )
  if (marked) return { payload: marked[1].trim(), explicit: true }

  const cueEn =
    /^(?:(?:wait|hold\s+on)\s*[,，.…!！]*\s*)?(?:no\s*[,，.…]+\s*actually|actually|instead|change\s+(?:that|it)\s+to|switch\s+(?:(?:that|it)\s+)?to|make\s+(?:that|it))\b[\s,，:：.…—-]*([\s\S]*)$/i.exec(
      trimmed,
    )
  if (cueEn) return { payload: cueEn[1].trim(), explicit: true }

  if (
    /^(?:no\s*[,，.…]*\s*)?(?:use|choose|select|pick|click|leave|keep)\b[\s\S]*\binstead\b[\s\S]*$/i.test(masked) ||
    /^no\s*[,，.…]+\s*(?:use|choose|select|pick|click|change|switch|leave|keep)\b[\s\S]*$/i.test(masked)
  ) {
    return { payload: trimmed, explicit: true }
  }

  const cueZh =
    /^(?:(?:等等|等一下|慢着)\s*[,，.…!！:：]*\s*)?(?:不对|不是|其实|换一下|改一下)(?:[,，:：.…—\s]+([\s\S]*)|$)/.exec(
      trimmed,
    )
  if (cueZh) return { payload: (cueZh[1] ?? '').trim(), explicit: true }

  const draft =
    /^(?:(?:leave|keep)\s+(?:it|this)\s+as\s+a\s+draft|(?:只|先)?(?:存为|保留为|保存为|留作)草稿)[。.!！]?$/i.test(
      masked,
    )
  if (draft) return { payload: trimmed, explicit: true }

  const zhReplace =
    /^(?:(?:等等|等一下|慢着)\s*[,，.…!！:：]*\s*)?(?:(?:改[成为用]|换[成为用])([\s\S]*)|(?:只改|只把|把[^，,。]+?(?:改[成为]|换[成为]))([\s\S]*))$/.exec(
      trimmed,
    )
  if (zhReplace) {
    const rest = (zhReplace[1] ?? zhReplace[2] ?? '').trim()
    if (!rest) return { payload: '', explicit: true }
    const cleaned = trimmed.replace(/^(?:等等|等一下|慢着)\s*[,，.…!！:：]*\s*/, '')
    return { payload: cleaned, explicit: true }
  }

  return null
}

function unquote(value) {
  return value.trim().replace(/^(?:"([^"]*)"|“([^”]*)”|「([^」]*)」|『([^』]*)』)$/, '$1$2$3$4').trim()
}

function extractSelectionTarget(correction) {
  const clean = correction.trim().replace(/[.!。！]+$/, '').trim()
  const enInstead = /^(?:no\s*[,，.…]*\s*)?(?:use|choose|select|pick|click)\s+(.+?)\s+instead(?:\s+of\s+\S[\s\S]*)?$/i.exec(clean)
  if (enInstead) return unquote(enInstead[1])
  const enSwitch = /^(?:switch|change|make)\s+(?:that|it)?\s*(?:to\s+)?(.+)$/i.exec(clean)
  if (enSwitch) return unquote(enSwitch[1])
  const zh = /^(?:[改换][成为用])(.+)$/.exec(clean)
  if (zh) return unquote(zh[1])
  return null
}

function isQuestionText(text) {
  const masked = maskQuotedSpans(text)
  if (hasQuestionEnding(masked)) return true
  const q = questionKind(masked)
  return Boolean(q)
}

// Parse a single utterance that carries both a concrete correction and an explicit
// unquoted trailing continuation (e.g. "Use Active instead. Continue." / "改成进行中，继续。").
export function parseCorrectionWithContinue(text) {
  if (typeof text !== 'string') return null
  const trimmed = text.trim()
  if (!trimmed || trimmed.length > MAX_TEXT_LENGTH || hasUnbalancedQuotes(trimmed) || isQuotedOrReportedText(trimmed)) {
    return null
  }
  const clauses = splitUnquotedClauses(trimmed)
  if (clauses.length < 2) return null
  // Any unquoted question mark disqualifies one-breath continuation.
  if (clauses.some((c) => c.sep === '?' || c.sep === '？' || hasQuestionEnding(maskQuotedSpans(c.text)))) return null

  const last = clauses.at(-1)
  const lastMasked = maskQuotedSpans(last.text)
  if (lastMasked.includes('""') || !CONTINUATION_CLAUSE_RE.test(lastMasked)) return null

  const prefixText = trimmed.slice(0, clauses.at(-2).end).trim()
  if (!prefixText) return null

  const extracted = extractCorrectionPayload(prefixText)
  if (!extracted || !extracted.payload) return null

  const rawCorrection = prefixText.replace(/[.!。！]+$/, '').trim()
  const rawPayload = extracted.payload.replace(/[.!。！]+$/, '').trim()
  const correction = /^["“「『][\s\S]*["”」』]$/.test(rawPayload) ? rawCorrection : rawPayload
  const maskedCorrection = maskQuotedSpans(correction)
  const maskedRaw = maskQuotedSpans(rawCorrection)
  if (!correction || isQuestionText(rawCorrection) || isQuestionText(correction)) return null
  if (declined(maskedRaw) || withdrawnCommand(maskedRaw) || declined(maskedCorrection) || withdrawnCommand(maskedCorrection)) {
    return null
  }
  const intent = changeIntent(maskedCorrection)
  if (!intent || withdrawn(intent)) return null
  if (SENSITIVE_ONE_BREATH_RE.test(maskedRaw)) return null

  const target = extractSelectionTarget(rawCorrection) ?? extractSelectionTarget(correction)
  if (target !== null) {
    const cleanTarget = target.trim()
    if (!cleanTarget || INDEFINITE_TARGET_RE.test(cleanTarget) || isQuestionText(cleanTarget)) return null
    if (/\b(?:continue|resume|cancel|stop)\b/i.test(cleanTarget) || /(?:继续|取消|停止)(?:按钮)?$/.test(cleanTarget)) {
      return null
    }
  }

  return {
    correction,
    rawCorrection,
    continueClause: last.text + last.sep,
  }
}

function isNamedControlCommand(masked) {
  const parts = requestClauses(masked)
  if (parts.length !== 1) return false
  const clause = parts[0]
  const stopTail = /(?:\b(?:stop|cancel|pause|resume|continue|no)(?:\s+button)?|(?:停止|取消|暂停|继续)(?:按钮)?)$/i.exec(clause)
  if (!stopTail) return false
  return expectsLabel(clause.slice(0, stopTail.index))
}

// Local deterministic follow-up rules. Priority order:
// 1. Invalid / unbalanced quotes / purely quoted or reported text -> wait (manual)
// 2. Stop / interrupt (never matching button labels like "Click Stop")
// 3. Pure wait / pause / hesitation -> wait (manual)
// 4. One-breath correction + continue -> revise (continueAfter: true)
// 5. Bare resume -> resume
// 6. Questions / progress-only (reusing src/paused-questions.mjs) -> progress (readOnly)
// 7. Explicit switch / append / revise
// 8. Otherwise -> null (escalate to optional decision model or manual choice)
export function classifyFollowUpLocally(
  utterance,
  { runningTaskTitle = '', canRevise = true } = {},
) {
  if (typeof utterance !== 'string') {
    return { choice: 'wait', mergedText: '', manual: true, readOnly: true, confidence: 1, source: 'local', reason: 'invalid' }
  }
  const text = utterance.trim()
  if (!text || text.length > MAX_TEXT_LENGTH) {
    return { choice: 'wait', mergedText: '', manual: true, readOnly: true, confidence: 1, source: 'local', reason: 'invalid' }
  }
  if (hasUnbalancedQuotes(text)) {
    return { choice: 'wait', mergedText: '', manual: true, readOnly: true, confidence: 1, source: 'local', reason: 'unbalanced-quote' }
  }
  if (isQuotedOrReportedText(text)) {
    return { choice: 'wait', mergedText: '', manual: true, readOnly: true, confidence: 1, source: 'local', reason: 'quoted-text' }
  }

  const masked = maskQuotedSpans(text)

  // 1. Stop / interrupt takes highest priority (except button-label commands or questions).
  if (!hasQuestionEnding(masked) && !isNamedControlCommand(masked) && STOP_COMMAND_RE.test(masked)) {
    return { choice: 'interrupt', mergedText: '', readOnly: true, confidence: 1, source: 'local', reason: 'stop' }
  }

  // 2. Pure wait / pause / hesitation keeps the task paused without calling any model.
  if (!hasQuestionEnding(masked) && WAIT_COMMAND_RE.test(masked)) {
    return { choice: 'wait', mergedText: '', manual: true, readOnly: true, confidence: 1, source: 'local', reason: 'wait' }
  }

  // 3. One-breath correction + continue ("Use Active instead. Continue." / "改成进行中，继续。").
  const combined = parseCorrectionWithContinue(text)
  if (combined) {
    if (!canRevise) {
      return { choice: 'wait', mergedText: '', manual: true, readOnly: true, confidence: 1, source: 'local', reason: 'cannot-revise' }
    }
    return {
      choice: 'revise',
      revisionText: combined.correction,
      mergedText: formatFollowUpRevision(runningTaskTitle, 'revise', combined.correction),
      continueAfter: true,
      confidence: 0.95,
      source: 'local',
      reason: 'correction-with-continue',
    }
  }

  // 4. Bare resume (unquoted, not a question).
  if (!hasQuestionEnding(masked) && BARE_RESUME_RE.test(masked)) {
    return { choice: 'resume', mergedText: '', confidence: 1, source: 'local', reason: 'resume' }
  }

  // 5. Mid-task progress / why / screen / clarify questions.
  // Check the payload after explicit correction/switch markers too ("Actually, what have you done?").
  const correctionCheck = extractCorrectionPayload(text)
  const switchCheck = EXPLICIT_SWITCH_RE.exec(masked)
  const questionProbe = correctionCheck?.payload
    ? maskQuotedSpans(correctionCheck.payload)
    : switchCheck
      ? (switchCheck[1] || switchCheck[2] || switchCheck[3] || switchCheck[4] || '').trim()
      : masked

  if (questionProbe) {
    const q = questionKind(questionProbe)
    if (q && q !== 'clarify') {
      return {
        choice: 'progress',
        questionKind: q,
        mergedText: '',
        readOnly: true,
        confidence: 1,
        source: 'local',
        reason: 'question',
      }
    }
    if (hasQuestionEnding(questionProbe) || (q === 'clarify' && !isNamedControlCommand(masked))) {
      // A leading "do not send, save a draft" is not a question.
      const intent = changeIntent(questionProbe)
      const isNegativeImperative =
        /^do\s+not\s+send\b/i.test(questionProbe) &&
        !hasQuestionEnding(questionProbe) &&
        /^(?:save|keep|leave)\b/i.test(intent)
      if (!isNegativeImperative) {
        return {
          choice: 'progress',
          questionKind: 'clarify',
          mergedText: '',
          readOnly: true,
          manual: true,
          confidence: 1,
          source: 'local',
          reason: 'question',
        }
      }
    }
  }

  // 6. Explicit task switch (check masked so quoted "换个任务" inside typing doesn't match).
  if (switchCheck) {
    // Re-extract from original text to preserve quoted arguments verbatim.
    const rawSwitch = EXPLICIT_SWITCH_RE.exec(text)
    const nextGoal = (rawSwitch?.[1] || rawSwitch?.[2] || rawSwitch?.[3] || rawSwitch?.[4] || '').trim()
    const maskedNext = maskQuotedSpans(nextGoal)
    if (!nextGoal || declined(maskedNext) || withdrawnCommand(maskedNext) || !changeIntent(maskedNext) || isQuestionText(nextGoal)) {
      return { choice: 'wait', mergedText: '', manual: true, readOnly: true, confidence: 1, source: 'local', reason: 'withdrawn' }
    }
    return {
      choice: 'switch',
      mergedText: nextGoal,
      confidence: 0.95,
      source: 'local',
      reason: 'switch',
    }
  }

  // 7. Explicit append / supplement.
  if (EXPLICIT_APPEND_RE.test(masked)) {
    const rawAppend = EXPLICIT_APPEND_RE.exec(text)
    const addition = (rawAppend?.[1] || rawAppend?.[2] || rawAppend?.[3] || '').trim()
    const maskedAdd = maskQuotedSpans(addition)
    if (!addition || declined(maskedAdd) || withdrawnCommand(maskedAdd) || !changeIntent(maskedAdd) || isQuestionText(addition)) {
      return { choice: 'wait', mergedText: '', manual: true, readOnly: true, confidence: 1, source: 'local', reason: 'withdrawn' }
    }
    if (!canRevise) {
      return { choice: 'wait', mergedText: '', manual: true, readOnly: true, confidence: 1, source: 'local', reason: 'cannot-revise' }
    }
    return {
      choice: 'append',
      revisionText: addition,
      mergedText: formatFollowUpRevision(runningTaskTitle, 'append', addition),
      confidence: 0.9,
      source: 'local',
      reason: 'append',
    }
  }

  // 8. Explicit revise / correction.
  if (correctionCheck) {
    if (!correctionCheck.payload) {
      return {
        choice: 'wait',
        mergedText: '',
        awaitingRevision: true,
        manual: true,
        readOnly: true,
        confidence: 1,
        source: 'local',
        reason: 'incomplete-revision',
      }
    }
    const maskedPayload = maskQuotedSpans(correctionCheck.payload)
    if (declined(maskedPayload) || withdrawnCommand(maskedPayload) || !changeIntent(maskedPayload) || withdrawn(changeIntent(maskedPayload))) {
      return { choice: 'wait', mergedText: '', manual: true, readOnly: true, confidence: 1, source: 'local', reason: 'withdrawn' }
    }
    if (!canRevise) {
      return { choice: 'wait', mergedText: '', manual: true, readOnly: true, confidence: 1, source: 'local', reason: 'cannot-revise' }
    }
    return {
      choice: 'revise',
      revisionText: correctionCheck.payload,
      mergedText: formatFollowUpRevision(runningTaskTitle, 'revise', correctionCheck.payload),
      confidence: 0.9,
      source: 'local',
      reason: 'revise',
    }
  }

  // Purely negative / withdrawn statements without a replacement stay paused for manual choice.
  if (declined(masked) || withdrawnCommand(masked) || !changeIntent(masked)) {
    return { choice: 'wait', mergedText: '', manual: true, readOnly: true, confidence: 1, source: 'local', reason: 'withdrawn' }
  }

  return null
}
