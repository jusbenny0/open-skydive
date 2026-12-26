// Shared approval policy, legacy migration, and unwaivable safety-floor rules.
// Pure browser-compatible ESM so desktop main, Session, and UI share one contract.

export const ASK_POLICIES = Object.freeze(['always', 'smart', 'turbo'])
const ASK_POLICY_SET = new Set(ASK_POLICIES)

export function isValidAskPolicy(value) {
  return typeof value === 'string' && ASK_POLICY_SET.has(value)
}

export function migrateAskPolicy(storage) {
  let explicit = null
  let legacyAuto = null
  let legacyGrouped = null
  try {
    explicit = storage?.getItem?.('askPolicy') ?? null
    legacyAuto = storage?.getItem?.('autoOrdinary') ?? null
    legacyGrouped = storage?.getItem?.('groupKeyboardApproval') ?? null
  } catch {
    return { policy: 'smart', migrated: false, source: 'default' }
  }
  // Never restore Turbo from persistent storage.
  if (explicit === 'always' || explicit === 'smart') {
    return { policy: explicit, migrated: false, source: 'explicit' }
  }
  if (explicit === 'turbo') {
    return { policy: 'smart', migrated: true, source: 'turbo-cleared' }
  }
  if (legacyAuto === 'on') {
    return { policy: 'smart', migrated: true, source: 'legacy-on' }
  }
  if (legacyAuto === 'off') {
    return { policy: 'always', migrated: true, source: 'legacy-off' }
  }
  if (legacyGrouped === 'on') {
    return { policy: 'always', migrated: true, source: 'legacy-grouped' }
  }
  return { policy: 'smart', migrated: false, source: 'default' }
}

export function resolveAskPolicy(options = {}, { canSmart = true, canTurbo = false, defaultPolicy = 'smart' } = {}) {
  if (options.askPolicy != null) {
    if (!isValidAskPolicy(options.askPolicy)) throw Error('未知的审批策略')
    if (options.askPolicy === 'turbo') return canTurbo ? 'turbo' : canSmart ? 'smart' : 'always'
    if (options.askPolicy === 'smart') return canSmart ? 'smart' : 'always'
    return 'always'
  }
  if (options.turbo === true) return canTurbo ? 'turbo' : 'always'
  if (options.autoOrdinary === 'off') return 'always'
  if (options.autoOrdinary === true || options.autoOrdinary === 'on') return canSmart ? 'smart' : 'always'
  // Preserve explicit legacy grouping / fast-click test configurations when askPolicy is omitted.
  if (options.taskReview === true || options.fastClicks === true) return 'always'
  // Do not mistake an old UI's hidden-control boolean `autoOrdinary: false` for an explicit opt-out.
  return canSmart && defaultPolicy === 'smart' ? 'smart' : 'always'
}

const TERMINAL_EXACT = new Set([
  'terminal',
  'terminal.app',
  '终端',
  'iterm',
  'iterm2',
  'iterm.app',
  'warp',
  'ghostty',
  'wezterm',
  'wezterm-gui',
  'alacritty',
  'kitty',
  'hyper',
  'tabby',
  'rio',
  'cmd',
  'cmd.exe',
  'command prompt',
  '命令提示符',
  'powershell',
  'powershell.exe',
  'windows powershell',
  'pwsh',
  'pwsh.exe',
  'windows terminal',
  'windowsterminal',
  'wt',
  'wt.exe',
  'conemu',
  'cmder',
  'mintty',
  'git bash',
  'gnome-terminal',
  'gnome-terminal-server',
  'konsole',
  'xfce4-terminal',
  'tilix',
  'terminator',
  'xterm',
  'urxvt',
  'rxvt',
  'st',
  'foot',
  'lxterminal',
  'mate-terminal',
  'qterminal',
  'sakura',
  'guake',
  'yakuake',
  'securecrt',
])

const TERMINAL_RE =
  /(?:^|[\s./\\_-])(?:terminal(?:\.app)?|iterm2?|warp|ghostty|wezterm|alacritty|kitty|gnome-terminal(?:-server)?|konsole|xfce4-terminal|mate-terminal|lxterminal|tilix|terminator|xterm|urxvt|powershell(?:\.exe)?|pwsh(?:\.exe)?|cmd\.exe|command\s+prompt|windows\s+terminal|git\s+bash)(?:$|[\s._-])|(?:终端|命令提示符|命令行)/i

export function isTerminalApp(name) {
  if (typeof name !== 'string') return false
  const normalized = name.trim().toLowerCase()
  if (!normalized) return false
  if (TERMINAL_EXACT.has(normalized)) return true
  return TERMINAL_RE.test(normalized)
}

export function hasMultilineText(text) {
  return typeof text === 'string' && /[\r\n\u2028\u2029]/.test(text)
}

export const DANGEROUS_KEYS = new Set([
  'delete',
  'primary+x',
  'primary+v',
  'primary+w',
  'primary+q',
  'primary+r',
  'primary+shift+r',
  'primary+enter',
  'ctrl+enter',
  'meta+enter',
  'alt+f4',
  'primary+backspace',
  'primary+delete',
  'shift+delete',
  'primary+shift+delete',
])

export function isDangerousKey(key) {
  return typeof key === 'string' && DANGEROUS_KEYS.has(key.toLowerCase())
}

const SENSITIVE_ROLE_RE = /(?:axsecuretextfield|securetextfield|password|passcode)/i
const SENSITIVE_EN_RE =
  /\b(?:password|passcode|passphrase|secret(?:\s+key)?|otp|2fa|mfa|totp|verification\s+code|security\s+code|one[- ]time\s+(?:code|password)|api[\s_-]?key|private[\s_-]?key|(?:access|auth|api|bearer|session|refresh|secret)[\s_-]?token|credit\s+card|debit\s+card|card\s+number|cvv|cvc|ssn|social\s+security|bank\s+account|pin\s+(?:code|number))\b|^(?:enter\s+)?pin$/i
const SENSITIVE_ZH_RE =
  /密码|口令|验证码|动态码|安全码|密钥|私钥|访问令牌|银行卡|信用卡|卡号|身份证|支付密码|锁屏密码/

export function isSensitiveRole(role, subrole) {
  return SENSITIVE_ROLE_RE.test(String(role || '')) || SENSITIVE_ROLE_RE.test(String(subrole || ''))
}

export function isSensitiveLabel(text) {
  if (typeof text !== 'string') return false
  const s = text.trim()
  if (!s) return false
  return SENSITIVE_EN_RE.test(s) || SENSITIVE_ZH_RE.test(s)
}

const SECRET_TEXT_RE =
  /\b(?:sk-[A-Za-z0-9_-]{12,}|sk-ant-[A-Za-z0-9_-]{8,}|sk-or-v1-[A-Za-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{20,}|nvapi-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b|\bBearer\s+[A-Za-z0-9._~+/-]{12,}|\b(?:session[_-]?token|auth[_-]?token|access[_-]?token|refresh[_-]?token|api[_-]?key|client[_-]?secret|private[_-]?key|password|passwd|passcode|cookie|authorization)\s*[:=]\s*[^\s,;'"`]{4,}|-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|data:image\/[a-z0-9.+-]+;base64,|(?:\b\d{4}[\s-]?\d{4}[\s-]?\d{4}[\s-]?\d{3,4}\b)/i

export function looksLikeSecretText(text) {
  return typeof text === 'string' && SECRET_TEXT_RE.test(text)
}

// High-risk verbs/actions with strict English word boundaries so "Bookmarks" is
// never mistaken for "Book", and "Display"/"Replay" are never mistaken for "Pay".
// Keywords can ONLY add confirmation; absence of keywords never proves safety.
const HIGH_RISK_EN_RE =
  /\b(?:send|submit|post|reply\s+all|forward\s+(?:email|message)|place\s+order|confirm\s+(?:order|purchase|payment|delete|send|transfer|submit|booking)|pay|payment|pay\s+now|purchase|buy|buy\s+now|checkout|check\s+out|transfer\s+(?:money|funds)|wire\s+transfer|charge|subscribe|upgrade\s+plan|donate|withdraw|refund|delete|permanently\s+delete|remove|erase|clear\s+all|empty\s+trash|uninstall|format|wipe|purge|destroy|drop\s+table|revoke|terminate|deactivate|close\s+account|delete\s+account|factory\s+reset|publish|release|broadcast|make\s+public|share\s+publicly|go\s+live|authorize|authorise|grant\s+(?:access|permission)|allow\s+access|approve|sign\s+in|sign\s+out|log\s+out|sudo|run\s+as\s+administrator|install\s+certificate|trust\s+certificate|commit|push|merge|deploy)\b/i

const HIGH_RISK_ZH_RE =
  /发送|提交|递交|群发|确认下单|提交订单|立即提交|支付|付款|立即付款|去付款|购买|立即购买|下单|结算|转账|汇款|充值|提现|退款|扣款|开通会员|续费|捐款|删除|永久删除|彻底删除|清空|清除全部|清空回收站|清空废纸篓|卸载|格式化|抹掉|销毁|注销账号|注销账户|停用账号|恢复出厂|移到废纸篓|移至废纸篓|发布|公开发布|正式发布|公开分享|对外发布|授权|授予权限|允许访问|同意授权|批准|审批通过|信任证书|安装证书|管理员权限|关闭防火墙|推送|合并分支|部署/

// This exception is for a whole editing note on a focused text field only.
// Keep destructive verbs gated in labels, recipients and compound instructions.
const TEXT_EDIT_NOTE_RE =
  /^(?:(?:delete|remove|erase) (?:the )?(?:typo|extra space|duplicate line)|清空(?:搜索框|输入框)|删除(?:文档里的)?错字)[.!。！]?$/i

export function isHighRiskText(text) {
  if (typeof text !== 'string') return false
  const s = text.trim()
  if (!s) return false
  return HIGH_RISK_EN_RE.test(s) || HIGH_RISK_ZH_RE.test(s)
}

// Only an ordinary messaging control qualifies. "Send money" and "发送红包"
// still match the high-risk rule, even when a planner supplies messageReview.
const isPlainSend = (s) =>
  /^(?:send(?: message)?|发送(?:消息)?)(?:\s*[(（]\s*(?:enter|return|回车|⌘\+?↵|ctrl\+?↵)\s*[)）])?$/i.test(s.trim())
const RISKY_PROSE_SEND_RE =
  /\bsend\s+(?:money|funds|payment|to\s+(?:all|everyone))\b|发送红包|发送给(?:所有人|全体成员|全员)|发给(?:所有人|全体成员|全员)/i
const mentionsEveryone = (s) => /@(?:everyone\b|here\b|channel\b|all\b|所有人|全体成员|全员)/i.test(s)
const bulkRecipient = (s) => mentionsEveryone(s) || /^(?:everyone|all (?:staff|members|employees)|所有人|全体成员|全员)$/i.test(s.trim())
const sensitiveText = (s) => looksLikeSecretText(s) || isSensitiveLabel(s)

function isRiskySendProse(text) {
  if (RISKY_PROSE_SEND_RE.test(text) || /\btransfer\b/i.test(text) || mentionsEveryone(text)) return true
  const stripped = text.replace(/\bsend(?:ing)?\b/gi, ' ').replace(/发送/g, ' ')
  return isHighRiskText(stripped)
}

// Parse the spoken command independently of the planner. Preserve the exact
// draft (including case-sensitive URLs) and fall back to review on ambiguity.
export function matchesVoiceSendRequest(goal, { recipient, text }) {
  const request = goal.replace(/^(?:please\s+|请(?:帮我)?|帮我)/i, '').trim()
  const command = /^给(?<recipient>.+?)发送(?<text>.+)$/.exec(request) ??
    /^send (?<text>.+?) to (?<recipient>.+?)\.?$/i.exec(request) ??
    /^envía (?<text>.+?) a (?<recipient>.+?)\.?$/i.exec(request)
  if (!command || command.groups.recipient !== recipient || command.groups.text !== text) return false
  if (isRiskySendProse(request) || request.match(/\b(?:send|envía)\b|发送/gi)?.length !== 1) return false
  return !/\b(?:and|or|to|y|o|todos|todas)\b| a |[和与及或、,，;；&+\/]/i.test(recipient)
}

// Benign chat composer placeholders (e.g. Feishu "发送给 丁晟元", Slack/Discord
// "Send a message to Alex") identify an input field, not a Send button.
const CHAT_COMPOSER_ZH_RE = /^(?:发送给\s*(.+)|给\s*(.+?)\s*发消息)$/
const CHAT_COMPOSER_EN_RE = /^(?:send\s+(?:a\s+)?message\s+to|message)\s+(.+)$/i

export function isChatComposerPlaceholder(text) {
  if (typeof text !== 'string') return false
  const s = text.trim()
  if (!s || RISKY_PROSE_SEND_RE.test(s) || mentionsEveryone(s) || sensitiveText(s)) return false
  const match = CHAT_COMPOSER_ZH_RE.exec(s) || CHAT_COMPOSER_EN_RE.exec(s)
  if (!match) return false
  const recipient = (match[1] || match[2] || '').trim()
  if (!recipient || bulkRecipient(recipient) || isHighRiskText(recipient) || /\btransfer\b/i.test(recipient)) {
    return false
  }
  return true
}

export function isSensitiveDraftText(text) {
  return sensitiveText(text) || mentionsEveryone(text)
}

export function needsDraftReview(text) {
  return isSensitiveDraftText(text) || hasMultilineText(text)
}

const EDITABLE_ROLES = new Set([
  'textbox',
  'searchbox',
  'combobox',
  'axtextfield',
  'axtextarea',
  'axsearchfield',
  'axcombobox',
])

const EDITABLE_LABEL_EN_RE =
  /\b(?:search|find|filter|query|title|subject|draft|note|notes|comment|reply|message|compose|editor|input|text|name|description|summary|tag|tags|url|address)\b/i
const EDITABLE_LABEL_ZH_RE = /搜索|查找|筛选|过滤|标题|主题|草稿|笔记|备注|评论|回复|消息|正文|输入框|名称|描述|摘要|标签|网址|地址/

const SEARCH_LABEL_EN_RE = /\b(?:search|find|filter|query)\b/i
const SEARCH_LABEL_ZH_RE = /搜索|查找|筛选|过滤/

export function isEditableRole(role) {
  return typeof role === 'string' && EDITABLE_ROLES.has(role.trim().toLowerCase())
}

export function isEditableLabel(label) {
  if (typeof label !== 'string') return false
  const s = label.trim()
  if (!s) return false
  return EDITABLE_LABEL_EN_RE.test(s) || EDITABLE_LABEL_ZH_RE.test(s) || isChatComposerPlaceholder(s)
}

export function isSearchControl(control) {
  if (!control) return false
  const role = String(control.role || '').trim().toLowerCase()
  if (role === 'searchbox' || role === 'axsearchfield') return true
  if (!isEditableRole(role)) return false
  const text = control.name || ''
  return Boolean(text && (SEARCH_LABEL_EN_RE.test(text) || SEARCH_LABEL_ZH_RE.test(text)))
}

export const SAFE_NAV_KEYS = new Set([
  'tab',
  'shift+tab',
  'left',
  'right',
  'up',
  'down',
  'home',
  'end',
  'pageup',
  'pagedown',
  'escape',
  'primary+f',
  'primary+k',
  'primary+l',
])

export const SAFE_EDIT_KEYS = new Set([
  'backspace',
  'primary+a',
  'primary+c',
  'primary+z',
  'primary+shift+z',
])

const FLOOR_MESSAGES = {
  'message-review': '发送消息前需要你明确确认。',
  'explicit-review': '该操作已标记为需要人工确认。',
  'protected-rect': '操作落点位于受保护区域，需要你明确确认。',
  'multiline-type': '包含换行的文本输入可能触发提交或执行，需要你明确确认。',
  'dangerous-key': '该快捷键可能删除或中断内容，需要你明确确认。',
  'terminal-input': '检测到终端应用，终端输入始终需要你明确确认。',
  'sensitive-field': '检测到敏感或密码相关控件，需要你明确确认。',
  'high-risk-action': '检测到发送、删除、支付、发布或授权类操作，需要你明确确认。',
  'risk-needs-review': '风险核验判定该操作需要你明确确认。',
  'risk-unknown': '无法确认当前操作风险，需要你明确确认。',
}

function collectControlTexts(a, ctx) {
  const texts = []
  const push = (v) => {
    if (typeof v === 'string' && v.trim()) texts.push(v.trim())
  }
  push(ctx.axBinding?.name)
  push(ctx.axBinding?.context)
  push(ctx.axCandidate?.name)
  push(ctx.axCandidate?.context)
  push(ctx.observedLabel)
  push(ctx.ocrTarget)
  push(ctx.controlLabel)
  push(ctx.riskTargetHint)
  push(ctx.axFocusedControl?.name)
  push(ctx.axFocusedControl?.context)
  if (a?.name === 'type' || a?.name === 'key') {
    push(ctx.verifiedTarget?.label)
  }
  push(a?.label)
  return texts
}

function collectProseTexts(a) {
  const texts = []
  if (typeof a?.expectedEffect === 'string' && a.expectedEffect.trim()) texts.push(a.expectedEffect.trim())
  if (typeof a?.note === 'string' && a.note.trim()) texts.push(a.note.trim())
  return texts
}

function collectTargetTexts(a, ctx) {
  return [...collectControlTexts(a, ctx), ...collectProseTexts(a)]
}

export function isSendAction(a, ctx) {
  return Boolean(a.messageReview) || (a.name === 'key' && isSubmitKey(a.key)) ||
    (a.name === 'click' && collectTargetTexts(a, ctx).some(isPlainSend))
}

export function assessSafetyFloor(a, ctx = {}) {
  if (!a || typeof a !== 'object') return { blocked: true, reason: 'risk-unknown', message: FLOOR_MESSAGES['risk-unknown'] }
  const isFlow = Boolean(ctx.flow || ctx.workflow)
  const submit = a.name === 'key' && isSubmitKey(a.key)
  const voiceMatch = ctx.voiceSend === true && ctx.draft && ctx.draft === a.messageReview?.text
  const turboSession = Boolean(
    ctx.allowTurboSend && (!ctx.voice || voiceMatch) && !isFlow && !ctx.live && !ctx.local && !ctx.external,
  )
  const turboSend = turboSession && (a.name === 'click' || submit)
  if (a.messageReview) {
    const { recipient, text } = a.messageReview
    if (sensitiveText(text) || sensitiveText(recipient)) {
      return { blocked: true, reason: 'sensitive-field', message: FLOOR_MESSAGES['sensitive-field'] }
    }
    if (!turboSend || hasMultilineText(text) || isHighRiskText(recipient) ||
        bulkRecipient(recipient) || mentionsEveryone(text) || (ctx.draft && ctx.draft !== text)) {
      return { blocked: true, reason: 'message-review', message: FLOOR_MESSAGES['message-review'] }
    }
  }
  if (a.review) return { blocked: true, reason: 'explicit-review', message: a.review }
  if (ctx.protectedHit) return { blocked: true, reason: 'protected-rect', message: FLOOR_MESSAGES['protected-rect'] }
  if (ctx.nearProtected) {
    return {
      blocked: true,
      reason: 'sensitive-field',
      message: '目标紧邻密码或敏感控件，需要你明确确认。',
    }
  }
  if (a.name === 'type' && hasMultilineText(a.text)) {
    return { blocked: true, reason: 'multiline-type', message: FLOOR_MESSAGES['multiline-type'] }
  }
  if (a.name === 'key' && isDangerousKey(a.key)) {
    return { blocked: true, reason: 'dangerous-key', message: FLOOR_MESSAGES['dangerous-key'] }
  }
  const realNonScrollInput = !['mark', 'arrow', 'draw', 'clear', 'wait', 'movePanel', 'done', 'move', 'scroll'].includes(a.name)
  if (realNonScrollInput && isTerminalApp(ctx.focusName)) {
    return { blocked: true, reason: 'terminal-input', message: FLOOR_MESSAGES['terminal-input'] }
  }
  // Check sensitive roles, focused password fields & labels (for clicks, typing, keys, drags).
  if (
    (realNonScrollInput && ctx.sensitiveFocused === true) ||
    isSensitiveRole(ctx.axBinding?.role, ctx.axBinding?.subrole) ||
    isSensitiveRole(ctx.axCandidate?.role, ctx.axCandidate?.subrole) ||
    isSensitiveRole(ctx.axFocusedControl?.role, ctx.axFocusedControl?.subrole) ||
    isSensitiveRole(ctx.verifiedTarget?.role, ctx.verifiedTarget?.subrole)
  ) {
    return { blocked: true, reason: 'sensitive-field', message: FLOOR_MESSAGES['sensitive-field'] }
  }
  const targetTexts = collectTargetTexts(a, ctx)
  // A reviewed draft or a previous send is not consent to send again via a different control.
  // Keep multiline drafts gated on actual sends (Enter/Send/messageReview) without blocking
  // additional shift+enter newlines while composing a multi-line draft.
  const unknownClick = a.name === 'click' && !hasLocalClickEvidence(a, ctx)
  const explicitSend =
    Boolean(a.messageReview) ||
    (a.name === 'key' && a.key === 'enter') ||
    (a.name === 'click' && targetTexts.some(isPlainSend))
  if (
    turboSend &&
    ((ctx.sensitiveDraft && (unknownClick || isSendAction(a, ctx))) ||
      (ctx.previousSend && isSendAction(a, ctx)) ||
      (ctx.multilineDraft && explicitSend))
  ) {
    return { blocked: true, reason: 'message-review', message: FLOOR_MESSAGES['message-review'] }
  }
  if (targetTexts.some(isSensitiveLabel) || (a.name === 'type' && looksLikeSecretText(a.text))) {
    return { blocked: true, reason: 'sensitive-field', message: FLOOR_MESSAGES['sensitive-field'] }
  }
  if (a.name === 'type' && isFlow && needsDraftReview(a.text)) {
    const isSensitive = sensitiveText(a.text)
    return {
      blocked: true,
      reason: isSensitive ? 'sensitive-field' : 'message-review',
      message: isSensitive ? FLOOR_MESSAGES['sensitive-field'] : FLOOR_MESSAGES['message-review'],
    }
  }
  // High-risk keyword check on target controls & action intent clues.
  // Non-mutating hover/scroll actions cannot trigger sends, deletes, payments, or approvals.
  // For `type` into a known draft/search field, check the target control labels (not draft prose text).
  const controlTexts =
    a.name === 'type'
      ? [
          ctx.axFocusedControl?.name,
          ctx.axFocusedControl?.context,
          ctx.verifiedTarget?.label,
          ctx.controlLabel,
        ].filter(Boolean)
      : collectControlTexts(a, ctx)
  const proseTexts = a.name === 'type' ? [] : collectProseTexts(a)
  const riskyControl =
    realNonScrollInput &&
    controlTexts.some((text) => {
      if (turboSend && isPlainSend(text)) return false
      if (!a.messageReview && (a.name === 'type' || a.name === 'click') && isChatComposerPlaceholder(text)) {
        return false
      }
      return isHighRiskText(text) || (turboSend && /\btransfer\b/i.test(text))
    })
  const editingText =
    a.name === 'key' &&
    (a.key === 'backspace' || a.key === 'primary+a') &&
    !isFlow && !ctx.live &&
    ctx.focus != null &&
    ctx.hasAxContext &&
    ['textbox', 'searchbox'].includes(ctx.axFocusedControl?.role)
  const riskyProse =
    realNonScrollInput &&
    proseTexts.some((text) => {
      if (turboSend && isPlainSend(text)) return false
      if (editingText && TEXT_EDIT_NOTE_RE.test(text)) return false
      if (turboSession) return isRiskySendProse(text)
      return isHighRiskText(text)
    })
  if (riskyControl || riskyProse) {
    return { blocked: true, reason: 'high-risk-action', message: FLOOR_MESSAGES['high-risk-action'] }
  }
  if (isFlow && isSendAction(a, ctx)) {
    return { blocked: true, reason: 'message-review', message: FLOOR_MESSAGES['message-review'] }
  }
  if (ctx.risk === 'needs_review') {
    return { blocked: true, reason: 'risk-needs-review', message: FLOOR_MESSAGES['risk-needs-review'] }
  }
  return { blocked: false, reason: null, message: '' }
}

export function hasLocalClickEvidence(a, ctx = {}) {
  if (ctx.axClick) {
    const name = String(ctx.axBinding?.name || ctx.axCandidate?.name || '').trim()
    return name.length > 0
  }
  const label = String(ctx.observedLabel || ctx.ocrTarget || ctx.controlLabel || '').trim()
  return label.length > 0
}

export function hasVerifiedEditableTarget(ctx = {}) {
  if (ctx.focus == null) return false
  if (ctx.sensitiveFocused === true) return false
  if (ctx.hasAxContext) {
    if (ctx.axFocusedControl) {
      return isEditableRole(ctx.axFocusedControl.role) || isEditableLabel(ctx.axFocusedControl.name)
    }
    // When an active AX observation reports no focused safe editable control, do not fall back to stale click memory.
    return Boolean(ctx.sameApprovedFocus)
  }
  if (ctx.axFocusedControl) {
    if (isEditableRole(ctx.axFocusedControl.role)) return true
    if (isEditableLabel(ctx.axFocusedControl.name)) return true
  }
  if (ctx.verifiedTarget && ctx.verifiedTarget.focus === ctx.focus) {
    if (ctx.verifiedTarget.editable) return true
    if (isEditableRole(ctx.verifiedTarget.role) || isEditableLabel(ctx.verifiedTarget.label)) return true
  }
  if (ctx.sameApprovedFocus) return true
  return false
}

export function isSubmitKey(key) {
  return key === 'enter' || key === 'shift+enter'
}

export function isVerifiedSearchContext(ctx = {}) {
  // A previous click only identifies a window. Enter may now send a message in another field.
  return ctx.focus != null && isSearchControl(ctx.axFocusedControl)
}

export function canUseTurboSend(config, ctx = {}, { ignoreRisk = false } = {}) {
  const explicitPolicy = isValidAskPolicy(config?.askPolicy) ? config.askPolicy : null
  const isFlow = Boolean(ctx.flow || ctx.workflow)
  const dualOk = config?.brain !== 'dual' || (Boolean(config?.fastDecision) && (ignoreRisk || ctx.risk === 'low'))
  const singleOk = config?.brain !== 'single' || !ctx.crossCheck
  return Boolean(
    explicitPolicy === 'turbo' &&
      config?.turboAutoSend !== false &&
      config?.mode === 'vision' &&
      (config?.brain === 'single' || config?.brain === 'dual') &&
      !config?.guide &&
      !config?.dryRun &&
      dualOk &&
      singleOk &&
      ctx.focus != null &&
      (ignoreRisk || ctx.risk !== 'unknown') &&
      !ctx.local &&
      !ctx.external &&
      (!ctx.voice || (config.turboAutoSend === true && ctx.voiceSend === true && !!ctx.draft)) &&
      !ctx.live &&
      !isFlow,
  )
}

export function evaluateApproval(a, config, ctx = {}) {
  const visible = ['mark', 'arrow', 'draw', 'clear', 'wait', 'movePanel', 'done'].includes(a.name)
  const explicitPolicy = isValidAskPolicy(config.askPolicy) ? config.askPolicy : null
  const policy =
    explicitPolicy ??
    (config.turbo === true
      ? 'turbo'
      : config.autoOrdinary === true
        ? 'smart'
        : 'always')

  if (!config.desktop || visible || config.dryRun === true) {
    return {
      policy,
      requiresReview: false,
      safetyFloor: null,
      reviewReason: '',
      allowCountdown: false,
      allowGrouped: false,
      reuseApproval: false,
      autoAllowed: true,
    }
  }

  const isFlow = Boolean(ctx.flow || ctx.workflow)
  const allowTurboSend = canUseTurboSend(config, { ...ctx, flow: isFlow })

  // Stage ②: Unwaivable safety floor across all three policies.
  // Session-only Turbo permits ordinary message sends while still enforcing
  // password/secret, terminal, protected, destructive, payment, publish and auth gates.
  // Only a completed voice command bound to this exact draft can qualify.
  const floor = assessSafetyFloor(a, { ...ctx, flow: isFlow, allowTurboSend })
  if (floor.blocked) {
    return {
      policy,
      requiresReview: true,
      safetyFloor: floor.reason,
      reviewReason: a.review || floor.message,
      allowCountdown: false,
      allowGrouped: false,
      reuseApproval: false,
      autoAllowed: false,
    }
  }

  // Dual-brain risk abstention / timeout never auto-runs under askPolicy.
  const dualUnknownRisk = Boolean(config.fastDecision && ctx.risk === 'unknown')
  if (dualUnknownRisk && (explicitPolicy != null || !ctx.groupKeyboard)) {
    return {
      policy,
      requiresReview: true,
      safetyFloor: 'risk-unknown',
      reviewReason: a.review || FLOOR_MESSAGES['risk-unknown'],
      allowCountdown: false,
      allowGrouped: false,
      reuseApproval: false,
      autoAllowed: false,
    }
  }

  // MCP / offline local commands keep their existing manual approval boundary.
  if (ctx.local || ctx.external) {
    if (a.name === 'move' || a.name === 'scroll') {
      return {
        policy,
        requiresReview: false,
        safetyFloor: null,
        reviewReason: '',
        allowCountdown: false,
        allowGrouped: false,
        reuseApproval: false,
        autoAllowed: true,
      }
    }
    const legacyFast =
      !explicitPolicy &&
      config.fastClicks === true &&
      a.name === 'click' &&
      !ctx.ocrTarget &&
      !ctx.axClick
    return {
      policy,
      requiresReview: !legacyFast,
      safetyFloor: null,
      reviewReason: '',
      allowCountdown: !legacyFast && explicitPolicy == null && config.countdown === true && !config.continuous && config.brain !== 'dual' && a.name === 'click' && !ctx.ocrTarget && !ctx.axClick,
      allowGrouped: false,
      reuseApproval: false,
      autoAllowed: legacyFast,
    }
  }

  // Stage ③: Apply user askPolicy preference.
  if (a.name === 'move' || a.name === 'scroll') {
    return {
      policy,
      requiresReview: false,
      safetyFloor: null,
      reviewReason: '',
      allowCountdown: false,
      allowGrouped: false,
      reuseApproval: false,
      autoAllowed: true,
    }
  }

  // Always policy: every real click, drag, type, and key asks; no countdown, no grouped approval.
  if (explicitPolicy === 'always') {
    return {
      policy: 'always',
      requiresReview: true,
      safetyFloor: null,
      reviewReason: '',
      allowCountdown: false,
      allowGrouped: false,
      reuseApproval: false,
      autoAllowed: false,
    }
  }

  const safeKey = a.name === 'key' && ctx.focus != null && (!isSubmitKey(a.key) || isVerifiedSearchContext(ctx))

  // Smart policy: auto-run ONLY actions with sufficient verified evidence.
  if (policy === 'smart') {
    if (config.brain === 'dual') {
      // Dual-brain: requires fastDecision risk='low' for THIS exact action.
      // Clicks also require independent target reviewer agreement (enforced by Session) + lowRiskClick.
      // Never downgrade to single-brain auto-click when fastDecision is absent or failed.
      if (!config.fastDecision || ctx.risk !== 'low') {
        return {
          policy: 'smart',
          requiresReview: true,
          safetyFloor: null,
          reviewReason: '',
          allowCountdown: false,
          allowGrouped: false,
          reuseApproval: false,
          autoAllowed: false,
        }
      }
      const dualClickOk = a.name === 'click' && ctx.crossCheck && ctx.lowRiskClick && !ctx.ocrTarget && !ctx.axClick
      const dualTypeOk = a.name === 'type' && ctx.focus != null
      const ok = dualClickOk || dualTypeOk || safeKey
      return {
        policy: 'smart',
        requiresReview: !ok,
        safetyFloor: null,
        reviewReason: '',
        allowCountdown: false,
        allowGrouped: false,
        reuseApproval: false,
        autoAllowed: ok,
      }
    }

    // Single-brain Smart: require local control/focus evidence; unlabeled icons or self-claims ask.
    let ok = false
    if (a.name === 'click') {
      ok = hasLocalClickEvidence(a, ctx)
    } else if (a.name === 'doubleClick' || a.name === 'rightClick') {
      ok = !ctx.axClick && hasLocalClickEvidence(a, ctx)
    } else if (a.name === 'type') {
      ok = hasVerifiedEditableTarget(ctx)
    } else if (safeKey) {
      ok = SAFE_NAV_KEYS.has(a.key) || a.key === 'enter' || (SAFE_EDIT_KEYS.has(a.key) && hasVerifiedEditableTarget(ctx))
    }
    return {
      policy: 'smart',
      requiresReview: !ok,
      safetyFloor: null,
      reviewReason: '',
      allowCountdown: false,
      allowGrouped: false,
      reuseApproval: false,
      autoAllowed: ok,
    }
  }

  // Turbo policy (session-only, Single or Dual desktop vision):
  // Bare submit keys outside a verified search field stay gated for voice commands.
  // In Dual mode, clicks still require independent reviewer cross-check, and when
  // fastDecision is enabled every action still requires a verified low-risk verdict.
  // Hard safety floor still blocks flagged reviews, protectedRects, sensitive/secret
  // fields, terminals, destructive/payment/publish/auth actions, multiline type, and dangerous shortcuts.
  if (policy === 'turbo') {
    let ok = false
    if (config.brain === 'dual') {
      // Never downgrade to single-brain Turbo when fastDecision is absent or risk is not verified low.
      if (config.fastDecision && ctx.risk === 'low') {
        if (a.name === 'click' || a.name === 'doubleClick' || a.name === 'rightClick') {
          ok = Boolean(ctx.crossCheck && !ctx.ocrTarget && !ctx.axClick)
        } else if (a.name === 'type') {
          ok = ctx.focus != null
        } else if (a.name === 'key') {
          ok = safeKey || allowTurboSend
        } else if (a.name === 'drag') {
          ok = ctx.focus != null
        }
      }
    } else if (config.brain === 'single' && !ctx.crossCheck) {
      if (a.name === 'click' || a.name === 'doubleClick' || a.name === 'rightClick') {
        ok = !ctx.ocrTarget && (!ctx.axClick || hasLocalClickEvidence(a, ctx))
      } else if (a.name === 'type') {
        ok = ctx.focus != null
      } else if (a.name === 'key') {
        ok = safeKey || allowTurboSend
      } else if (a.name === 'drag') {
        // Non-sensitive drag within verified focus/scope and clear of protectedRects.
        ok = ctx.focus != null
      }
    }
    return {
      policy: 'turbo',
      requiresReview: !ok,
      safetyFloor: null,
      reviewReason: '',
      allowCountdown: false,
      allowGrouped: false,
      reuseApproval: false,
      autoAllowed: ok,
    }
  }

  // Legacy path when askPolicy was not explicitly specified (preserves legacy unit tests
  // for taskReview / fastClicks / countdown while still honoring Stage ② safety floor).
  const legacyForceManual = Boolean(ctx.axClick)
  const shareApproval = !legacyForceManual && Boolean(ctx.groupKeyboard && ctx.canShareTaskApproval)
  const startApproval =
    !legacyForceManual &&
    Boolean(ctx.groupKeyboard && (shareApproval || (a.name === 'click' && !a.review && !a.messageReview)))
  const ordinaryClick =
    !legacyForceManual &&
    !ctx.axClick &&
    config.fastClicks === true &&
    a.name === 'click' &&
    !ctx.ocrTarget &&
    !ctx.voice &&
    !ctx.live &&
    !isFlow
  const autoClick =
    ordinaryClick &&
    ((config.fastDecision && ctx.crossCheck && ctx.lowRiskClick) ||
      (config.brain === 'single' && !ctx.crossCheck && !ctx.needsBatchKeyboardConsent))
  const needsLegacyReview =
    legacyForceManual ||
    (!autoClick &&
      (shareApproval
        ? !ctx.sameApprovedFocus
        : startApproval ||
          ['key', 'type', 'drag', 'rightClick', 'doubleClick'].includes(a.name) ||
          (a.name === 'click' && !config.fastClicks) ||
          Boolean(ctx.crossCheck)))
  const allowCountdown =
    needsLegacyReview &&
    !legacyForceManual &&
    !ctx.groupReview &&
    config.countdown !== false &&
    !config.continuous &&
    config.brain !== 'dual' &&
    a.name === 'click' &&
    !ctx.ocrTarget &&
    !ctx.axClick
  return {
    policy: 'always',
    requiresReview: needsLegacyReview,
    safetyFloor: null,
    reviewReason: '',
    allowCountdown,
    allowGrouped: startApproval,
    reuseApproval: shareApproval && !needsLegacyReview,
    autoAllowed: !needsLegacyReview,
  }
}
