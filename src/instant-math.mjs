// Deterministic local arithmetic parser and evaluator.
// Pure recursive-descent grammar with strict bounds; never uses eval, Function, or shell.
import { declined, withdrawn } from './local.mjs'

export const MAX_MATH_LENGTH = 120
export const MAX_MATH_TOKENS = 64
export const MAX_MATH_DEPTH = 16

const QUOTES_RE = /["“”「」『』`]/
const NEGATION_RE =
  /(?:^|[\s,，])(?:不要|别|不用|不计算|不算|停止|取消)|(?:\b(?:do not|don['’]?t|never|not|cancel|stop|skip)\b)/i
const CONDITION_OR_CHAIN_RE =
  /如果|假如|要是|除非|仅当|只在|然后|接着|之后|并且|再(?:点|输入|按|打开|切换)|[,，;；]|\b(?:if|unless|when|while|whether|then|and|or)\b/i

const LEADING_ZH_RE = /^(?:(?:请(?:帮我)?|帮我|麻烦(?:你)?(?:帮我)?)\s*)?(?:算一下|计算一下|算一算|计算|求)\s*/
const LEADING_EN_RE =
  /^(?:(?:(?:could|can|would)\s+you\s+(?:please\s+)?)?(?:please\s+)?)?(?:calculate|compute|evaluate|what(?:'s|’s|\s+is)|how\s+much\s+is)\s+/i
const TRAILING_CUE_RE = /\s*(?:[=＝]\s*(?:多少|几|[?？])?|等于\s*(?:多少|几)?|是多少)\s*[。.!！?？]?$/
const TRAILING_PUNCT_RE = /\s*[。.！?？]$/
const TRAILING_EXPLICIT_PUNCT_RE = /\s*[。.!！?？]$/

const PURE_MATH_CHARS_RE = /^[\d.\s+\-−–－*×＊/÷／()（）xX]+$/
const DOUBLE_SIGN_RE = /(?:--|\+\+|－－|＋＋|−−)/
const ISO_DATE_RE = /^\d{4}([-/])\d{1,2}\1\d{1,2}$/
const US_DATE_RE = /^\d{1,2}\/\d{1,2}\/\d{4}$/
const PHONE_RE = /^\d{3}-\d{3,4}-\d{4}$/

class MathLimitError extends Error {
  constructor(reason, message) {
    super(message)
    this.reason = reason
  }
}

function stripWrapper(raw) {
  let s = raw.normalize('NFC').trim()
  if (!s || /[\r\n]/.test(s)) return null
  if (QUOTES_RE.test(s)) return null
  if (withdrawn(s) || declined(s) || NEGATION_RE.test(s) || CONDITION_OR_CHAIN_RE.test(s)) return null

  let explicitCue = false
  if (LEADING_ZH_RE.test(s)) {
    s = s.replace(LEADING_ZH_RE, '').trim()
    explicitCue = true
  } else if (LEADING_EN_RE.test(s)) {
    s = s.replace(LEADING_EN_RE, '').trim()
    explicitCue = true
  }

  // Reject any remaining apostrophes or single quotes (only what's/what’s prefix is allowed).
  if (/['’]/.test(s)) return null

  if (TRAILING_CUE_RE.test(s)) {
    s = s.replace(TRAILING_CUE_RE, '').trim()
    explicitCue = true
  } else if (explicitCue && TRAILING_EXPLICIT_PUNCT_RE.test(s)) {
    s = s.replace(TRAILING_EXPLICIT_PUNCT_RE, '').trim()
  } else if (TRAILING_PUNCT_RE.test(s)) {
    s = s.replace(TRAILING_PUNCT_RE, '').trim()
  }

  if (!s) return null
  return { expr: s, explicitCue }
}

function tokenize(expr) {
  const tokens = []
  let i = 0
  const len = expr.length
  while (i < len) {
    const ch = expr[i]
    if (/\s/.test(ch)) {
      i++
      continue
    }
    if (ch >= '0' && ch <= '9') {
      const start = i
      let dots = 0
      while (i < len && ((expr[i] >= '0' && expr[i] <= '9') || expr[i] === '.')) {
        if (expr[i] === '.') dots++
        i++
      }
      const raw = expr.slice(start, i)
      if (dots > 1 || raw.endsWith('.')) return null
      // Reject glued x/X like 0x10 or 1920x1080 or 2x.
      if (i < len && (expr[i] === 'x' || expr[i] === 'X')) return null
      const value = Number(raw)
      if (!Number.isFinite(value)) throw new MathLimitError('overflow', '算式数值超出安全计算范围')
      tokens.push({ type: 'num', value, raw })
    } else if (ch === '+' || ch === '＋') {
      tokens.push({ type: 'op', value: '+' })
      i++
    } else if (ch === '-' || ch === '−' || ch === '–' || ch === '－') {
      tokens.push({ type: 'op', value: '-' })
      i++
    } else if (ch === '*' || ch === '×' || ch === '＊') {
      tokens.push({ type: 'op', value: '*' })
      i++
    } else if (ch === 'x' || ch === 'X') {
      // Accept ASCII x/X as multiplication only when separated by whitespace (e.g. "128 x 17"),
      // preventing screen resolutions ("1920x1080"), hex ("0x10"), and algebra ("2x + 3").
      const prev = tokens.at(-1)
      const prevWasSpace = i > 0 && /\s/.test(expr[i - 1])
      const nextIsSpace = i + 1 < len && /\s/.test(expr[i + 1])
      if (!prev || (prev.type !== 'num' && prev.type !== 'rparen') || !prevWasSpace || !nextIsSpace) return null
      tokens.push({ type: 'op', value: '*' })
      i++
    } else if (ch === '/' || ch === '÷' || ch === '／') {
      tokens.push({ type: 'op', value: '/' })
      i++
    } else if (ch === '(' || ch === '（') {
      tokens.push({ type: 'lparen', value: '(' })
      i++
    } else if (ch === ')' || ch === '）') {
      tokens.push({ type: 'rparen', value: ')' })
      i++
    } else {
      return null
    }
    if (tokens.length > MAX_MATH_TOKENS) {
      throw new MathLimitError('too_many_tokens', '算式步骤过多，请简化后再算')
    }
  }
  return tokens
}

function checkBounds(n) {
  if (!Number.isFinite(n) || Math.abs(n) > Number.MAX_SAFE_INTEGER) {
    throw new MathLimitError('overflow', '算式结果超出安全计算范围')
  }
  return Object.is(n, -0) ? 0 : n
}

function formatNumber(n) {
  const clean = Object.is(n, -0) ? 0 : n
  if (Number.isInteger(clean)) return String(clean)
  const rounded = Number(clean.toPrecision(12))
  return String(Object.is(rounded, -0) ? 0 : rounded)
}

function normalizeDisplay(expr) {
  return expr
    .replace(/＋/g, '+')
    .replace(/[−–－]/g, '-')
    .replace(/＊/g, '*')
    .replace(/／/g, '/')
    .replace(/（/g, '(')
    .replace(/）/g, ')')
    .replace(/\s+/g, ' ')
    .trim()
}

export function evaluateMath(text) {
  if (typeof text !== 'string') return null
  const stripped = stripWrapper(text)
  if (!stripped) return null
  const { expr, explicitCue } = stripped
  if (!PURE_MATH_CHARS_RE.test(expr) || DOUBLE_SIGN_RE.test(expr)) return null
  if (!explicitCue && (ISO_DATE_RE.test(expr) || US_DATE_RE.test(expr) || PHONE_RE.test(expr))) return null
  if (expr.length > MAX_MATH_LENGTH) {
    return { ok: false, reason: 'too_long', error: '算式过长，请分段计算' }
  }

  let tokens
  try {
    tokens = tokenize(expr)
  } catch (err) {
    if (err instanceof MathLimitError) return { ok: false, reason: err.reason, error: err.message }
    return null
  }
  if (!tokens || !tokens.length) return null

  let pos = 0
  let binaryOps = 0
  let syntaxError = false

  function peek() {
    return tokens[pos]
  }

  function parsePrimary(depth) {
    const tok = peek()
    if (!tok) {
      syntaxError = true
      return 0
    }
    if (tok.type === 'num') {
      pos++
      return checkBounds(tok.value)
    }
    if (tok.type === 'lparen') {
      if (depth + 1 > MAX_MATH_DEPTH) {
        throw new MathLimitError('too_deep', '算式括号嵌套过深')
      }
      pos++
      const val = parseExpr(depth + 1)
      if (syntaxError) return 0
      if (peek()?.type !== 'rparen') {
        syntaxError = true
        return 0
      }
      pos++
      return val
    }
    syntaxError = true
    return 0
  }

  function parseUnary(depth) {
    const tok = peek()
    if (tok?.type === 'op' && (tok.value === '+' || tok.value === '-')) {
      pos++
      const inner = parsePrimary(depth)
      if (syntaxError) return 0
      return checkBounds(tok.value === '-' ? -inner : inner)
    }
    return parsePrimary(depth)
  }

  function parseTerm(depth) {
    let left = parseUnary(depth)
    if (syntaxError) return 0
    while (peek()?.type === 'op' && (peek().value === '*' || peek().value === '/')) {
      const op = tokens[pos++].value
      const right = parseUnary(depth)
      if (syntaxError) return 0
      binaryOps++
      if (op === '/') {
        if (right === 0) throw new MathLimitError('divide_by_zero', '算式不能除以 0')
        left = checkBounds(left / right)
      } else {
        left = checkBounds(left * right)
      }
    }
    return left
  }

  function parseExpr(depth) {
    let left = parseTerm(depth)
    if (syntaxError) return 0
    while (peek()?.type === 'op' && (peek().value === '+' || peek().value === '-')) {
      const op = tokens[pos++].value
      const right = parseTerm(depth)
      if (syntaxError) return 0
      binaryOps++
      left = checkBounds(op === '+' ? left + right : left - right)
    }
    return left
  }

  try {
    const value = parseExpr(0)
    if (syntaxError || pos !== tokens.length || binaryOps === 0) return null
    const formatted = formatNumber(value)
    const numeric = Number(formatted)
    return {
      ok: true,
      expression: normalizeDisplay(expr),
      value: Object.is(numeric, -0) ? 0 : numeric,
      formatted,
    }
  } catch (err) {
    if (err instanceof MathLimitError) return { ok: false, reason: err.reason, error: err.message }
    return null
  }
}
