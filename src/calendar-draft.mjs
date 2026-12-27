// Pure calendar & reminder draft extraction, DST-aware timezone normalization,
// deduplication fingerprinting, and RFC 5545 (.ics) serialization.
// Browser- and Node-compatible (no Node-only imports).

const FORMATTER_CACHE = new Map()

const WEEKDAYS_EN = {
  sunday: 0, sun: 0,
  monday: 1, mon: 1,
  tuesday: 2, tue: 2, tues: 2,
  wednesday: 3, wed: 3,
  thursday: 4, thu: 4, thur: 4, thurs: 4,
  friday: 5, fri: 5,
  saturday: 6, sat: 6,
}

const WEEKDAYS_ZH = {
  '日': 0, '天': 0, '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6,
}

const MONTHS_EN = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3,
  apr: 4, april: 4, may: 5, jun: 6, june: 6, jul: 7, july: 7,
  aug: 8, august: 8, sep: 9, sept: 9, september: 9,
  oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
}

const WEEKDAYS_PT_ES = {
  domingo: 0, lunes: 1, 'segunda-feira': 1, martes: 2, 'terça-feira': 2, miércoles: 3, 'quarta-feira': 3,
  jueves: 4, 'quinta-feira': 4, viernes: 5, 'sexta-feira': 5, sábado: 6,
}

const MONTHS_PT_ES = {
  janeiro: 1, enero: 1, fevereiro: 2, febrero: 2, março: 3, marzo: 3, abril: 4, maio: 5, mayo: 5,
  junho: 6, junio: 6, julho: 7, julio: 7, agosto: 8, setembro: 9, septiembre: 9, setiembre: 9,
  outubro: 10, octubre: 10, novembro: 11, noviembre: 11, dezembro: 12, diciembre: 12,
}

// \b only knows ASCII letters, so it breaks on "amanhã" or "sábado".
const wordRe = (source, flags = 'iu') => new RegExp(`(?<![\\p{L}\\p{N}_])(?:${source})(?![\\p{L}\\p{N}_])`, flags)

const PT_ES_MONTH = Object.keys(MONTHS_PT_ES).join('|')
const PT_ES_DAY = `(\\d{1,2})(?:º|o)?`

// Words that mark a text as Portuguese or Spanish. Month names count only after "<day> de".
const PT_ES_SIGNAL = wordRe(
  `às|a las|hoje|hoy|amanhã|mañana|reunião|reunión|dentista|consulta|médico|cita|compromisso|aula|clase|prazo|entrega|almoço|almuerzo|jantar|sábado|lunes|martes|miércoles|jueves|viernes|(?:segunda|terça|quarta|quinta|sexta)[- ]feira|da (?:manhã|tarde|noite)|de la (?:mañana|tarde|noche)|no dia|día|\\d{1,2}(?:º|o)? de (?:${PT_ES_MONTH})`,
)

const TZ_ALIASES = {
  'utc': 'UTC',
  'gmt': 'UTC',
  'z': 'UTC',
  '北京时间': 'Asia/Shanghai',
  '中国标准时间': 'Asia/Shanghai',
  '上海时间': 'Asia/Shanghai',
  '东京时间': 'Asia/Tokyo',
  '日本时间': 'Asia/Tokyo',
  '美东时间': 'America/New_York',
  '美西时间': 'America/Los_Angeles',
  '纽约时间': 'America/New_York',
  '伦敦时间': 'Europe/London',
  'jst': 'Asia/Tokyo',
  'hkt': 'Asia/Hong_Kong',
  'sgt': 'Asia/Singapore',
  'edt': 'America/New_York',
  'est': 'America/New_York',
  'pdt': 'America/Los_Angeles',
  'pst': 'America/Los_Angeles',
  'cdt': 'America/Chicago',
  'mdt': 'America/Denver',
  'mst': 'America/Denver',
  'bst': 'Europe/London',
  'cet': 'Europe/Berlin',
  'cest': 'Europe/Berlin',
}

const AMBIGUOUS_TZ_ABBR = {
  cst: ['Asia/Shanghai', 'America/Chicago'],
  ist: ['Asia/Kolkata', 'Europe/Dublin', 'Asia/Jerusalem'],
  ast: ['America/Halifax', 'Asia/Riyadh'],
}

const pad2 = (n) => String(n).padStart(2, '0')
const pad4 = (n) => String(n).padStart(4, '0')

export function formatDateParts({ year, month, day }) {
  return `${pad4(year)}-${pad2(month)}-${pad2(day)}`
}

export function formatTimeParts({ hour, minute }) {
  return `${pad2(hour)}:${pad2(minute)}`
}

export function parseDateString(value) {
  if (typeof value !== 'string') return null
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim())
  if (!m) return null
  const year = Number(m[1]), month = Number(m[2]), day = Number(m[3])
  const d = new Date(Date.UTC(year, month - 1, day))
  if (d.getUTCFullYear() !== year || d.getUTCMonth() + 1 !== month || d.getUTCDate() !== day) return null
  return { year, month, day }
}

export function parseTimeString(value) {
  if (typeof value !== 'string') return null
  const m = /^(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value.trim())
  if (!m) return null
  const hour = Number(m[1]), minute = Number(m[2]), second = Number(m[3] || 0)
  if (hour > 23 || minute > 59 || second > 59) return null
  return { hour, minute, second }
}

export function addDaysToDate(dateStr, delta) {
  const parts = parseDateString(dateStr)
  if (!parts) return null
  const d = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + delta))
  return formatDateParts({ year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() })
}

export function compareDateStrings(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

export function defaultTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

export function isValidTimeZone(timeZone) {
  if (typeof timeZone !== 'string' || !timeZone.trim()) return false
  try {
    Intl.DateTimeFormat('en-US', { timeZone: timeZone.trim() })
    return true
  } catch {
    return false
  }
}

function getFormatter(timeZone) {
  let fmt = FORMATTER_CACHE.get(timeZone)
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    })
    FORMATTER_CACHE.set(timeZone, fmt)
  }
  return fmt
}

export function getZonedParts(date, timeZone) {
  const d = date instanceof Date ? date : new Date(date)
  const parts = {}
  for (const p of getFormatter(timeZone).formatToParts(d)) {
    if (p.type !== 'literal') parts[p.type] = Number(p.value)
  }
  return {
    year: parts.year,
    month: parts.month,
    day: parts.day,
    hour: parts.hour === 24 ? 0 : parts.hour,
    minute: parts.minute,
    second: parts.second,
  }
}

export function getTimeZoneOffsetMinutes(date, timeZone) {
  const d = date instanceof Date ? date : new Date(date)
  const truncated = Math.floor(d.getTime() / 1000) * 1000
  const p = getZonedParts(truncated, timeZone)
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second)
  return Math.round((asUtc - truncated) / 60000)
}

export function formatOffsetMinutes(minutes) {
  const sign = minutes >= 0 ? '+' : '-'
  const abs = Math.abs(minutes)
  return `${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`
}

function sameWallParts(a, b) {
  return (
    a.year === b.year &&
    a.month === b.month &&
    a.day === b.day &&
    a.hour === b.hour &&
    a.minute === b.minute &&
    (a.second ?? 0) === (b.second ?? 0)
  )
}

// Converts local wall-clock parts in an IANA timeZone to UTC, detecting
// DST spring-forward gaps and fall-back overlaps cleanly.
export function zonedWallTimeToUtc(parts, timeZone, { disambiguation = 'earlier' } = {}) {
  if (!isValidTimeZone(timeZone)) throw Error(`Invalid time zone: ${timeZone}`)
  const target = {
    year: parts.year,
    month: parts.month,
    day: parts.day,
    hour: parts.hour,
    minute: parts.minute,
    second: parts.second ?? 0,
  }
  const utcGuess = Date.UTC(target.year, target.month - 1, target.day, target.hour, target.minute, target.second)
  const offBefore = getTimeZoneOffsetMinutes(utcGuess - 86400000, timeZone)
  const offMid = getTimeZoneOffsetMinutes(utcGuess, timeZone)
  const offAfter = getTimeZoneOffsetMinutes(utcGuess + 86400000, timeZone)
  const offsets = new Set([offBefore, offMid, offAfter])
  for (const off of [...offsets]) {
    offsets.add(getTimeZoneOffsetMinutes(utcGuess - off * 60000, timeZone))
  }
  const matches = []
  for (const off of offsets) {
    const ms = utcGuess - off * 60000
    if (sameWallParts(getZonedParts(ms, timeZone), target)) {
      if (!matches.includes(ms)) matches.push(ms)
    }
  }
  matches.sort((a, b) => a - b)

  if (matches.length === 1) {
    const ms = matches[0]
    const offsetMinutes = getTimeZoneOffsetMinutes(ms, timeZone)
    return {
      ms,
      date: new Date(ms),
      iso: new Date(ms).toISOString(),
      offsetMinutes,
      wallParts: target,
      dstStatus: 'exact',
      alternatives: [],
    }
  }

  if (matches.length >= 2) {
    const chosen = disambiguation === 'later' ? matches[matches.length - 1] : matches[0]
    const alternatives = matches.map((ms, idx) => {
      const offsetMinutes = getTimeZoneOffsetMinutes(ms, timeZone)
      return {
        choice: idx === 0 ? 'earlier' : 'later',
        iso: new Date(ms).toISOString(),
        offsetMinutes,
        offsetLabel: formatOffsetMinutes(offsetMinutes),
      }
    })
    return {
      ms: chosen,
      date: new Date(chosen),
      iso: new Date(chosen).toISOString(),
      offsetMinutes: getTimeZoneOffsetMinutes(chosen, timeZone),
      wallParts: target,
      dstStatus: 'ambiguous',
      alternatives,
    }
  }

  // DST spring-forward gap: wall time does not exist. Advance using pre-transition offset.
  const ms = utcGuess - offBefore * 60000
  const adjusted = getZonedParts(ms, timeZone)
  const offsetMinutes = getTimeZoneOffsetMinutes(ms, timeZone)
  return {
    ms,
    date: new Date(ms),
    iso: new Date(ms).toISOString(),
    offsetMinutes,
    wallParts: adjusted,
    requestedParts: target,
    dstStatus: 'gap',
    shiftMinutes: offAfter - offBefore,
    alternatives: [],
  }
}

export function addMinutesZoned(startDateStr, startTimeStr, minutes, timeZone, { disambiguation = 'earlier' } = {}) {
  const dp = parseDateString(startDateStr)
  const tp = parseTimeString(startTimeStr)
  if (!dp || !tp) throw Error('Invalid start date or time')
  const start = zonedWallTimeToUtc({ ...dp, ...tp }, timeZone, { disambiguation })
  const endMs = start.ms + minutes * 60000
  const endParts = getZonedParts(endMs, timeZone)
  const endOffset = getTimeZoneOffsetMinutes(endMs, timeZone)
  const endDate = formatDateParts(endParts)
  const endTime = formatTimeParts(endParts)
  return {
    start,
    end: {
      ms: endMs,
      date: new Date(endMs),
      iso: new Date(endMs).toISOString(),
      offsetMinutes: endOffset,
      wallParts: endParts,
    },
    startDate: formatDateParts(start.wallParts),
    startTime: formatTimeParts(start.wallParts),
    endDate,
    endTime,
    crossesDay: endDate !== formatDateParts(start.wallParts),
    dstShiftMinutes: endOffset - start.offsetMinutes,
  }
}

function decodeHtmlEntities(str) {
  return str
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
}

function stripTags(html) {
  return decodeHtmlEntities(
    html
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
      .replace(/<\/?(?:br|p|div|li|tr|h[1-6]|header|footer|article|section|small)[^>]*>/gi, '\n')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/[ \t]+/g, ' ')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim()
}

function parseHtmlBlocks(html) {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)
  const h1Match = /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(html)
  const headerMatch = /<header[^>]*>([\s\S]*?)<\/header>/i.exec(html)
  const cleaned = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
  const articles = [...cleaned.matchAll(/<article\b[^>]*>([\s\S]*?)<\/article>/gi)]
  const pageHeading = stripTags(h1Match?.[1] || titleMatch?.[1] || '')
  const headerText = stripTags(headerMatch?.[1] || '')
  const fullText = stripTags(cleaned)
  if (!articles.length) {
    return { pageHeading, headerText, fullText, blocks: [] }
  }
  const blocks = articles.map((m) => {
    const inner = m[1]
    const time = stripTags(/<time[^>]*>([\s\S]*?)<\/time>/i.exec(inner)?.[1] || '')
    const heading = stripTags(/<h[2-4][^>]*>([\s\S]*?)<\/h[2-4]>/i.exec(inner)?.[1] || '')
    const location = stripTags(/<small[^>]*>([\s\S]*?)<\/small>/i.exec(inner)?.[1] || '')
    return {
      text: stripTags(inner),
      time,
      heading,
      location,
    }
  })
  return { pageHeading, headerText, fullText, blocks }
}

function extractDurationMinutes(text) {
  // A localized clock such as 14h30min supplies a start time, not a duration.
  if (PT_ES_SIGNAL.test(text)) {
    const halfHour = /(?<![\p{L}\p{N}_])(?:por|durante|dura)\s+(?:(?:meia|media)\s+hora|(\d{1,2}|uma|una)\s+horas?\s+(?:e meia|y media)(?!\s+(?:dúzia|docena)))(?![\p{L}\p{N}])/iu.exec(text)
    if (halfHour) {
      const hours = /^(?:uma|una)$/i.test(halfHour[1]) ? 1 : Number(halfHour[1] ?? 0)
      return hours * 60 + 30
    }
    // Keep the hour component when the text explicitly names an event duration.
    const duration = /(?<![\p{L}\p{N}_])(?:por|durante|dura)\s+(\d{1,2}(?:[,.]\d{1,2})?)\s*(?:horas?(?:\s+(?:[ey]\s+)?(\d{1,2})\s*(?:min(?:utos?)?|m))?|h(?:([0-5]\d)(?:\s*(?:min(?:utos?)?|m))?|\s+(?:[ey]\s+)?(\d{1,2})\s*(?:min(?:utos?)?|m))?)(?![\p{L}\p{N}])/iu.exec(text)
    if (duration) return Math.round(Number(duration[1].replace(',', '.')) * 60 + Number(duration[2] ?? duration[3] ?? duration[4] ?? 0))
    const minutes = /(?<![\p{L}\p{N}_])(?:por|durante|dura)\s+(\d+(?:[,.]\d{1,2})?)\s*min(?:utos?)?(?![\p{L}\p{N}])/iu.exec(text)
    if (minutes) return Math.round(Number(minutes[1].replace(',', '.')))
    const clockRe = new RegExp(String.raw`(?<![\p{L}\p{N}:/.,-])${PT_ES_CLOCK}`, 'giu')
    text = text.replace(clockRe, (match, hour, hMinutes, colonMinutes, period, offset, source) => {
      const isDuration = !period && PT_ES_DURATION_PREFIX.test(source.slice(0, offset))
      return hMinutes && ptEsClock(hour, hMinutes, colonMinutes, period) && !isDuration ? ' ' : match
    })
  }
  let m
  if ((m = /(\d+(?:\.\d+)?)\s*(?:-|\s)?(?:minute|minutes|min|mins)\b/i.exec(text))) {
    return Math.round(Number(m[1]))
  }
  if ((m = /(\d+(?:\.\d+)?)\s*(?:-|\s)?(?:hour|hours|hr|hrs)\b/i.exec(text))) {
    return Math.round(Number(m[1]) * 60)
  }
  if ((m = /(\d+(?:\.\d+)?)\s*(?:分钟|分)/.exec(text))) {
    return Math.round(Number(m[1]))
  }
  if ((m = /(\d+(?:\.\d+)?)\s*(?:个)?小时/.exec(text))) {
    return Math.round(Number(m[1]) * 60)
  }
  if (/半(?:个)?小时/.test(text)) return 30
  return null
}

function detectTimeZoneHint(text, fallbackTz) {
  const warnings = []
  // Explicit IANA name like America/New_York or Asia/Shanghai
  const ianaMatches = text.match(/\b[A-Z][A-Za-z0-9_+-]+\/[A-Z][A-Za-z0-9_+-]+(?:\/[A-Z][A-Za-z0-9_+-]+)?\b/g) || []
  for (const candidate of ianaMatches) {
    if (isValidTimeZone(candidate)) {
      return { timeZone: candidate, explicit: true, warnings }
    }
  }
  // Chinese / unambiguous timezone names
  for (const [alias, tz] of Object.entries(TZ_ALIASES)) {
    const re = /^[a-z]+$/i.test(alias) ? new RegExp(`\\b${alias}\\b`, 'i') : new RegExp(alias)
    if (re.test(text)) {
      return { timeZone: tz, explicit: true, warnings }
    }
  }
  // Ambiguous timezone abbreviations like CST / IST / AST
  for (const [abbr, choices] of Object.entries(AMBIGUOUS_TZ_ABBR)) {
    const re = new RegExp(`\\b${abbr}\\b`, 'i')
    if (re.test(text)) {
      const preferred = choices.includes(fallbackTz) ? fallbackTz : choices[0]
      warnings.push({
        code: 'timezone-ambiguous',
        message: `Timezone "${abbr.toUpperCase()}" is ambiguous (${choices.join(' vs ')}); using ${preferred}`,
        choices,
      })
      return { timeZone: preferred, explicit: false, warnings }
    }
  }
  return { timeZone: fallbackTz, explicit: false, warnings }
}

function resolveWeekday(nowDateStr, targetDay, mode) {
  const base = parseDateString(nowDateStr)
  const dt = new Date(Date.UTC(base.year, base.month - 1, base.day))
  const currentDay = dt.getUTCDay()
  if (mode === 'next') {
    // Monday-based next week vs strictly +7 days ambiguity
    const mondayOffset = (currentDay + 6) % 7
    const targetMonOffset = (targetDay + 6) % 7
    const nextCalendarWeek = addDaysToDate(nowDateStr, 7 - mondayOffset + targetMonOffset)
    const upcoming = addDaysToDate(nowDateStr, ((targetDay - currentDay + 7) % 7) || 7)
    const alt = upcoming !== nextCalendarWeek ? upcoming : addDaysToDate(nextCalendarWeek, 7)
    return { date: nextCalendarWeek, alternate: alt, ambiguous: true }
  }
  if (mode === 'this') {
    const mondayOffset = (currentDay + 6) % 7
    const targetMonOffset = (targetDay + 6) % 7
    const sameWeek = addDaysToDate(nowDateStr, targetMonOffset - mondayOffset)
    const upcoming = addDaysToDate(nowDateStr, (targetDay - currentDay + 7) % 7)
    return { date: sameWeek >= nowDateStr ? sameWeek : upcoming, alternate: sameWeek < nowDateStr ? sameWeek : null, ambiguous: sameWeek < nowDateStr }
  }
  // Bare weekday (e.g. "Thursday" or "周四")
  const delta = (targetDay - currentDay + 7) % 7
  const upcoming = addDaysToDate(nowDateStr, delta)
  const following = addDaysToDate(upcoming, 7)
  return { date: upcoming, alternate: following, ambiguous: true }
}

// A date written without a year means the next time it happens; a range still running keeps its start year.
function resolveDates({ month, day, year }, { month: endMonth, day: endDay, year: endYear }, nowDateStr) {
  const wraps = endMonth < month ? 1 : 0
  const thisYear = parseDateString(nowDateStr).year
  const startYear = year ?? (endYear != null ? endYear - wraps : null)
  // February 29 may be up to eight years away, across a non-leap century year.
  const candidates = startYear != null ? [startYear] : Array.from({ length: 10 }, (_, i) => thisYear - 1 + i)
  for (const y of candidates) {
    const startDate = formatDateParts({ year: y, month, day })
    const endDate = formatDateParts({ year: endYear ?? y + wraps, month: endMonth, day: endDay })
    if (!parseDateString(startDate) || !parseDateString(endDate)) continue
    if (startYear == null && compareDateStrings(endDate, nowDateStr) < 0) continue
    return { startDate, endDate, rolled: startYear == null && y > thisYear }
  }
  return null
}

function datedResult(start, end, matched, nowDateStr, { range = false, zh = false } = {}) {
  const res = resolveDates(start, end, nowDateStr)
  if (!res && range) {
    // Do not drop an invalid range endpoint and reinterpret this as a single day.
    // Keep the invalid calendar fields so the draft cannot be saved until corrected.
    const wraps = end.month < start.month ? 1 : 0
    const startOccurrence = resolveDates(start, start, nowDateStr)?.startDate
    const endOccurrence = resolveDates(end, end, nowDateStr)?.startDate
    const year = start.year ?? (end.year != null ? end.year - wraps :
      startOccurrence ? parseDateString(startOccurrence).year :
        endOccurrence ? parseDateString(endOccurrence).year - wraps : parseDateString(nowDateStr).year)
    return {
      startDate: formatDateParts({ ...start, year }),
      endDate: formatDateParts({ ...end, year: end.year ?? year + wraps }),
      explicit: true, range: true, matched,
      warnings: [{ code: 'date-range-invalid', message: 'The stated date range is invalid; correct its endpoints.' }],
    }
  }
  if (!res) return null
  const warnings = []
  if (res.rolled) {
    const thisYear = formatDateParts({ year: parseDateString(nowDateStr).year, month: start.month, day: start.day })
    warnings.push({
      code: 'date-year-inferred',
      message: zh
        ? `日期「${matched}」未注明年份，已按 ${res.startDate} 解析，请确认`
        : `Date "${matched}" has no year; using ${res.startDate}. Please confirm`,
      choices: [res.startDate, thisYear].filter(parseDateString),
    })
  }
  return { startDate: res.startDate, endDate: res.endDate, explicit: true, range, matched, warnings }
}

function extractDates(text, nowDateStr) {
  const warnings = []

  // 1. Explicit ISO / slash date range: 2026-05-01 to 2026-05-03 or 2026/05/01 - 2026/05/03
  let m = /(\d{4})[-/](\d{1,2})[-/](\d{1,2})\s*(?:to|until|-|~|–|—|至|到)\s*(?:(\d{4})[-/])?(\d{1,2})[-/](\d{1,2})/i.exec(text)
  if (m) {
    const start = formatDateParts({ year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) })
    const end = formatDateParts({ year: Number(m[4] || m[1]), month: Number(m[5]), day: Number(m[6]) })
    return { startDate: start, endDate: end, explicit: true, range: true, matched: m[0], warnings }
  }

  const num = (v) => (v == null ? undefined : Number(v))

  // 2. Explicit Chinese date range: 2026年5月1日至5月3日
  m = /(?:(\d{4})年)?(\d{1,2})月(\d{1,2})[日号]\s*(?:至|到|-|~|—)\s*(?:(\d{4})年)?(?:(\d{1,2})月)?(\d{1,2})[日号]/.exec(text)
  if (m) {
    return datedResult(
      { year: num(m[1]), month: Number(m[2]), day: Number(m[3]) },
      { year: num(m[4]), month: Number(m[5] || m[2]), day: Number(m[6]) },
      m[0], nowDateStr, { range: true, zh: true },
    )
  }

  // 3. English Month Day range: May 1 - May 3, 2026 or May 1 - 3, 2026
  m = /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{1,2})(?:st|nd|rd|th)?\s*(?:-|–|—|to)\s*(?:(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+)?(\d{1,2})(?:st|nd|rd|th)?(?:,?\s*(\d{4}))?\b(?!:\d|\s*(?:am|pm)\b)/i.exec(text)
  if (m) {
    const month = MONTHS_EN[m[1].toLowerCase()]
    return datedResult(
      { month, day: Number(m[2]) },
      { year: num(m[5]), month: m[3] ? MONTHS_EN[m[3].toLowerCase()] : month, day: Number(m[4]) },
      m[0], nowDateStr, { range: true },
    )
  }

  // Portuguese / Spanish range: de 30 de dezembro a 2 de janeiro, 5 al 7 de enero
  m = wordRe(`${PT_ES_DAY}(?: de (${PT_ES_MONTH})(?: de (\\d{4}))?)?\\s*(?:a|até|al|hasta|-|–|—)\\s*${PT_ES_DAY} de (${PT_ES_MONTH})(?: de (\\d{4}))?`).exec(text)
  if (m) {
    const month = MONTHS_PT_ES[m[5].toLowerCase()]
    const start = { year: num(m[3]), month: m[2] ? MONTHS_PT_ES[m[2].toLowerCase()] : month, day: Number(m[1]) }
    const end = { year: num(m[6]), month, day: Number(m[4]) }
    return datedResult(start, end, m[0], nowDateStr, { range: true })
  }

  const single = (month, day, year, matched, options) => {
    const date = { year: num(year), month, day: Number(day) }
    const res = datedResult(date, date, matched, nowDateStr, options)
    if (res) return res
    // Keep impossible dates editable instead of falling through to today.
    const raw = formatDateParts({ ...date, year: date.year ?? parseDateString(nowDateStr).year })
    return { startDate: raw, endDate: raw, explicit: true, range: false, matched, warnings }
  }

  // 4. Single ISO / slash date: 2026-03-08
  m = /\b(\d{4})[-/](\d{1,2})[-/](\d{1,2})\b/.exec(text)
  if (m) return single(Number(m[2]), m[3], m[1], m[0])

  // 5. Single Chinese date: 2026年5月12日 or 5月12日
  m = /(?:(\d{4})年)?(\d{1,2})月(\d{1,2})[日号]/.exec(text)
  if (m) return single(Number(m[2]), m[3], m[1], m[0], { zh: true })

  // 6. Single English date: March 8, 2026 or 8 March 2026
  m = /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s*(\d{4}))?\b/i.exec(text)
  if (m) return single(MONTHS_EN[m[1].toLowerCase()], m[2], m[3], m[0])
  m = /\b(\d{1,2})(?:st|nd|rd|th)?\s+(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)(?:,?\s*(\d{4}))?\b/i.exec(text)
  if (m) return single(MONTHS_EN[m[2].toLowerCase()], m[1], m[3], m[0])

  // Portuguese / Spanish: 5 de janeiro (de 2027), then 12/01/2027
  m = wordRe(`${PT_ES_DAY} de (${PT_ES_MONTH})(?: de (\\d{4}))?`).exec(text)
  if (m) return single(MONTHS_PT_ES[m[2].toLowerCase()], m[1], m[3], m[0])
  m = /(?<![\d/])(\d{1,2})\/(\d{1,2})\/(\d{4})(?![\d/])/.exec(text)
  // Day-first only when the text cannot be read as month-first.
  if (m && (Number(m[1]) > 12 || PT_ES_SIGNAL.test(text))) {
    return single(Number(m[2]), m[1], m[3], m[0])
  }

  // 7. Relative Chinese dates: 大后天 / 后天 / 明天 / 今天
  if (/大后天/.test(text)) {
    const d = addDaysToDate(nowDateStr, 3)
    return { startDate: d, endDate: d, explicit: false, range: false, matched: '大后天', warnings }
  }
  if (/后天/.test(text)) {
    const d = addDaysToDate(nowDateStr, 2)
    return { startDate: d, endDate: d, explicit: false, range: false, matched: '后天', warnings }
  }
  if (wordRe('depois de amanhã|pasado mañana').test(text)) {
    const d = addDaysToDate(nowDateStr, 2)
    return { startDate: d, endDate: d, explicit: false, range: false, matched: 'pasado mañana', warnings }
  }
  // "de la mañana", "esta mañana" mean morning, not tomorrow.
  if (/明天|明日|\btomorrow\b/i.test(text) || wordRe('amanhã|(?<!(?<!\\p{L})(?:la|esta|una|cada|media) )mañana').test(text)) {
    const d = addDaysToDate(nowDateStr, 1)
    return { startDate: d, endDate: d, explicit: false, range: false, matched: 'tomorrow', warnings }
  }
  if (/今天|今日|\btoday\b/i.test(text) || wordRe('hoje|hoy').test(text)) {
    return { startDate: nowDateStr, endDate: nowDateStr, explicit: false, range: false, matched: 'today', warnings }
  }

  // 8. Relative Chinese weekday: 下周三 / 本周五 / 周四
  m = /(下|本|这)?(?:周|星期)([日天一二三四五六])/.exec(text)
  if (m) {
    const mode = m[1] === '下' ? 'next' : m[1] ? 'this' : 'bare'
    const res = resolveWeekday(nowDateStr, WEEKDAYS_ZH[m[2]], mode)
    if (res.ambiguous) {
      warnings.push({
        code: mode === 'next' ? 'relative-next-week-ambiguous' : 'relative-weekday-ambiguous',
        message: `相对日期「${m[0]}」存在歧义，已暂定为 ${res.date}（备选 ${res.alternate}），请确认`,
        choices: [res.date, res.alternate].filter(Boolean),
      })
    }
    return { startDate: res.date, endDate: res.date, explicit: false, range: false, matched: m[0], warnings }
  }

  // 9. Relative English weekday: next Friday / this Thursday / Thursday
  m = /\b(?:(next|this)\s+)?(sunday|monday|tuesday|wednesday|thursday|friday|saturday|sun|mon|tue|tues|wed|thu|thur|thurs|fri|sat)\b/i.exec(text)
  if (m) {
    const mode = m[1] ? m[1].toLowerCase() : 'bare'
    const res = resolveWeekday(nowDateStr, WEEKDAYS_EN[m[2].toLowerCase()], mode)
    if (res.ambiguous) {
      warnings.push({
        code: mode === 'next' ? 'relative-next-week-ambiguous' : 'relative-weekday-ambiguous',
        message: `Relative date "${m[0]}" may refer to ${res.date} or ${res.alternate}; please confirm`,
        choices: [res.date, res.alternate].filter(Boolean),
      })
    }
    return { startDate: res.date, endDate: res.date, explicit: false, range: false, matched: m[0], warnings }
  }

  // 10. Portuguese / Spanish weekday. "domingo" is also a name, so it needs another pt/es word.
  m = wordRe('(?:(próxim[oa]|est[ea]|nest[ea]) )?(domingo|lunes|martes|miércoles|jueves|viernes|sábado|(?:segunda|terça|quarta|quinta|sexta)[- ]feira)( que (?:vem|viene))?').exec(text)
  if (m && (m[2].toLowerCase() !== 'domingo' || PT_ES_SIGNAL.test(text))) {
    const mode = m[3] || /^próx/i.test(m[1] || '') ? 'next' : m[1] ? 'this' : 'bare'
    const res = resolveWeekday(nowDateStr, WEEKDAYS_PT_ES[m[2].toLowerCase().replace(' ', '-')], mode)
    if (res.ambiguous) {
      warnings.push({
        code: mode === 'next' ? 'relative-next-week-ambiguous' : 'relative-weekday-ambiguous',
        message: `Relative date "${m[0]}" may refer to ${res.date} or ${res.alternate}; please confirm`,
        choices: [res.date, res.alternate].filter(Boolean),
      })
    }
    return { startDate: res.date, endDate: res.date, explicit: false, range: false, matched: m[0], warnings }
  }

  warnings.push({
    code: 'date-inferred-today',
    message: `No explicit date found; defaulted to ${nowDateStr}`,
  })
  return { startDate: nowDateStr, endDate: nowDateStr, explicit: false, range: false, matched: '', warnings }
}

function applyChinesePeriod(hour, period) {
  if (!period) return { hour, ambiguous: hour >= 1 && hour <= 11 }
  if (period === '凌晨') return { hour: hour === 12 ? 0 : hour, ambiguous: false }
  if (period === '早上' || period === '上午') return { hour: hour === 12 ? 0 : hour, ambiguous: false }
  if (period === '中午') return { hour: hour < 11 ? hour + 12 : hour, ambiguous: false }
  if (period === '下午' || period === '傍晚' || period === '晚上' || period === '晚') {
    return { hour: hour < 12 ? hour + 12 : hour, ambiguous: false }
  }
  return { hour, ambiguous: false }
}

function applyEnglishMeridiem(hour, mer, explicitTwoDigit) {
  if (mer) {
    const lower = mer.toLowerCase()
    if (lower === 'pm') return { hour: hour < 12 ? hour + 12 : hour, ambiguous: false }
    if (lower === 'am') return { hour: hour === 12 ? 0 : hour, ambiguous: false }
  }
  // 24h explicit like 09:30 or 17:00 is unambiguous; bare 3:00 (1..11 without leading 0) is ambiguous
  const ambiguous = !explicitTwoDigit && hour >= 1 && hour <= 11
  return { hour, ambiguous }
}

// 15h, 14h30, 14h30min, 14h y 30, 15:00, "3 da tarde". A bare number is not a time.
const PT_ES_CLOCK = String.raw`(\d{1,2})(?:h(?:(?:\s+[ey]\s+(?=(?:15|30|45)(?!\s+\p{L}{4,})))?(\d{2})(?:min|m)?)?(?![\p{L}\p{N}])|:(\d{2})h?)?(?!\s*[ap]\.?m(?![\p{L}]))(?:\s+(?:da|de la)\s+(manhã|mañana|tarde|noite|noche|madrugada))?`

const PT_ES_DURATION_PREFIX = /(?<!\p{L})(?:de|por|durante|em|en|dura)\s+$/iu

function ptEsClock(hourRaw, hMinutes, colonMinutes, period) {
  let hour = Number(hourRaw)
  const minute = Number(hMinutes ?? colonMinutes ?? 0)
  const p = period?.toLowerCase()
  if (p === 'tarde' && hour < 12) hour += 12
  else if ((p === 'noite' || p === 'noche') && hour >= 5 && hour <= 12) hour = (hour + 12) % 24
  else if ((p === 'manhã' || p === 'mañana' || p === 'madrugada') && hour === 12) hour = 0
  return hour <= 23 && minute <= 59 ? { hour, minute } : null
}

// Keep the raw invalid hour/minute in the draft so normal validation can
// block Save instead of replacing an explicit clock with a default.
function ptEsDraftTime(hourRaw, hMinutes, colonMinutes, parsed) {
  return formatTimeParts(parsed ?? { hour: Number(hourRaw), minute: Number(hMinutes ?? colonMinutes ?? 0) })
}

function extractPtEsTimes(text, durationMinutes) {
  if (!PT_ES_SIGNAL.test(text)) return null
  const marked = (s) => /h|:|da |de la /i.test(s)

  const rangeRe = new RegExp(String.raw`(?<![\p{L}\p{N}:/.,-])(${PT_ES_CLOCK})\s*(?:às|as|a las|a la|até(?: às| as)?|hasta(?: las)?|a|-|–|—|~)\s*(${PT_ES_CLOCK})(?![\p{L}\p{N}:/])`, 'giu')
  // "das 2 às 4h" is a range, but "dia 5 às 15h" and "sala 2 às 15h" are not.
  const opensRange = (r) => /(?<!\p{L})(?:das?|de|de las?|entre|desde)\s+$/iu.test(text.slice(0, r.index))
  const range = [...text.matchAll(rangeRe)].find((r) =>
    !/(?<!\p{L})(?:por|durante|dura)\s+$/iu.test(text.slice(0, r.index)) &&
    (marked(r[1]) || (opensRange(r) &&
      (marked(r[6]) || /(?<!\p{L})(?:das|de las)\s+$/iu.test(text.slice(0, r.index))))))
  if (range) {
    // "de 2 a 4 de la tarde": the period applies to both ends.
    const inherited = !range[5] && Number(range[2]) <= Number(range[7]) ? range[10] : range[5]
    const start = ptEsClock(range[2], range[3], range[4], inherited)
    const end = ptEsClock(range[7], range[8], range[9], range[10])
    return {
      allDay: false,
      startTime: ptEsDraftTime(range[2], range[3], range[4], start),
      endTime: ptEsDraftTime(range[7], range[8], range[9], end),
      nextDayEnd: Boolean(start && end && end.hour * 60 + end.minute <= start.hour * 60 + start.minute),
      matched: range[0],
      warnings: [],
    }
  }

  for (const m of text.matchAll(new RegExp(String.raw`(?<![\p{L}\p{N}:/.,-])${PT_ES_CLOCK}`, 'giu'))) {
    const [matched, hourRaw, hMinutes, colonMinutes, period] = m
    const hNotation = /^\d+h/i.test(matched)
    // "reunião de 2h" is a duration.
    if (!period && PT_ES_DURATION_PREFIX.test(text.slice(0, m.index))) continue
    const start = ptEsClock(hourRaw, hMinutes, colonMinutes, period)
    // Valid colon times without a period use the generic rule below. Invalid
    // ones must not fall through and be silently treated as all-day.
    if (!period && !hNotation && !(colonMinutes != null && !start)) continue
    return {
      allDay: false,
      startTime: ptEsDraftTime(hourRaw, hMinutes, colonMinutes, start),
      endTime: null,
      durationMinutes: durationMinutes || 60,
      nextDayEnd: false,
      matched,
      warnings: [],
    }
  }
  // "às 15", "a las 8 horas". A bare "às 8" could be morning or evening, and "às 15 pessoas" is not a time.
  const at = /(?<!\p{L})(?:às|a las)\s+(\d{1,2})(\s+horas?)?(?=\s*(?:$|[.,;!?)]|(?:de|do|da|no|na|em|en|el|com|con|hoje|hoy|amanhã|mañana|(por|durante|dura))(?!\p{L})))/iu.exec(text)
  const hour = Number(at?.[1])
  if (at && (!at[3] || durationMinutes) && (at[2] || hour > 12)) {
    return {
      allDay: false,
      startTime: formatTimeParts({ hour, minute: 0 }),
      endTime: null,
      durationMinutes: durationMinutes || 60,
      nextDayEnd: false,
      matched: at[0],
      warnings: [],
    }
  }
  return null
}

function extractTimes(text, durationMinutes, matchedDate = '') {
  const warnings = []
  const allDayHint = /\b(?:all[\s-]?day)\b|全天|一整天/i.test(text)
  if (allDayHint) {
    return { allDay: true, startTime: null, endTime: null, nextDayEnd: false, warnings }
  }

  // Chinese range with optional periods & 次日/第二天: e.g. 晚上10点到次日凌晨1点, 下午2:30-4:00, 下午2点半到4点
  let m = /(凌晨|早上|上午|中午|下午|傍晚|晚上|晚)?\s*(\d{1,2})(?:[:：点时](\d{1,2})?|[:：点时]?(半))分?\s*(?:至|到|-|~|–|—)\s*(次日|第二天|明天)?\s*(凌晨|早上|上午|中午|下午|傍晚|晚上|晚)?\s*(\d{1,2})(?:[:：点时](\d{1,2})?|[:：点时]?(半))分?/.exec(text)
  if (m && (/[点时:：半]/.test(m[0]))) {
    const p1 = m[1] || ''
    const p2 = m[6] || (m[5] ? '' : p1)
    const h1Raw = Number(m[2]), min1 = m[4] ? 30 : Number(m[3] || 0)
    const h2Raw = Number(m[7]), min2 = m[9] ? 30 : Number(m[8] || 0)
    if (h1Raw <= 23 && min1 <= 59 && h2Raw <= 23 && min2 <= 59) {
      const s = applyChinesePeriod(h1Raw, p1)
      let e = applyChinesePeriod(h2Raw, p2)
      let nextDayEnd = Boolean(m[5])
      if (!nextDayEnd && e.hour * 60 + min2 <= s.hour * 60 + min1) {
        if (!m[6] && !p1 && e.hour < 12 && e.hour + 12 > s.hour) {
          e = { hour: e.hour + 12, ambiguous: false }
        } else {
          nextDayEnd = true
        }
      }
      if (s.ambiguous && !p1 && !m[2].startsWith('0')) {
        warnings.push({
          code: 'meridiem-ambiguous',
          message: `时间「${m[0]}」未注明上午/下午，请确认 24 小时制时间`,
        })
      }
      return {
        allDay: false,
        startTime: formatTimeParts({ hour: s.hour, minute: min1 }),
        endTime: formatTimeParts({ hour: e.hour, minute: min2 }),
        nextDayEnd,
        matched: m[0],
        warnings,
      }
    }
  }

  const ptEs = extractPtEsTimes(text, durationMinutes)
  if (ptEs) return ptEs

  // In "Feb 5 - 00:30" the 5 belongs to the date, not a time range.
  // English / 24h range: 09:30 - 11:00, 2:30 PM to 4:00 PM, 22:00 - 01:30
  m = /\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*(?:-|–|—|~|to)\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i.exec(text.replace(matchedDate, ' '))
  if (m && (m[2] != null || m[3] || m[5] != null || m[6])) {
    const h1Raw = Number(m[1]), min1 = Number(m[2] || 0)
    const h2Raw = Number(m[4]), min2 = Number(m[5] || 0)
    if (h1Raw <= 23 && min1 <= 59 && h2Raw <= 23 && min2 <= 59) {
      const mer1 = m[3] || (!m[3] && m[6] && h1Raw <= h2Raw ? m[6] : '')
      const s = applyEnglishMeridiem(h1Raw, mer1, m[1].length === 2 && m[1].startsWith('0'))
      const e = applyEnglishMeridiem(h2Raw, m[6] || '', m[4].length === 2 && m[4].startsWith('0'))
      const nextDayEnd = e.hour * 60 + min2 <= s.hour * 60 + min1
      if (s.ambiguous) {
        warnings.push({
          code: 'meridiem-ambiguous',
          message: `Time "${m[0]}" has no AM/PM indicator; interpreted as ${formatTimeParts({ hour: s.hour, minute: min1 })}`,
        })
      }
      return {
        allDay: false,
        startTime: formatTimeParts({ hour: s.hour, minute: min1 }),
        endTime: formatTimeParts({ hour: e.hour, minute: min2 }),
        nextDayEnd,
        matched: m[0],
        warnings,
      }
    }
  }

  // Single Chinese time: 下午3点半, 上午9点, 晚上8:15
  m = /(凌晨|早上|上午|中午|下午|傍晚|晚上|晚)?\s*(\d{1,2})(?:[:：](\d{2})|[点时](\d{1,2})?分?|[点时](半))/.exec(text)
  if (m && (m[1] || m[3] != null || /[点时半]/.test(m[0]))) {
    const hRaw = Number(m[2])
    const min = m[5] ? 30 : Number(m[3] ?? m[4] ?? 0)
    if (hRaw <= 23 && min <= 59) {
      const s = applyChinesePeriod(hRaw, m[1])
      if (s.ambiguous && !m[2].startsWith('0')) {
        warnings.push({
          code: 'meridiem-ambiguous',
          message: `时间「${m[0]}」未注明上午/下午，已按 ${formatTimeParts({ hour: s.hour, minute: min })} 解析`,
        })
      }
      return {
        allDay: false,
        startTime: formatTimeParts({ hour: s.hour, minute: min }),
        endTime: null,
        durationMinutes: durationMinutes || 60,
        nextDayEnd: false,
        matched: m[0],
        warnings,
      }
    }
  }

  // Single English / 24h time: 09:30, 3:00 PM, 3 PM, 3:00
  m = /\b(\d{1,2})(?::(\d{2}))\s*(am|pm)?\b|\b(\d{1,2})\s*(am|pm)\b/i.exec(text)
  if (m) {
    const hStr = m[1] ?? m[4]
    const hRaw = Number(hStr)
    const min = Number(m[2] ?? 0)
    const mer = m[3] ?? m[5] ?? ''
    if (hRaw <= 23 && min <= 59) {
      const s = applyEnglishMeridiem(hRaw, mer, hStr.length === 2 && hStr.startsWith('0'))
      if (s.ambiguous) {
        warnings.push({
          code: 'meridiem-ambiguous',
          message: `Time "${m[0]}" has no AM/PM indicator; interpreted as ${formatTimeParts({ hour: s.hour, minute: min })}`,
        })
      }
      return {
        allDay: false,
        startTime: formatTimeParts({ hour: s.hour, minute: min }),
        endTime: null,
        durationMinutes: durationMinutes || 60,
        nextDayEnd: false,
        matched: m[0],
        warnings,
      }
    }
  }

  return { allDay: true, startTime: null, endTime: null, nextDayEnd: false, warnings }
}

function extractLocation(text) {
  let m
  const trimField = (raw) =>
    raw.split(/\s+(?:参会人|邀请|时间|地点|位置|备注|主题|Attendees?|Location|Venue|Where|Time|Notes)\s*[:：]/i)[0].trim()
  if ((m = /(?:地点|位置|会议室|地址)\s*[:：]\s*([^\n，,;；]+)/.exec(text))) {
    return trimField(m[1])
  }
  if ((m = /\b(?:Location|Venue|Where|Room)\s*:\s*([^\n,;]+)/i.exec(text))) {
    return trimField(m[1])
  }
  if ((m = /(?:^|\s)@\s*([A-Za-z0-9\u4e00-\u9fff][^\n,;]{1,60})/.exec(text))) {
    const cand = trimField(m[1])
    if (!cand.includes('.com') && !cand.includes('.org') && !cand.includes('.io')) return cand
  }
  return ''
}

export function normalizeAttendees(input) {
  if (!input) return []
  const list = Array.isArray(input)
    ? input
    : typeof input === 'string'
      ? input.split(/[\n,;，；]+/).map((s) => s.trim()).filter(Boolean)
      : []
  const seen = new Set()
  const result = []
  for (const item of list) {
    let email = '', name = ''
    if (typeof item === 'string') {
      const angle = /^(.*)<([^<>\s]+@[^<>\s]+\.[^<>\s]+)>$/.exec(item.trim())
      if (angle) {
        name = angle[1].trim().replace(/^["']|["']$/g, '')
        email = angle[2].trim().toLowerCase()
      } else if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(item.trim())) {
        email = item.trim().toLowerCase()
      }
    } else if (item && typeof item === 'object' && typeof item.email === 'string') {
      email = item.email.trim().toLowerCase()
      name = typeof item.name === 'string' ? item.name.trim() : ''
    }
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || seen.has(email)) continue
    seen.add(email)
    result.push({ email, ...(name ? { name } : {}) })
  }
  return result
}

function extractAttendees(text) {
  const found = []
  for (const m of text.matchAll(/(?:([A-Za-z\u4e00-\u9fff][A-Za-z\u4e00-\u9fff .'-]{0,40})\s*)?<([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})>|([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/g)) {
    const email = (m[2] || m[3] || '').toLowerCase()
    const name = (m[1] || '').trim()
    if (email) found.push({ email, ...(name ? { name } : {}) })
  }
  return normalizeAttendees(found)
}

function detectKind(text, defaultKind) {
  if (defaultKind === 'event' || defaultKind === 'reminder') return defaultKind
  if (/提醒我|别忘了|记得要?|待办|\bremind(?:\s+me)?\b|\btodo\b|\bdue\b/i.test(text)) return 'reminder'
  return 'event'
}

function deriveTitle(text, fallbackTitle = '') {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  let raw = lines[0] || fallbackTitle || ''
  raw = raw
    .replace(/^(?:请)?(?:提醒我|帮我(?:创建|添加|记一下)?|记得|别忘了|remind\s+me\s+(?:to\s+)?)/i, '')
    .replace(/(?:地点|位置|地址|Location|Venue)\s*[:：]\s*[^\n，,;；]+?(?=\s+(?:参会人|邀请|时间|备注|主题|Attendees?|Time|Notes)\s*[:：]|[\n，,;；]|$)/gi, '')
    .replace(/(?:参会人|邀请|Attendees?)\s*[:：]\s*(?:[^\n<>]*<[^>\s]+>[\s,，;；]*)+/gi, '')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '')
    .replace(/(?:20\d{2}[-/年]\d{1,2}[-/月]\d{1,2}[日号]?|\d{1,2}月\d{1,2}[日号])/g, '')
    .replace(/(?:大后天|后天|明天|明日|今天|今日|次日|第二天)/g, '')
    .replace(/(?:下|本|这)?(?:周|星期)[日天一二三四五六]/g, '')
    .replace(/(?:凌晨|早上|上午|中午|下午|傍晚|晚上|晚)?\s*\d{1,2}(?:[:：]\d{2}|[点时]\d{0,2}[分半]?)\s*(?:(?:至|到|-|~|–|—)\s*(?:次日|第二天|明天)?\s*(?:凌晨|早上|上午|中午|下午|傍晚|晚上|晚)?\s*\d{1,2}(?:[:：]\d{2}|[点时]\d{0,2}[分半]?))?/g, '')
    .replace(/\b(?:today|tomorrow|(?:next|this)\s+(?:sun|mon|tue|tues|wed|thu|thur|thurs|fri|sat)[a-z]*)\b/gi, '')
    .replace(/\b\d{1,2}(?::\d{2})?\s*(?:am|pm)?\s*(?:-|–|—|~|to)\s*\d{1,2}(?::\d{2})?\s*(?:am|pm)?\b/gi, '')
    .replace(/\b\d{1,2}:\d{2}\s*(?:am|pm)?\b|\b\d{1,2}\s*(?:am|pm)\b/gi, '')
    .replace(/\b(?:America|Asia|Europe|Pacific|Africa|Australia)\/[A-Za-z0-9_+-]+\b/g, '')
    .replace(/\b(?:UTC|GMT|EST|EDT|PST|PDT|CST|CDT|JST|HKT|SGT|all[\s-]?day)\b|全天|一整天/gi, '')
    .replace(/^[\s,，:：\-–—·/]+|[\s,，:：\-–—·/]+$/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
  return (raw || fallbackTitle || 'Untitled').slice(0, 140)
}

export function normalizeCalendarDraft(input = {}, { now = new Date(), defaultTz = defaultTimeZone() } = {}) {
  const kind = input.kind === 'reminder' ? 'reminder' : 'event'
  const errors = []
  const warnings = Array.isArray(input.warnings) ? input.warnings.map((w) => ({ ...w })) : []
  const rawTz = typeof input.timeZone === 'string' && input.timeZone.trim() ? input.timeZone.trim() : defaultTz
  const tzValid = isValidTimeZone(rawTz)
  const timeZone = tzValid ? rawTz : defaultTz
  if (!tzValid) errors.push({ code: 'INVALID_TIMEZONE', message: `Invalid time zone: ${rawTz}` })

  const nowParts = getZonedParts(now, timeZone)
  const todayStr = formatDateParts(nowParts)
  const title = typeof input.title === 'string' ? input.title.trim() : ''
  if (!title) errors.push({ code: 'EMPTY_TITLE', message: 'Title is required' })

  const allDay = Boolean(input.allDay)
  const dstDisambiguation = input.dstDisambiguation === 'later' ? 'later' : 'earlier'
  const attendees = normalizeAttendees(input.attendees)
  const location = typeof input.location === 'string' ? input.location.trim() : ''
  const notes = typeof input.notes === 'string' ? input.notes.trim() : ''
  const url = typeof input.url === 'string' ? input.url.trim() : ''
  const calendarId = typeof input.calendarId === 'string' ? input.calendarId.trim() : ''
  const calendarName = typeof input.calendarName === 'string' ? input.calendarName.trim() : ''
  const priority = [0, 1, 5, 9].includes(Number(input.priority)) ? Number(input.priority) : 0

  if (kind === 'reminder') {
    const dueDate = input.dueDate ?? input.startDate ?? todayStr
    const dp = parseDateString(dueDate)
    const hasDueTime = !allDay && Boolean(input.dueTime || input.startTime)
    let dueTime = hasDueTime ? (input.dueTime || input.startTime) : null
    let dueIso = null
    let dstStatus = 'exact'
    let dstAlternatives = []
    if (!dp) {
      errors.push({ code: 'INVALID_TIME', message: 'Invalid reminder due date' })
    } else if (hasDueTime) {
      const tp = parseTimeString(dueTime)
      if (!tp) {
        errors.push({ code: 'INVALID_TIME', message: 'Invalid reminder due date or time' })
      } else if (tzValid) {
        const resolved = zonedWallTimeToUtc({ ...dp, ...tp }, timeZone, { disambiguation: dstDisambiguation })
        dueIso = resolved.iso
        dstStatus = resolved.dstStatus
        dstAlternatives = resolved.alternatives
        if (resolved.dstStatus === 'gap') {
          dueTime = formatTimeParts(resolved.wallParts)
          warnings.push({
            code: 'dst-gap',
            message: `${formatTimeParts(tp)} does not exist in ${timeZone} (DST spring-forward); adjusted to ${dueTime}`,
          })
        } else if (resolved.dstStatus === 'ambiguous') {
          warnings.push({
            code: 'dst-ambiguous',
            message: `${formatTimeParts(tp)} occurs twice in ${timeZone} (DST fall-back); choose earlier or later offset`,
            choices: resolved.alternatives,
          })
        }
      }
    }
    return {
      kind: 'reminder',
      title,
      allDay: !hasDueTime,
      timeZone,
      dueDate,
      dueTime,
      hasDueTime,
      dueIso,
      startDate: dueDate,
      startTime: dueTime,
      endDate: dueDate,
      endTime: dueTime,
      startIso: dueIso,
      endIso: dueIso,
      crossesDay: false,
      dstDisambiguation,
      dstStatus,
      dstAlternatives,
      priority,
      location,
      notes,
      url,
      calendarId,
      calendarName,
      attendees,
      hasInvites: attendees.length > 0,
      warnings: dedupeWarnings(warnings),
      errors,
    }
  }

  // Event normalization
  // Missing fields may default, but explicitly invalid dates must stay
  // visible to validation (including after unrelated edits to the draft).
  const startDate = typeof input.startDate === 'string' ? input.startDate : todayStr
  let endDate = typeof input.endDate === 'string' ? input.endDate : startDate
  const dpStart = parseDateString(startDate)
  const dpEnd = parseDateString(endDate)
  if (!dpStart) errors.push({ code: 'INVALID_START', message: 'Invalid event start date' })
  if (!dpEnd) errors.push({ code: 'INVALID_END', message: 'Invalid event end date' })
  if (allDay) {
    if (dpStart && dpEnd && compareDateStrings(endDate, startDate) < 0) {
      errors.push({ code: 'INVALID_RANGE', message: 'End date must be on or after start date' })
    }
    const crossesDay = endDate !== startDate
    return {
      kind: 'event',
      title,
      allDay: true,
      timeZone,
      startDate,
      startTime: null,
      endDate,
      endTime: null,
      startIso: null,
      endIso: null,
      exclusiveEndDate: addDaysToDate(endDate, 1),
      crossesDay,
      dstDisambiguation,
      dstStatus: 'exact',
      dstAlternatives: [],
      location,
      notes,
      url,
      calendarId,
      calendarName,
      attendees,
      hasInvites: attendees.length > 0,
      warnings: dedupeWarnings(warnings),
      errors,
    }
  }

  const startTimeRaw = input.startTime ?? '09:00'
  const tpStart = parseTimeString(startTimeRaw)
  if (dpStart && !tpStart) {
    errors.push({ code: 'INVALID_START', message: 'Invalid event start date or time' })
  }

  let resolvedStart = null
  let startTime = startTimeRaw
  let finalStartDate = startDate
  let dstStatus = 'exact'
  let dstAlternatives = []

  if (dpStart && tpStart && tzValid) {
    resolvedStart = zonedWallTimeToUtc({ ...dpStart, ...tpStart }, timeZone, { disambiguation: dstDisambiguation })
    dstStatus = resolvedStart.dstStatus
    dstAlternatives = resolvedStart.alternatives
    if (resolvedStart.dstStatus === 'gap') {
      finalStartDate = formatDateParts(resolvedStart.wallParts)
      startTime = formatTimeParts(resolvedStart.wallParts)
      warnings.push({
        code: 'dst-gap',
        message: `${formatTimeParts(tpStart)} does not exist in ${timeZone} (DST spring-forward); adjusted to ${startTime}`,
      })
    } else if (resolvedStart.dstStatus === 'ambiguous') {
      warnings.push({
        code: 'dst-ambiguous',
        message: `${formatTimeParts(tpStart)} occurs twice in ${timeZone} (DST fall-back); choose earlier or later offset`,
        choices: resolvedStart.alternatives,
      })
    }
  }

  // A range with one clock ends at the same local time on its stated last day.
  let endTime = input.endTime ?? (resolvedStart && dpEnd && endDate !== startDate ? startTime : null)
  let resolvedEnd = null
  if (endTime == null && resolvedStart && dpEnd) {
    const duration = Number.isFinite(Number(input.durationMinutes)) && Number(input.durationMinutes) > 0
      ? Number(input.durationMinutes)
      : 60
    const computed = addMinutesZoned(finalStartDate, startTime, duration, timeZone, { disambiguation: dstDisambiguation })
    endDate = computed.endDate
    endTime = computed.endTime
    resolvedEnd = computed.end
    if (computed.dstShiftMinutes) {
      warnings.push({
        code: 'dst-transition-crossed',
        message: `Event crosses a DST transition (${computed.dstShiftMinutes > 0 ? '+' : ''}${computed.dstShiftMinutes} min) in ${timeZone}`,
      })
    }
  } else if (endTime != null && tzValid && dpEnd) {
    const tpEnd = parseTimeString(endTime)
    if (!tpEnd) {
      errors.push({ code: 'INVALID_END', message: 'Invalid event end date or time' })
    } else {
      resolvedEnd = zonedWallTimeToUtc({ ...dpEnd, ...tpEnd }, timeZone, { disambiguation: dstDisambiguation })
      if (resolvedEnd.dstStatus === 'gap') {
        endDate = formatDateParts(resolvedEnd.wallParts)
        endTime = formatTimeParts(resolvedEnd.wallParts)
        warnings.push({
          code: 'dst-gap',
          message: `End time ${formatTimeParts(tpEnd)} does not exist in ${timeZone} (DST spring-forward); adjusted to ${endTime}`,
        })
      }
      if (resolvedStart && resolvedEnd.ms <= resolvedStart.ms) {
        errors.push({ code: 'INVALID_RANGE', message: 'End time must be after start time' })
      } else if (resolvedStart && resolvedEnd.offsetMinutes !== resolvedStart.offsetMinutes) {
        const diff = resolvedEnd.offsetMinutes - resolvedStart.offsetMinutes
        warnings.push({
          code: 'dst-transition-crossed',
          message: `Event crosses a DST transition (${diff > 0 ? '+' : ''}${diff} min) in ${timeZone}`,
        })
      }
    }
  }

  const crossesDay = endDate !== finalStartDate
  if (crossesDay) {
    warnings.push({
      code: 'crosses-day',
      message: `Event spans multiple days (${finalStartDate} → ${endDate})`,
    })
  }

  return {
    kind: 'event',
    title,
    allDay: false,
    timeZone,
    startDate: finalStartDate,
    startTime,
    endDate,
    endTime,
    startIso: resolvedStart?.iso ?? null,
    endIso: resolvedEnd?.iso ?? null,
    crossesDay,
    dstDisambiguation,
    dstStatus,
    dstAlternatives,
    location,
    notes,
    url,
    calendarId,
    calendarName,
    attendees,
    hasInvites: attendees.length > 0,
    warnings: dedupeWarnings(warnings),
    errors,
  }
}

function dedupeWarnings(warnings) {
  const seen = new Set()
  const out = []
  for (const w of warnings) {
    const key = `${w.code}|${w.message}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(w)
  }
  return out
}

export function extractCalendarDrafts({
  text = '',
  html = '',
  selection = '',
  pageTitle = '',
  pageUrl = '',
  now = new Date(),
  timeZone = defaultTimeZone(),
  defaultKind = null,
} = {}) {
  const tzBase = isValidTimeZone(timeZone) ? timeZone : defaultTimeZone()
  const parsedHtml = html ? parseHtmlBlocks(html) : null
  const contextText = [pageTitle, parsedHtml?.headerText, parsedHtml?.fullText].filter(Boolean).join('\n')
  const primaryText = (selection || text || parsedHtml?.fullText || '').trim()

  const tzInfo = detectTimeZoneHint(primaryText + '\n' + contextText, tzBase)
  const effectiveTz = tzInfo.timeZone
  const nowDateStr = formatDateParts(getZonedParts(now, effectiveTz))
  const contextDuration = extractDurationMinutes(primaryText) || extractDurationMinutes(contextText)
  const contextDateInfo = extractDates(contextText || primaryText, nowDateStr)

  // Multi-item structured HTML page (e.g. tools/fixtures/schedule.html) when no narrow selection overrides it
  if (!selection && !text && parsedHtml?.blocks?.length) {
    const drafts = parsedHtml.blocks.map((block) => {
      const combined = `${block.heading}\n${block.time}\n${block.location}\n${block.text}`
      const blockDate = extractDates(combined, nowDateStr)
      const useDate = blockDate.matched ? blockDate : contextDateInfo
      const timeInfo = extractTimes(block.time || block.text, contextDuration, blockDate.matched)
      const endDate = timeInfo.nextDayEnd && useDate.startDate === useDate.endDate
        ? addDaysToDate(useDate.startDate, 1) : useDate.endDate
      const title = [parsedHtml.pageHeading, block.heading].filter(Boolean).join(' · ') || deriveTitle(block.text, pageTitle)
      const attendees = extractAttendees(block.text)
      return normalizeCalendarDraft(
        {
          kind: detectKind(combined, defaultKind),
          title,
          allDay: timeInfo.allDay,
          timeZone: effectiveTz,
          startDate: useDate.startDate,
          startTime: timeInfo.startTime,
          endDate,
          endTime: timeInfo.endTime,
          durationMinutes: timeInfo.durationMinutes ?? contextDuration ?? 60,
          location: block.location || extractLocation(block.text),
          notes: block.text,
          url: pageUrl,
          attendees,
          warnings: [...tzInfo.warnings, ...useDate.warnings, ...timeInfo.warnings],
        },
        { now, defaultTz: effectiveTz },
      )
    })
    return drafts
  }

  if (!primaryText) {
    return [
      normalizeCalendarDraft(
        {
          kind: defaultKind || 'event',
          title: pageTitle || '',
          allDay: false,
          timeZone: effectiveTz,
          startDate: nowDateStr,
          startTime: '09:00',
          endDate: nowDateStr,
          endTime: '10:00',
          url: pageUrl,
        },
        { now, defaultTz: effectiveTz },
      ),
    ]
  }

  const dateInfo = extractDates(primaryText, nowDateStr)
  const resolvedDate = dateInfo.matched ? dateInfo : contextDateInfo.matched ? contextDateInfo : dateInfo
  const timeInfo = extractTimes(primaryText, contextDuration, dateInfo.matched)
  const kind = detectKind(primaryText, defaultKind)
  const endDate = timeInfo.nextDayEnd && resolvedDate.startDate === resolvedDate.endDate
    ? addDaysToDate(resolvedDate.startDate, 1) : resolvedDate.endDate
  const location = extractLocation(primaryText)
  const attendees = extractAttendees(primaryText)
  const title = deriveTitle(primaryText, pageTitle || parsedHtml?.pageHeading || '')

  const draft = normalizeCalendarDraft(
    {
      kind,
      title,
      allDay: timeInfo.allDay,
      timeZone: effectiveTz,
      startDate: resolvedDate.startDate,
      startTime: timeInfo.startTime,
      endDate,
      endTime: timeInfo.endTime,
      dueDate: resolvedDate.startDate,
      dueTime: timeInfo.startTime,
      durationMinutes: timeInfo.durationMinutes ?? contextDuration ?? 60,
      location,
      notes: primaryText,
      url: pageUrl,
      attendees,
      warnings: [...tzInfo.warnings, ...resolvedDate.warnings, ...timeInfo.warnings],
    },
    { now, defaultTz: effectiveTz },
  )
  return [draft]
}

// Deterministic canonical fingerprint used to guard duplicate writes across
// in-session retries and provider duplicate checks.
export function draftFingerprint(draft) {
  const norm = (s) => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ')
  const parts = [
    draft.kind || 'event',
    norm(draft.title),
    draft.allDay ? 'allday' : 'timed',
    draft.allDay ? draft.startDate || draft.dueDate || '' : draft.startIso || draft.dueIso || `${draft.startDate}T${draft.startTime}`,
    draft.kind === 'reminder'
      ? ''
      : draft.allDay
        ? draft.endDate || draft.startDate || ''
        : draft.endIso || `${draft.endDate}T${draft.endTime}`,
    norm(draft.calendarId || draft.calendarName || 'default'),
  ]
  return parts.join('|')
}

function stableHashHex(str) {
  // FNV-1a 64-bit split into two 32-bit hashes for browser/Node deterministic UIDs
  let h1 = 0x811c9dc5, h2 = 0x01000193
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0
  }
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0')
}

function escapeIcsText(value) {
  return String(value || '')
    .replace(/\\/g, '\\\\')
    .replace(/\r\n|\r|\n/g, '\\n')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
}

// RFC 5545 Section 3.1: fold lines at <= 75 UTF-8 octets without splitting
// multi-byte UTF-8 characters (critical for Chinese / CJK text).
export function foldIcsLine(line) {
  const encoder = new TextEncoder()
  if (encoder.encode(line).length <= 75) return line
  const chunks = []
  let current = ''
  let bytes = 0
  let limit = 75
  for (const ch of line) {
    const len = encoder.encode(ch).length
    if (bytes + len > limit && current) {
      chunks.push(current)
      current = ' ' + ch
      bytes = 1 + len
      limit = 75
    } else {
      current += ch
      bytes += len
    }
  }
  if (current) chunks.push(current)
  return chunks.join('\r\n')
}

function formatIcsUtc(iso) {
  const d = new Date(iso)
  return (
    `${pad4(d.getUTCFullYear())}${pad2(d.getUTCMonth() + 1)}${pad2(d.getUTCDate())}` +
    `T${pad2(d.getUTCHours())}${pad2(d.getUTCMinutes())}${pad2(d.getUTCSeconds())}Z`
  )
}

function formatIcsDate(dateStr) {
  return dateStr.replace(/-/g, '')
}

export function buildIcs(draft, { includeAttendees = false, uid = null, dtstamp = new Date(), organizer = null } = {}) {
  const normalized = draft.errors ? draft : normalizeCalendarDraft(draft)
  if (normalized.errors.length) {
    throw Error(normalized.errors.map((e) => e.message).join('; '))
  }
  const eventUid = uid || `skydive-${stableHashHex(draftFingerprint(normalized))}@open-skydive.local`
  const method = includeAttendees && normalized.attendees.length ? 'REQUEST' : 'PUBLISH'
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Open Skydive//Calendar Preview//EN',
    'CALSCALE:GREGORIAN',
    `METHOD:${method}`,
    `X-WR-TIMEZONE:${normalized.timeZone}`,
  ]

  if (normalized.kind === 'reminder') {
    lines.push('BEGIN:VTODO')
    lines.push(`UID:${eventUid}`)
    lines.push(`DTSTAMP:${formatIcsUtc(dtstamp.toISOString())}`)
    lines.push(`SUMMARY:${escapeIcsText(normalized.title)}`)
    if (normalized.hasDueTime && normalized.dueIso) {
      lines.push(`DUE:${formatIcsUtc(normalized.dueIso)}`)
    } else if (normalized.dueDate) {
      lines.push(`DUE;VALUE=DATE:${formatIcsDate(normalized.dueDate)}`)
    }
    if (normalized.priority) lines.push(`PRIORITY:${normalized.priority}`)
    if (normalized.location) lines.push(`LOCATION:${escapeIcsText(normalized.location)}`)
    if (normalized.notes) lines.push(`DESCRIPTION:${escapeIcsText(normalized.notes)}`)
    if (normalized.url) lines.push(`URL:${normalized.url}`)
    lines.push('STATUS:NEEDS-ACTION')
    lines.push('END:VTODO')
  } else {
    lines.push('BEGIN:VEVENT')
    lines.push(`UID:${eventUid}`)
    lines.push(`DTSTAMP:${formatIcsUtc(dtstamp.toISOString())}`)
    lines.push(`SUMMARY:${escapeIcsText(normalized.title)}`)
    if (normalized.allDay) {
      lines.push(`DTSTART;VALUE=DATE:${formatIcsDate(normalized.startDate)}`)
      lines.push(`DTEND;VALUE=DATE:${formatIcsDate(normalized.exclusiveEndDate || addDaysToDate(normalized.endDate, 1))}`)
    } else {
      lines.push(`DTSTART:${formatIcsUtc(normalized.startIso)}`)
      lines.push(`DTEND:${formatIcsUtc(normalized.endIso)}`)
    }
    if (normalized.location) lines.push(`LOCATION:${escapeIcsText(normalized.location)}`)
    if (normalized.notes) lines.push(`DESCRIPTION:${escapeIcsText(normalized.notes)}`)
    if (normalized.url) lines.push(`URL:${normalized.url}`)
    if (includeAttendees && normalized.attendees.length) {
      if (organizer?.email) {
        const cn = organizer.name ? `;CN=${escapeIcsText(organizer.name)}` : ''
        lines.push(`ORGANIZER${cn}:mailto:${organizer.email}`)
      }
      for (const att of normalized.attendees) {
        const cn = att.name ? `;CN=${escapeIcsText(att.name)}` : ''
        lines.push(`ATTENDEE;RSVP=TRUE;PARTSTAT=NEEDS-ACTION${cn}:mailto:${att.email}`)
      }
    }
    lines.push('END:VEVENT')
  }

  lines.push('END:VCALENDAR')
  return lines.map(foldIcsLine).join('\r\n') + '\r\n'
}

export function suggestIcsFilename(draft) {
  const datePart = draft.startDate || draft.dueDate || 'event'
  const slug = String(draft.title || 'event')
    .trim()
    .replace(/[\\/:*?"<>|]+/g, '')
    .replace(/\s+/g, '-')
    .slice(0, 48)
  return `${datePart}-${slug || 'event'}.ics`
}
