import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { delay, ocrTarget } from '../src/actions.mjs'

// Tesseract reports pieces of a Chinese or Japanese run as separate words.
// Korean is left out because its spaces are part of the text.
const CJK = '[\\p{scx=Han}\\p{scx=Hira}\\p{scx=Kana}，：；！？（）]'
const spaceBetweenCjk = new RegExp(`(?<=${CJK})\\s+(?=${CJK})`, 'gu')
const spaceBesideCjk = new RegExp(`(?<=${CJK})\\s+|\\s+(?=${CJK})`, 'gu')

// Local OCR reduces a frame to labeled boxes. Nothing from the child process
// is persisted, and the model cannot supply a command or a file path.
export function readBoxes(tsv) {
  let width = 0,
    height = 0
  const groups = new Map()
  for (const row of tsv.split(/\r?\n/)) {
    const fields = row.split('\t')
    const [level, , block, para, line, , x, y, w, h, confidence] = fields.slice(0, 11).map(Number)
    if (level === 1) {
      width = w
      height = h
    }
    if (
      level !== 5 ||
      confidence < 45 ||
      !fields[11]?.trim() ||
      ![x, y, w, h, confidence].every(Number.isFinite) ||
      x < 0 ||
      y < 0 ||
      w <= 0 ||
      h <= 0
    )
      continue
    const id = [block, para, line].join('/')
    const words = groups.get(id) ?? []
    words.push({ text: fields[11].trim(), x, y, w, h })
    groups.set(id, words)
  }
  if (![width, height].every((n) => Number.isFinite(n) && n > 0))
    throw Error('OCR did not return image dimensions')
  function box(words) {
    const left = Math.min(...words.map((o) => o.x)),
      top = Math.min(...words.map((o) => o.y))
    const right = Math.max(...words.map((o) => o.x + o.w)),
      bottom = Math.max(...words.map((o) => o.y + o.h))
    return {
      text: words
        .map((o) => o.text)
        .join(' ')
        .replace(spaceBetweenCjk, '')
        .slice(0, 128),
      x: Math.round(((left + right) * 500) / width),
      y: Math.round(((top + bottom) * 500) / height),
      width: Math.round(((right - left) * 1000) / width),
      height: Math.round(((bottom - top) * 1000) / height),
    }
  }
  const boxes = []
  for (const words of groups.values()) {
    let run = []
    for (const word of words) {
      const prev = run.at(-1)
      if (prev && word.x - prev.x - prev.w > Math.max(18, prev.h * 1.8)) {
        boxes.push(box(run))
        run = []
      }
      run.push(word)
    }
    if (run.length) boxes.push(box(run))
  }
  return boxes.slice(0, 160)
}

// Sparse text finds table cells and placeholders. Automatic page layout
// recovers labels that the sparse pass misses on solid-colour buttons.
// Both passes read the very same cropped frame. Never mix observations.
export function mergeBoxes(sparse, page) {
  const overlaps = (a, b) =>
    Math.abs(a.x - b.x) * 2 < a.width + b.width && Math.abs(a.y - b.y) * 2 < a.height + b.height
  return [...sparse, ...page.filter((b) => !sparse.some((a) => overlaps(a, b)))].slice(0, 160)
}

const WINDOWS_ENV_KEYS = ['SystemRoot', 'WINDIR', 'PATHEXT', 'TEMP', 'TMP']

function readEnv(env, name, platform = process.platform) {
  if (!env || typeof env !== 'object') return undefined
  if (env[name] !== undefined) return env[name]
  if (platform !== 'win32') return undefined
  const lower = name.toLowerCase()
  const key = Object.keys(env).find((k) => k.toLowerCase() === lower && env[k] !== undefined)
  return key === undefined ? undefined : env[key]
}

export function tesseractEnv(env = process.env, platform = process.platform, extra = {}) {
  const out = { ...extra }
  const keys =
    platform === 'win32'
      ? ['PATH', 'LD_LIBRARY_PATH', 'TESSDATA_PREFIX', ...WINDOWS_ENV_KEYS]
      : ['PATH', 'LD_LIBRARY_PATH', 'TESSDATA_PREFIX']
  for (const key of keys) {
    const value = readEnv(env, key, platform)
    if (value !== undefined) out[key] = value
  }
  return out
}

function decodeImage(image) {
  if (Buffer.isBuffer(image)) return image
  if (image instanceof Uint8Array) return Buffer.from(image.buffer, image.byteOffset, image.byteLength)
  return Buffer.from(image.slice(image.indexOf(',') + 1), 'base64')
}

export async function recognize(image, signal, language = 'eng', options = {}) {
  signal.throwIfAborted()
  if (typeof language !== 'string' || !/^[a-zA-Z0-9_+]{2,60}$/.test(language)) throw Error('Invalid OCR language')
  const payload = decodeImage(image)
  const [sparse, page] = await Promise.all(['11', '3'].map((mode) => scan(payload, signal, language, mode, options)))
  return mergeBoxes(sparse, page)
}

// Always capture a new, masked frame. Only the most recent frame's digest and
// OCR output may survive for a few seconds. Never reuse a model plan or a click.
export function createOcrReader(read = recognize, ttl = 3500) {
  let generation = 0,
    last,
    timer
  const inFlight = new Map()
  function clearCache() {
    last = null
    clearTimeout(timer)
    timer = undefined
  }
  function clear() {
    ++generation
    clearCache()
    inFlight.clear()
  }
  function startEntry(key, digest, image, language) {
    clearCache()
    const turn = ++generation
    const controller = new AbortController()
    const entry = {
      controller,
      waiters: 0,
      settled: false,
      promise: null,
    }
    entry.promise = (async () => {
      const boxes = await read(image, controller.signal, language)
      if (turn === generation && !controller.signal.aborted) {
        last = { digest, language, boxes, until: performance.now() + ttl }
        timer = setTimeout(clearCache, ttl)
        timer.unref()
      }
      return boxes
    })().finally(() => {
      entry.settled = true
      if (inFlight.get(key) === entry) inFlight.delete(key)
    })
    entry.promise.catch(() => {})
    inFlight.set(key, entry)
    return entry
  }
  function awaitEntry(entry, key, signal) {
    if (signal.aborted) {
      if (entry.waiters === 0 && !entry.settled) {
        if (inFlight.get(key) === entry) inFlight.delete(key)
        entry.controller.abort(signal.reason)
      }
      return Promise.reject(signal.reason)
    }
    return new Promise((resolve, reject) => {
      let active = true
      entry.waiters++
      const cleanup = () => {
        if (!active) return false
        active = false
        signal.removeEventListener('abort', onAbort)
        return true
      }
      const onAbort = () => {
        if (!cleanup()) return
        entry.waiters--
        if (entry.waiters === 0 && !entry.settled) {
          if (inFlight.get(key) === entry) inFlight.delete(key)
          entry.controller.abort(signal.reason)
        }
        reject(signal.reason)
      }
      signal.addEventListener('abort', onAbort, { once: true })
      entry.promise.then(
        (boxes) => {
          if (!cleanup()) return
          entry.waiters--
          if (signal.aborted) {
            reject(signal.reason)
            return
          }
          resolve(boxes)
        },
        (err) => {
          if (!cleanup()) return
          entry.waiters--
          if (signal.aborted) {
            reject(signal.reason)
            return
          }
          reject(err)
        },
      )
    })
  }
  async function scan(image, signal, language = 'eng') {
    signal.throwIfAborted()
    const digest = createHash('sha256').update(image).digest('hex')
    if (last?.digest === digest && last.language === language && performance.now() < last.until)
      return last.boxes
    const key = `${digest}\0${language}`
    let entry = inFlight.get(key)
    if (!entry) entry = startEntry(key, digest, image, language)
    return awaitEntry(entry, key, signal)
  }
  return { scan, clear }
}

function scan(payload, signal, language, mode, { exec = execFile, env = process.env, platform = process.platform } = {}) {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const child = exec(
      'tesseract',
      ['stdin', 'stdout', '-l', language, '--psm', mode, 'tsv'],
      {
        signal,
        timeout: 6500,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
        env: tesseractEnv(env, platform, { LANG: 'C.UTF-8', OMP_THREAD_LIMIT: '1' }),
      },
      (err, out) => {
        try {
          signal.throwIfAborted()
          if (err) throw Error('Local OCR unavailable. Install Tesseract and the configured language pack.')
          resolve(readBoxes(out))
        } catch (e) {
          reject(e)
        }
      },
    )
    child.stdin.on('error', () => {})
    child.stdin.end(payload)
  })
}

export function matchingLabels(label, labels) {
  // OCR also splits 第3页 into 第 3 页, so a space next to CJK text cannot tell labels apart.
  const clean = (text) =>
    text.normalize('NFKC').trim().replace(spaceBesideCjk, '').replace(/\s+/g, ' ').toLowerCase()
  const name = clean(label)
  return labels.filter((b) => clean(b.text) === name)
}

export function resolveLabel({ label, gesture }, labels) {
  const matches = matchingLabels(label, labels)
  if (matches.length === 0) throw Error('未找到匹配的文字')
  if (matches.length !== 1) throw Error('找到多个相同的控件')
  const { x, y, width, height, text } = matches[0]
  if (gesture === 'mark')
    return {
      name: 'mark',
      x,
      y,
      width: Math.min(width + 24, 1000),
      height: Math.min(height + 26, 1000),
      label: text,
    }
  // Never bypass approval when acting on text inferred by OCR.
  return { name: gesture, x, y, review: 'OCR · ' + text, [ocrTarget]: text }
}

export function bindTextClick(a, labels) {
  if (!['click', 'rightClick', 'doubleClick'].includes(a.name)) return a
  // Even a coordinate-only model reply must identify one observed text center.
  const match = labels.filter((b) => b.x === a.x && b.y === a.y)
  if (match.length !== 1) throw Error('未找到匹配的文字')
  const click = resolveLabel({ label: match[0].text, gesture: a.name }, labels)
  if (a.review) click.review = a.review
  if (a.messageReview) click.messageReview = a.messageReview
  return click
}

export async function verifyOcrClick(a, locate, signal) {
  signal.throwIfAborted()
  const fresh = await locate({ label: a[ocrTarget], gesture: a.name }, signal)
  signal.throwIfAborted()
  // Allow small OCR rounding differences. Never redirect the approved click.
  if (Math.abs(fresh.x - a.x) > 2 || Math.abs(fresh.y - a.y) > 2)
    throw Error('目标已移动，已取消点击，请重新下令')
}

// Only literal, newly visible OCR runs count. No timer or pixel difference can
// by itself mean completion, and a pre-existing label has to disappear first.
export async function watchRegion(command, parent, { capture, scan, interval = 2000, timeout = 600000 }) {
  const normalize = text => text.normalize('NFKC').toLowerCase().replace(/\s+/gu, '')
  const terms = command.trim().replace(/^\/(?:watch|提醒)\s+/i, '').split('|').map(normalize)
  if (!/^\s*\/(?:watch|提醒)\s/i.test(command) || terms.length !== 2 || terms[0] === terms[1] ||
      terms.some(t => !t || t.length > 100)) throw Error('用法 /watch 成功文字 | 失败文字')
  const deadline = AbortSignal.timeout(timeout)
  const signal = AbortSignal.any([parent, deadline])
  let previous, seen
  try {
    for (;;) {
      signal.throwIfAborted()
      const frame = await capture(signal)
      signal.throwIfAborted()
      if (frame !== previous) {
        const labels = new Set((await scan(frame, signal)).map(box => normalize(box.text)))
        signal.throwIfAborted()
        if (seen) {
          if (labels.has(terms[1]) && !seen.has(terms[1])) return 'failure'
          if (labels.has(terms[0]) && !seen.has(terms[0]) && !labels.has(terms[1])) return 'success'
        }
        previous = frame
        seen = labels
      }
      await delay(interval, signal)
    }
  } catch (error) {
    parent.throwIfAborted()
    if (deadline.aborted) return 'timeout'
    throw error
  }
}
