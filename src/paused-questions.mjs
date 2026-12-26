import { declined, withdrawn } from './local.mjs'

// Keep quoted labels and text values together, including their punctuation.
export function requestClauses(text, quoted = '""') {
  return text
    .replace(/"[^"]*"|“[^”]*”|「[^」]*」/g, quoted)
    .split(/[,，。;；!！…]+|\.(?=\s|$)/)
    .map((part) => part.trim())
    .filter(Boolean)
}

// Only a separate request can supply the edit in "save a draft, do not
// send the email". Never mistake the object of a restriction for an edit.
// This is for routing only. The planner receives the original constraints.
export function changeIntent(text) {
  if (declined(text)) return ''
  return requestClauses(text)
    .filter((part) => {
      const rest = part.replace(/^请?先?(?:别|不要)(?:保存|发送)|别动$|^(?:please )?(?:do not|don['’]t) send\b/i, '')
      return rest === part || withdrawn(rest)
    })
    .join(', ')
}

// Speech recognizers can omit the punctuation of a spoken question.
export function hasQuestionEnding(text) {
  return /[?？]|[吗呢么没不]$|没有$/.test(text)
}

// Keep the outer question visible. Mask only a noun modifier in a target
// or the interrogative introducing a search term or text value. Never drop
// a second clause, a question ending, or a withdrawal from the request.
function questionClause(text) {
  if (hasQuestionEnding(text)) return text
  const clause = text.replace(/^(?:(?:请)?帮我|请(?!问)|please\b)\s*/i, '')
    .replace(/(?:进度|进展)(?=条|表|图|报告)/g, '""')
  const head = /^(?:在\S+框)?(?:搜索|查找|输入|(?:(?:把|将)[^，,。]+?|标题)改[成为])(?:一下)?\s*/.exec(clause)?.[0]
  if (head) {
    // A search can itself be the subject ("搜索为什么停了"). Only
    // mask a leading "why" with its own topic, or an explicit field value.
    const argument = clause.slice(head.length)
    const field = /^(?:在|把|将)/.test(head)
    const embedded = field || /^(?:为什么|为何|为啥)(?:没有|[^，,。！？\s]+?(?:会|(?<!总)是))\S/.test(argument)
    let body = embedded ? argument.replace(/^(?:为什么|为何|为啥)/, '""') : argument
    body = body.replace(/^(?:怎么(?=做|制作)|如何(?=..))/, '""')
    if (field || /^(?:输入|标题)/.test(head)) body = body.replace(/(?<=[^的])(?:进度|进展)$/, '""')
    return head + body
  }
  return clause.replace(/^((?:search(?: for)?|look up|type|enter) )(?:why|how come|explain)\b/i, '$1""')
}

// Questions are not commands. This runs before withdrawal, correction, URL
// and workflow parsers, some of which intentionally strip polite questions.
export function questionKind(text) {
  if (/[?？]$/.test(text) && /https?:\/\//i.test(text)) return 'clarify'
  const phrase = text.trim()
    .replace(/^(?:pause\b|wait\b|hold on\b|暂停|等一下|等等)[\s,，.。!！:：…]*/i, '')
    .replace(/"[^"]*"|“[^”]*”|「[^」]*」|https?:\/\/\S+/gi, '""')
    .replace(/[。.!！…]+$/, '')
  const q = questionClause(phrase).replace(/^(?:请问|请告诉我|(?:can|could) you tell me |so far[, ]+)/i, '')
  if (/\b(?:why|how come|explain(?:ing)?)\b|为什么|为何|怎么(?:会|停)|解释|为啥/i.test(q))
    return 'why'
  if (/\b(?:screen|visible|see now)\b|屏幕|画面|现在能看到/i.test(q) &&
      /[?？]|\b(?:what|can|is|do)\b|什么|吗|能否/i.test(q)) return 'screen'
  if (/^(?:status|progress|any (?:progress|update)|what (?:have|did|are|is|was|will|would)|how (?:far|much|many)|where (?:are|did)|did (?:you|that|it)|are (?:we|you) (?:done|finished)|have you|tell me (?:what|(?:the|your) progress))\b|^what['’]s/i.test(q) ||
      /进度|进展|到哪|在哪|什么|哪些|几步|^(?:你)?(?:现在|目前)?(?:做了|刚才|还剩|完成了|下一步|已经|情况如何|操作了|输入了|发了)/.test(q))
    return 'status'
  if (/[?？]|^(?:can|could|would|should|will|may|do|did|is|are|how|what|when|where|any)\b|[吗呢么]$|了没(?:有)?$|是否|能否|可不可以|能不能|是不是|会不会|怎么|怎样|如何|哪[个一]|多久|多少/i.test(q))
    return 'clarify'
  if (/^(?:请问|请告诉我|(?:can|could) you tell me )|(?:停下?|暂停|停止|撤回|取消)(?:操作|执行)?$|\b(?:pause|cancel|stop)$/i.test(phrase))
    return 'clarify'
  if ((phrase === '""' && !/^https?:/i.test(text)) || /(?:says?|reads?|写着|显示)\s*""$/i.test(phrase))
    return 'clarify'
  // A document can be the object of an edit. Quoted or reported
  // controls ("Click the Resume button") never qualify as edits.
  if (/\bresume\b|继续/i.test(phrase) &&
      !/^(?:(?:edit|update|revise) my resume|(?:open |打开\s*)resume\.\w+)[.!。！]?$/i.test(text))
    return 'clarify'
  if (/^(?:ok(?:ay)?|yes|no|maybe|hmm|嗯+|好吧|好的?)$/i.test(q))
    return 'clarify'
}

const labels = {
  click: ['click', '点击'], rightClick: ['right click', '右键点击'], doubleClick: ['double click', '双击'],
  type: ['typing', '输入文字'], key: ['keypress', '按键'], scroll: ['scroll', '滚动'],
  drag: ['drag', '拖动'], move: ['pointer move', '移动指针'], wait: ['wait', '等待'],
  mark: ['annotation', '标注'], send: ['send request', '发送请求'], other: ['step', '步骤'],
}

function kind(name) {
  return Object.hasOwn(labels, name) ? name : 'other'
}

// Project only action kinds and counts. Never copy the request, an action
// object, review text, control labels, prior dialogue or screen evidence.
export function progressOf(task, dryRun) {
  const pending = task.pending.find((a) => a.name !== 'done')
  const input = task.inputInFlight || task.unresolvedInput
  const typing = task.inputInFlight === 'type' && task.inputProgress
  return {
    steps: Math.max(task.spentSteps ?? 0, task.history.length),
    last: task.history.length ? kind(task.history.at(-1).name) : null,
    pending: pending ? (pending.messageReview ? 'send' : kind(pending.name)) : null,
    uncertain: input ? kind(input) : null,
    dispatched: typing ? typing.dispatched : null,
    checkpoint: Boolean(task.checkpoint),
    phase: task.pausedDuring ?? null,
    dryRun: Boolean(dryRun),
  }
}

function statusText(p, zh) {
  const label = (name) => labels[name][zh ? 1 : 0]
  const last = p.last ? (zh ? '，最近一步是' : ', last step: ') + label(p.last) : ''
  const next = p.pending ? label(p.pending) : zh ? '待重新检查' : 'needs a fresh check'
  const count = p.dispatched == null ? '' : zh ? '，已派发 ' + p.dispatched + ' 个字符' : ', ' + p.dispatched + ' characters dispatched'
  const uncertain = p.uncertain
    ? label(p.uncertain) + count + (zh ? '，结果未确认' : ', outcome unknown')
    : zh ? '没有记录到中断的输入' : 'No interrupted input recorded'
  return zh
    ? (p.dryRun ? '预演' : '已执行') + ' ' + p.steps + ' 步' + last + '。待处理：' + next + '。' + uncertain + '。未核实当前画面。'
    : (p.dryRun ? 'Previewed ' : 'Executed ') + p.steps + (p.steps === 1 ? ' step' : ' steps') + last + '. Pending: ' + next + '. ' + uncertain + '. Screen not rechecked.'
}

const explanations = {
  interrupted: ['An input was interrupted. Its effect is unknown, so repeating it could duplicate the action.',
    '输入中途被打断，无法确认是否生效，重试可能造成重复操作。'],
  checkpoint: ['The task reached a progress checkpoint and needs your confirmation before continuing.',
    '任务已到达进度检查点，需要你确认后才能继续。'],
  draftReview: ['The proposed send would deliver the draft. It was paused before dispatch. A question cannot approve it.',
    '这一步原本要发出草稿，已在发送前暂停。提问不会授权发送。'],
  review: ['The next step was waiting for approval. Pausing cancelled that request. The target has not been rechecked.',
    '下一步需要你确认。暂停时已撤销这次审批，尚未重新核实目标。'],
  planning: ['Planning was interrupted. The unfinished plan was cancelled, and the task remains paused.',
    '规划下一步时被打断，未完成的计划已取消，任务仍然暂停。'],
  pending: ['The next step was proposed but paused before dispatch. I cannot verify the intended target from the action alone.',
    '下一步只是候选操作，执行前已经暂停。仅凭动作记录无法核实目标。'],
  screen: ['I have not inspected the current screen and cannot confirm what is visible.',
    '我没有查看当前屏幕，无法确认现在显示的内容。'],
  unknown: ['The task is paused. There is no recorded reason for that decision.',
    '任务已暂停。记录里没有足够证据说明该决定的原因。'],
}

// A host can select a grounded explanation, never supply arbitrary narration.
// Even a valid stream prefix is not an answer. Reject the entire stream if
// any event is a tool call, an action, or anything outside this vocabulary.
export async function explain(provider, progress, signal, zh) {
  const reasons = []
  if (progress.uncertain) reasons.push('interrupted')
  if (progress.checkpoint) reasons.push('checkpoint')
  if (progress.pending === 'send') reasons.push('draftReview')
  if (progress.phase === 'review') reasons.push('review')
  if (progress.phase === 'thinking') reasons.push('planning')
  if (progress.pending) reasons.push('pending')
  reasons.push('unknown')
  let reason = reasons[0]
  if (provider) {
    const result = await provider({ ...progress, reasons: [...reasons], tools: [] }, signal)
    signal.throwIfAborted()
    if (result?.[Symbol.asyncIterator]) {
      reason = ''
      for await (const chunk of result) {
        signal.throwIfAborted()
        if (typeof chunk !== 'string' || !chunk) throw Error()
        reason += chunk
        if (!reasons.some((key) => key.startsWith(reason))) throw Error()
      }
    } else reason = result
    if (!reasons.includes(reason)) throw Error()
  }
  return explanations[reason][zh ? 1 : 0]
}

export function localReply(kind, progress, zh, canRevise) {
  if (kind === 'status') return statusText(progress, zh)
  if (kind === 'screen') return explanations.screen[zh ? 1 : 0]
  if (canRevise) return zh ? '你想询问进度、继续、修改还是停止任务？' : 'Ask about progress, resume, revise or stop?'
  return zh ? '你想询问进度还是停止任务？' : 'Ask about progress or stop the task?'
}
