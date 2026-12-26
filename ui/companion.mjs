// Original Open Skydive companion widget, placement/avoidance solver, and declarative local skin manager.
// Browser-compatible ESM: no Node-only imports, safe under strict CSP (img-src 'self' data:).

import { DEFAULT_SKIN_FILES, DEFAULT_SKIN_MANIFEST } from './companion-art/default-skin.mjs'

export const COMPANION_STATES = Object.freeze([
  'idle',
  'listening',
  'thinking',
  'acting',
  'waiting',
  'success',
  'error',
  'sleeping',
])

const STATE_SET = new Set(COMPANION_STATES)
const ACTIVE_MOTION_STATES = new Set(['listening', 'thinking', 'acting', 'waiting'])

export const COMPANION_SIZES = Object.freeze({
  sm: 40,
  md: 56,
  lg: 76,
})

export const SKIN_LIMITS = Object.freeze({
  maxManifestBytes: 32 * 1024,
  maxImageBytes: 256 * 1024,
  maxTotalBytes: 1024 * 1024,
  maxFiles: 20,
  maxDimension: 1024,
})

export const DEFAULT_COMPANION_CONFIG = Object.freeze({
  enabled: true,
  staticMode: false,
  size: 'md',
  theme: 'system', // 'light' | 'dark' | 'system'
  anchor: 'bottom-right', // 'bottom-right' | 'bottom-left' | 'top-right' | 'top-left'
  clickThrough: false,
  fullscreenBehavior: 'compact', // 'compact' | 'hide' | 'edge'
  avoidPointer: true,
  pointerAvoidRadius: 88,
  reducedMotion: false,
  showLabel: false,
  showCloseButton: true,
  sleepAfterMs: 45000,
  successHoldMs: 3000,
  autoSleep: true,
  autoSettle: true,
  margin: 16,
})

const ALLOWED_IMAGE_MIME = Object.freeze({
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
})

const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/
const SKIN_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/
const THEME_TOKEN_KEYS = ['surface', 'border', 'accent', 'text', 'badge']

const LABELS = {
  zh: {
    states: {
      idle: '待机',
      listening: '聆听中',
      thinking: '思考中',
      acting: '操作中',
      waiting: '等待确认',
      success: '已完成',
      error: '发生故障',
      sleeping: '休眠',
    },
    ui: {
      title: '桌面伙伴预览与轻量主题',
      enabled: '启用伙伴',
      staticMode: '静态图模式',
      size: '尺寸',
      theme: '外观',
      themeSystem: '跟随系统',
      themeLight: '浅色',
      themeDark: '深色',
      clickThrough: '点击穿透',
      fullscreen: '模拟全屏收敛',
      approval: '模拟审批避让',
      reducedMotion: '减少动态效果',
      importSkin: '导入本地皮肤',
      applyPreview: '应用预览皮肤',
      cancelPreview: '取消预览',
      restoreDefault: '恢复默认皮肤',
      previewing: '正在预览皮肤：',
      activeSkin: '当前皮肤：',
      closeCompanion: '关闭伙伴',
      hiddenHint: '伙伴已隐藏',
      sizeSm: '小 (40px)',
      sizeMd: '中 (56px)',
      sizeLg: '大 (76px)',
    },
  },
  en: {
    states: {
      idle: 'Idle',
      listening: 'Listening',
      thinking: 'Thinking',
      acting: 'Acting',
      waiting: 'Waiting',
      success: 'Done',
      error: 'Error',
      sleeping: 'Sleeping',
    },
    ui: {
      title: 'Companion Preview & Lightweight Theme',
      enabled: 'Enable companion',
      staticMode: 'Static image mode',
      size: 'Size',
      theme: 'Theme',
      themeSystem: 'System',
      themeLight: 'Light',
      themeDark: 'Dark',
      clickThrough: 'Click-through',
      fullscreen: 'Fullscreen compact',
      approval: 'Approval avoid',
      reducedMotion: 'Reduced motion',
      importSkin: 'Import local skin',
      applyPreview: 'Apply preview',
      cancelPreview: 'Cancel preview',
      restoreDefault: 'Restore default',
      previewing: 'Previewing skin: ',
      activeSkin: 'Active skin: ',
      closeCompanion: 'Hide companion',
      hiddenHint: 'Companion hidden',
      sizeSm: 'Small (40px)',
      sizeMd: 'Medium (56px)',
      sizeLg: 'Large (76px)',
    },
  },
  es: {
    states: {
      idle: 'En espera',
      listening: 'Escuchando',
      thinking: 'Pensando',
      acting: 'Ejecutando',
      waiting: 'Esperando',
      success: 'Listo',
      error: 'Error',
      sleeping: 'En reposo',
    },
    ui: {
      title: 'Vista previa del compañero y tema ligero',
      enabled: 'Activar compañero',
      staticMode: 'Modo imagen estática',
      size: 'Tamaño',
      theme: 'Tema',
      themeSystem: 'Sistema',
      themeLight: 'Claro',
      themeDark: 'Oscuro',
      clickThrough: 'Ignorar clics',
      fullscreen: 'Compactar pantalla completa',
      approval: 'Evitar aprobación',
      reducedMotion: 'Reducir movimiento',
      importSkin: 'Importar aspecto local',
      applyPreview: 'Aplicar vista previa',
      cancelPreview: 'Cancelar vista previa',
      restoreDefault: 'Restaurar predeterminado',
      previewing: 'Vista previa: ',
      activeSkin: 'Aspecto activo: ',
      closeCompanion: 'Ocultar compañero',
      hiddenHint: 'Compañero oculto',
      sizeSm: 'Pequeño (40px)',
      sizeMd: 'Mediano (56px)',
      sizeLg: 'Grande (76px)',
    },
  },
}

function normalizeLang(lang) {
  const raw = String(lang || globalThis.document?.documentElement?.lang || 'zh').toLowerCase()
  if (raw.startsWith('es')) return 'es'
  if (raw.startsWith('en')) return 'en'
  return 'zh'
}

export function stateLabels(lang = 'zh') {
  return LABELS[normalizeLang(lang)]
}

export function normalizeSizePx(size) {
  if (typeof size === 'string' && size in COMPANION_SIZES) return COMPANION_SIZES[size]
  const n = Number(size)
  if (Number.isFinite(n)) return Math.max(32, Math.min(128, Math.round(n)))
  return COMPANION_SIZES.md
}

export function resolveCompanionState(input = {}) {
  if (typeof input === 'string') return STATE_SET.has(input) ? input : 'idle'
  if (!input || typeof input !== 'object') return 'idle'
  if (typeof input.state === 'string' && STATE_SET.has(input.state)) return input.state

  const phase = input.phase || 'idle'
  if (phase === 'error' || input.error === true) return 'error'
  if (input.approvalActive === true || phase === 'review' || phase === 'paused' || input.paused === true) {
    return 'waiting'
  }
  if (
    input.micOn === true ||
    input.pttState === 'holding' ||
    input.pttState === 'arming' ||
    input.globalPttState === 'holding' ||
    input.globalPttState === 'starting'
  ) {
    return 'listening'
  }
  if (phase === 'running' || input.pttState === 'committing' || input.globalPttState === 'committing') {
    return 'acting'
  }
  if (phase === 'thinking') return 'thinking'
  if (phase === 'done') return 'success'
  const threshold = Number.isFinite(input.sleepAfterMs) ? input.sleepAfterMs : DEFAULT_COMPANION_CONFIG.sleepAfterMs
  if (input.sleeping === true || (Number.isFinite(input.idleMs) && input.idleMs >= threshold)) {
    return 'sleeping'
  }
  return 'idle'
}

// --- Pure geometry: multi-display clamping, avoidance, approval non-occlusion, fullscreen convergence ---

export function rectsOverlap(a, b, pad = 0) {
  if (!a || !b) return false
  return !(
    a.x + a.width <= b.x - pad ||
    b.x + b.width + pad <= a.x ||
    a.y + a.height <= b.y - pad ||
    b.y + b.height + pad <= a.y
  )
}

function normalizeRect(r) {
  if (!r || typeof r !== 'object') return null
  const x = Number(r.x)
  const y = Number(r.y)
  const width = Number(r.width)
  const height = Number(r.height)
  if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return null
  return { x, y, width, height, kind: typeof r.kind === 'string' ? r.kind : 'window' }
}

function normalizeDisplay(d, index) {
  const bounds = normalizeRect(d?.bounds) || normalizeRect(d?.workArea)
  if (!bounds) return null
  const workArea = normalizeRect(d?.workArea) || bounds
  return {
    id: d?.id != null ? String(d.id) : `display-${index}`,
    bounds,
    workArea,
    primary: d?.primary === true,
    fullscreen: d?.fullscreen === true,
  }
}

function clampToArea(rect, area) {
  const width = Math.min(rect.width, area.width)
  const height = Math.min(rect.height, area.height)
  const maxX = area.x + Math.max(0, area.width - width)
  const maxY = area.y + Math.max(0, area.height - height)
  return {
    x: Math.round(Math.max(area.x, Math.min(maxX, rect.x))),
    y: Math.round(Math.max(area.y, Math.min(maxY, rect.y))),
    width: Math.round(width),
    height: Math.round(height),
  }
}

function candidateSlots(workArea, width, height, margin, preferredAnchor) {
  const m = Math.max(0, Math.min(margin, Math.floor(Math.min(workArea.width, workArea.height) / 6)))
  const left = workArea.x + m
  const right = workArea.x + workArea.width - width - m
  const top = workArea.y + m
  const bottom = workArea.y + workArea.height - height - m
  const midX = workArea.x + Math.round((workArea.width - width) / 2)
  const midY = workArea.y + Math.round((workArea.height - height) / 2)

  const map = {
    'bottom-right': { anchor: 'bottom-right', x: right, y: bottom },
    'top-right': { anchor: 'top-right', x: right, y: top },
    'bottom-left': { anchor: 'bottom-left', x: left, y: bottom },
    'top-left': { anchor: 'top-left', x: left, y: top },
    'right-center': { anchor: 'right-center', x: right, y: midY },
    'left-center': { anchor: 'left-center', x: left, y: midY },
    'bottom-center': { anchor: 'bottom-center', x: midX, y: bottom },
    'top-center': { anchor: 'top-center', x: midX, y: top },
  }
  const order = [
    preferredAnchor in map ? preferredAnchor : 'bottom-right',
    'bottom-right',
    'top-right',
    'bottom-left',
    'top-left',
    'right-center',
    'left-center',
    'bottom-center',
    'top-center',
  ]
  const seen = new Set()
  const slots = []
  for (const key of order) {
    if (seen.has(key)) continue
    seen.add(key)
    const clamped = clampToArea({ x: map[key].x, y: map[key].y, width, height }, workArea)
    slots.push({ anchor: key, ...clamped })
  }
  return slots
}

function distanceSqToPoint(rect, pt) {
  const cx = rect.x + rect.width / 2
  const cy = rect.y + rect.height / 2
  const dx = cx - pt.x
  const dy = cy - pt.y
  return dx * dx + dy * dy
}

export function computeCompanionPlacement(options = {}) {
  const {
    enabled = true,
    displays: rawDisplays = [],
    activeDisplayId = null,
    anchor = DEFAULT_COMPANION_CONFIG.anchor,
    size = DEFAULT_COMPANION_CONFIG.size,
    boxWidth = null,
    boxHeight = null,
    margin = DEFAULT_COMPANION_CONFIG.margin,
    pointer = null,
    avoidPointer = DEFAULT_COMPANION_CONFIG.avoidPointer,
    pointerAvoidRadius = DEFAULT_COMPANION_CONFIG.pointerAvoidRadius,
    avoidRects: rawAvoid = [],
    approvalRect = null,
    approvalActive = false,
    fullscreenActive = false,
    fullscreenBehavior = DEFAULT_COMPANION_CONFIG.fullscreenBehavior,
    clickThrough = DEFAULT_COMPANION_CONFIG.clickThrough,
    allowCrossDisplayAvoidance = true,
  } = options

  const displays = (Array.isArray(rawDisplays) ? rawDisplays : [])
    .map(normalizeDisplay)
    .filter(Boolean)
  if (!displays.length) {
    displays.push({
      id: 'default',
      bounds: { x: 0, y: 0, width: 1280, height: 800 },
      workArea: { x: 0, y: 0, width: 1280, height: 800 },
      primary: true,
      fullscreen: false,
    })
  }

  const active =
    (activeDisplayId != null && displays.find((d) => d.id === String(activeDisplayId))) ||
    displays.find((d) => d.primary) ||
    displays[0]

  const basePx = normalizeSizePx(size)
  const width = Number.isFinite(Number(boxWidth)) && Number(boxWidth) > 0 ? Math.round(Number(boxWidth)) : basePx + 12
  const height = Number.isFinite(Number(boxHeight)) && Number(boxHeight) > 0 ? Math.round(Number(boxHeight)) : basePx + 12

  if (enabled === false) {
    return {
      visible: false,
      compact: false,
      clickThrough: true,
      displayId: active.id,
      anchor,
      x: active.workArea.x,
      y: active.workArea.y,
      width: 0,
      height: 0,
      avoided: false,
      reason: 'disabled',
    }
  }

  const isFullscreen = Boolean(fullscreenActive || active.fullscreen)
  const effectiveClickThrough = Boolean(clickThrough || approvalActive || isFullscreen)

  if (isFullscreen && fullscreenBehavior === 'hide' && !approvalActive) {
    return {
      visible: false,
      compact: true,
      clickThrough: true,
      displayId: active.id,
      anchor,
      x: active.workArea.x,
      y: active.workArea.y,
      width: 0,
      height: 0,
      avoided: false,
      reason: 'fullscreen-hidden',
    }
  }

  const compact = isFullscreen && fullscreenBehavior !== 'none'
  const w = compact ? (fullscreenBehavior === 'edge' ? 24 : 28) : width
  const h = compact ? (fullscreenBehavior === 'edge' ? 24 : 28) : height
  const slotMargin = compact ? 8 : margin

  const obstacles = []
  for (const raw of Array.isArray(rawAvoid) ? rawAvoid : []) {
    const r = normalizeRect(raw)
    if (r) obstacles.push(r)
  }
  const approvalBox = normalizeRect(approvalRect)
  if (approvalBox) obstacles.push({ ...approvalBox, kind: 'approval' })

  const approvalObstacles = approvalActive
    ? obstacles.filter((o) => o.kind === 'approval' || o.kind === 'panel')
    : []
  const effectiveApprovalObstacles =
    approvalActive && approvalObstacles.length === 0 ? obstacles : approvalObstacles

  const pointerPoint =
    avoidPointer && pointer && Number.isFinite(Number(pointer.x)) && Number.isFinite(Number(pointer.y))
      ? { x: Number(pointer.x), y: Number(pointer.y) }
      : null
  const ptrHalf = Math.max(24, Number(pointerAvoidRadius) || 88)
  const pointerRect = pointerPoint
    ? {
        x: pointerPoint.x - ptrHalf,
        y: pointerPoint.y - ptrHalf,
        width: ptrHalf * 2,
        height: ptrHalf * 2,
      }
    : null

  const hitsAny = (slot, list, pad) => list.some((r) => rectsOverlap(slot, r, pad))
  const padFor = (r) => (r.kind === 'approval' ? 16 : 10)
  const hitsObstacles = (slot) => obstacles.some((r) => rectsOverlap(slot, r, padFor(r)))
  const hitsApproval = (slot) => hitsAny(slot, effectiveApprovalObstacles, 16)

  const primarySlots = candidateSlots(active.workArea, w, h, slotMargin, anchor)

  // 1. Prefer slot clear of both obstacles and pointer on the active display.
  const clearAll = primarySlots.find((s) => !hitsObstacles(s) && !(pointerRect && rectsOverlap(s, pointerRect, 0)))
  if (clearAll) {
    const avoided = clearAll.anchor !== anchor
    return {
      visible: true,
      compact,
      clickThrough: effectiveClickThrough,
      displayId: active.id,
      anchor: clearAll.anchor,
      x: clearAll.x,
      y: clearAll.y,
      width: clearAll.width,
      height: clearAll.height,
      avoided,
      reason: isFullscreen
        ? 'fullscreen-compact'
        : approvalActive
          ? 'approval-clear'
          : avoided
            ? 'avoided-obstacle'
            : 'preferred',
    }
  }

  // 2. Hard obstacles take priority over pointer avoidance.
  const clearHard = primarySlots.find((s) => !hitsObstacles(s))
  if (clearHard) {
    return {
      visible: true,
      compact,
      clickThrough: effectiveClickThrough,
      displayId: active.id,
      anchor: clearHard.anchor,
      x: clearHard.x,
      y: clearHard.y,
      width: clearHard.width,
      height: clearHard.height,
      avoided: clearHard.anchor !== anchor,
      reason: isFullscreen ? 'fullscreen-compact' : approvalActive ? 'approval-clear' : 'avoided-obstacle',
    }
  }

  // 3. During approval, NEVER occlude approval UI. Try another clear display or yield completely.
  if (approvalActive) {
    const clearApprovalOnly = primarySlots.find((s) => !hitsApproval(s))
    if (clearApprovalOnly) {
      return {
        visible: true,
        compact: true,
        clickThrough: true,
        displayId: active.id,
        anchor: clearApprovalOnly.anchor,
        x: clearApprovalOnly.x,
        y: clearApprovalOnly.y,
        width: clearApprovalOnly.width,
        height: clearApprovalOnly.height,
        avoided: true,
        reason: 'approval-clear',
      }
    }
    if (allowCrossDisplayAvoidance) {
      for (const other of displays) {
        if (other.id === active.id || other.fullscreen) continue
        const otherSlots = candidateSlots(other.workArea, w, h, slotMargin, anchor)
        const clearOther = otherSlots.find((s) => !hitsApproval(s) && !hitsObstacles(s))
        if (clearOther) {
          return {
            visible: true,
            compact,
            clickThrough: true,
            displayId: other.id,
            anchor: clearOther.anchor,
            x: clearOther.x,
            y: clearOther.y,
            width: clearOther.width,
            height: clearOther.height,
            avoided: true,
            reason: 'approval-other-display',
          }
        }
      }
    }
    return {
      visible: false,
      compact: true,
      clickThrough: true,
      displayId: active.id,
      anchor,
      x: primarySlots[0].x,
      y: primarySlots[0].y,
      width: 0,
      height: 0,
      avoided: true,
      reason: 'approval-yield',
    }
  }

  // 4. Non-approval fallback: pick the slot farthest from pointer (or preferred slot), strictly clamped.
  let chosen = primarySlots[0]
  if (pointerPoint) {
    chosen = primarySlots.reduce((best, slot) =>
      distanceSqToPoint(slot, pointerPoint) > distanceSqToPoint(best, pointerPoint) ? slot : best,
    )
  }
  return {
    visible: true,
    compact,
    clickThrough: effectiveClickThrough,
    displayId: active.id,
    anchor: chosen.anchor,
    x: chosen.x,
    y: chosen.y,
    width: chosen.width,
    height: chosen.height,
    avoided: chosen.anchor !== anchor,
    reason: isFullscreen ? 'fullscreen-compact' : 'fallback-clamped',
  }
}

// --- Pure local declarative skin validation, binary inspection, and safe data-URI encoding ---

const BASE64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

function bytesToBase64(bytes) {
  let out = ''
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]
    const b = i + 1 < bytes.length ? bytes[i + 1] : 0
    const c = i + 2 < bytes.length ? bytes[i + 2] : 0
    const n = (a << 16) | (b << 8) | c
    out += BASE64_CHARS[(n >> 18) & 63]
    out += BASE64_CHARS[(n >> 12) & 63]
    out += i + 1 < bytes.length ? BASE64_CHARS[(n >> 6) & 63] : '='
    out += i + 2 < bytes.length ? BASE64_CHARS[n & 63] : '='
  }
  return out
}

const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder('utf-8', { fatal: true })

function toBytes(value) {
  if (value instanceof Uint8Array) return value
  if (value instanceof ArrayBuffer) return new Uint8Array(value)
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
  if (typeof value === 'string') return utf8Encoder.encode(value)
  return null
}

function getExtension(relPath) {
  const idx = relPath.lastIndexOf('.')
  return idx >= 0 ? relPath.slice(idx).toLowerCase() : ''
}

function isSafeRelativePath(p) {
  if (typeof p !== 'string' || !p || p.length > 160) return false
  if (CONTROL_CHAR_RE.test(p)) return false
  if (p.includes('\\') || p.startsWith('/') || p.includes(':')) return false
  if (/^(?:https?|file|data|javascript|vbscript|ftp):/i.test(p) || p.startsWith('//')) return false
  const parts = p.split('/')
  if (parts.some((seg) => !seg || seg === '.' || seg === '..')) return false
  return true
}

function parsePngDimensions(bytes) {
  if (bytes.length < 24) return null
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  for (let i = 0; i < 8; i++) if (bytes[i] !== sig[i]) return null
  if (bytes[12] !== 0x49 || bytes[13] !== 0x48 || bytes[14] !== 0x44 || bytes[15] !== 0x52) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return { width: view.getUint32(16, false), height: view.getUint32(20, false) }
}

function parseJpegDimensions(bytes) {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null
  let offset = 2
  while (offset + 4 < bytes.length) {
    if (bytes[offset] !== 0xff) return null
    while (offset < bytes.length && bytes[offset] === 0xff) offset++
    if (offset >= bytes.length) return null
    const marker = bytes[offset++]
    if (marker === 0xd9 || marker === 0xda) break
    if (offset + 2 > bytes.length) return null
    const len = (bytes[offset] << 8) | bytes[offset + 1]
    if (len < 2 || offset + len > bytes.length) return null
    if (
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    ) {
      if (len < 7) return null
      const height = (bytes[offset + 3] << 8) | bytes[offset + 4]
      const width = (bytes[offset + 5] << 8) | bytes[offset + 6]
      return { width, height }
    }
    offset += len
  }
  return null
}

function parseWebpDimensions(bytes) {
  if (bytes.length < 30) return null
  const ascii = (start, end) => String.fromCharCode(...bytes.subarray(start, end))
  if (ascii(0, 4) !== 'RIFF' || ascii(8, 12) !== 'WEBP') return null
  const chunk = ascii(12, 16)
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (chunk === 'VP8X' && bytes.length >= 30) {
    const width = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16))
    const height = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16))
    return { width, height }
  }
  if (chunk === 'VP8 ' && bytes.length >= 30 && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
    return {
      width: view.getUint16(26, true) & 0x3fff,
      height: view.getUint16(28, true) & 0x3fff,
    }
  }
  if (chunk === 'VP8L' && bytes.length >= 25 && bytes[20] === 0x2f) {
    const b0 = bytes[21]
    const b1 = bytes[22]
    const b2 = bytes[23]
    const b3 = bytes[24]
    return {
      width: 1 + (((b1 & 0x3f) << 8) | b0),
      height: 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6)),
    }
  }
  return null
}

const SVG_FORBIDDEN_PATTERNS = [
  { code: 'script-disallowed', re: /<\s*script\b/i, msg: 'SVG must not contain <script>' },
  { code: 'script-disallowed', re: /\bon[a-z]+\s*=/i, msg: 'SVG must not contain inline event handlers' },
  { code: 'script-disallowed', re: /\b(?:javascript|vbscript)\s*:/i, msg: 'SVG must not contain script URLs' },
  {
    code: 'script-disallowed',
    re: /<\s*(?:foreignObject|iframe|object|embed|applet|meta|link|base)\b/i,
    msg: 'SVG contains forbidden embedded or active element',
  },
  {
    code: 'script-disallowed',
    re: /<!(?:DOCTYPE|ENTITY)|<\?xml-stylesheet/i,
    msg: 'SVG must not contain DOCTYPE, ENTITY, or xml-stylesheet directives',
  },
  {
    code: 'external-link-disallowed',
    re: /\b(?:xlink:)?href\s*=\s*["']\s*(?!#)/i,
    msg: 'SVG href/xlink:href may only reference local #ids',
  },
  {
    code: 'external-link-disallowed',
    re: /(?:https?:|ftp:|file:|\/\/)/i,
    msg: 'SVG must not reference external URLs',
  },
  {
    code: 'external-link-disallowed',
    re: /@import\b|expression\s*\(|\burl\s*\(\s*["']?\s*(?!#)/i,
    msg: 'SVG CSS must not contain @import, expression(), or external url()',
  },
  {
    code: 'external-link-disallowed',
    re: /\bdata\s*:/i,
    msg: 'SVG must not embed nested data: URIs',
  },
  {
    code: 'animation-disallowed',
    re: /<\s*(?:animate|animateTransform|animateMotion|set)\b/i,
    msg: 'SVG skins must be static (SMIL animation tags are disallowed)',
  },
]

function validateSvgText(text, path, limits) {
  const trimmed = text.trim()
  if (!/^<svg\b[\s\S]*<\/svg>\s*$/i.test(trimmed)) {
    return { ok: false, error: { code: 'invalid-image', path, message: 'SVG must have a single <svg> root element' } }
  }
  for (const rule of SVG_FORBIDDEN_PATTERNS) {
    if (rule.re.test(trimmed)) {
      // Allow the standard W3C SVG namespace declaration only.
      if (rule.code === 'external-link-disallowed') {
        const strippedNs = trimmed
          .replace(/xmlns(?::xlink)?\s*=\s*["']http:\/\/www\.w3\.org\/(?:2000\/svg|1999\/xlink)["']/gi, '')
        if (!rule.re.test(strippedNs)) continue
      }
      return { ok: false, error: { code: rule.code, path, message: rule.msg } }
    }
  }
  const openTag = trimmed.slice(0, trimmed.indexOf('>') + 1)
  for (const attr of ['width', 'height']) {
    const m = openTag.match(new RegExp(`\\b${attr}\\s*=\\s*["']\\s*([0-9]+(?:\\.[0-9]+)?)`, 'i'))
    if (m) {
      const val = Number(m[1])
      if (!Number.isFinite(val) || val <= 0 || val > limits.maxDimension) {
        return {
          ok: false,
          error: { code: 'oversized-resource', path, message: `SVG ${attr} exceeds ${limits.maxDimension}px` },
        }
      }
    }
  }
  return { ok: true, text: trimmed }
}

function validateThemePalette(palette, path, errors) {
  if (palette == null) return null
  if (typeof palette !== 'object' || Array.isArray(palette)) {
    errors.push({ code: 'invalid-manifest', path, message: 'Theme palette must be an object' })
    return null
  }
  const clean = {}
  for (const [key, val] of Object.entries(palette)) {
    if (!THEME_TOKEN_KEYS.includes(key)) {
      errors.push({ code: 'invalid-manifest', path: `${path}.${key}`, message: `Unknown theme token: ${key}` })
      continue
    }
    if (typeof val !== 'string' || !HEX_COLOR_RE.test(val.trim())) {
      errors.push({ code: 'invalid-manifest', path: `${path}.${key}`, message: 'Theme colors must be hex (#RGB/#RRGGBB)' })
      continue
    }
    clean[key] = val.trim()
  }
  return clean
}

export function validateSkinPackage(input, customLimits = {}) {
  const limits = { ...SKIN_LIMITS, ...customLimits }
  const errors = []

  if (!input || typeof input !== 'object') {
    return { ok: false, errors: [{ code: 'invalid-manifest', path: 'manifest.json', message: 'Skin package must be an object' }] }
  }

  const rawFiles = input.files instanceof Map
    ? [...input.files.entries()]
    : input.files && typeof input.files === 'object'
      ? Object.entries(input.files)
      : []

  if (rawFiles.length > limits.maxFiles) {
    return {
      ok: false,
      errors: [{ code: 'oversized-resource', path: 'files', message: `Skin package exceeds max ${limits.maxFiles} files` }],
    }
  }

  let manifestRaw = input.manifest
  let manifestBytesLen = 0
  if (manifestRaw == null) {
    const found = rawFiles.find(([k]) => k === 'manifest.json')
    if (found) manifestRaw = found[1]
  }
  if (manifestRaw == null) {
    return { ok: false, errors: [{ code: 'invalid-manifest', path: 'manifest.json', message: 'Missing manifest.json' }] }
  }

  let manifest
  if (typeof manifestRaw === 'string' || manifestRaw instanceof Uint8Array || manifestRaw instanceof ArrayBuffer) {
    const bytes = toBytes(manifestRaw)
    manifestBytesLen = bytes.byteLength
    if (manifestBytesLen > limits.maxManifestBytes) {
      return {
        ok: false,
        errors: [{ code: 'oversized-resource', path: 'manifest.json', message: `Manifest exceeds ${limits.maxManifestBytes} bytes` }],
      }
    }
    try {
      const text = typeof manifestRaw === 'string' ? manifestRaw : utf8Decoder.decode(bytes)
      manifest = JSON.parse(text)
    } catch {
      return { ok: false, errors: [{ code: 'invalid-manifest', path: 'manifest.json', message: 'Manifest is not valid JSON' }] }
    }
  } else if (typeof manifestRaw === 'object' && !Array.isArray(manifestRaw)) {
    manifest = manifestRaw
    manifestBytesLen = utf8Encoder.encode(JSON.stringify(manifest)).byteLength
    if (manifestBytesLen > limits.maxManifestBytes) {
      return {
        ok: false,
        errors: [{ code: 'oversized-resource', path: 'manifest.json', message: `Manifest exceeds ${limits.maxManifestBytes} bytes` }],
      }
    }
  } else {
    return { ok: false, errors: [{ code: 'invalid-manifest', path: 'manifest.json', message: 'Invalid manifest format' }] }
  }

  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return { ok: false, errors: [{ code: 'invalid-manifest', path: 'manifest.json', message: 'Manifest root must be an object' }] }
  }
  if (manifest.schemaVersion !== 1) {
    errors.push({ code: 'invalid-manifest', path: 'manifest.json', message: 'manifest.schemaVersion must be 1' })
  }
  if (typeof manifest.id !== 'string' || !SKIN_ID_RE.test(manifest.id)) {
    errors.push({ code: 'invalid-manifest', path: 'manifest.json', message: 'manifest.id must be 1-48 lowercase letters, digits, - or _' })
  }
  if (typeof manifest.name !== 'string' || !manifest.name.trim() || manifest.name.length > 64 || CONTROL_CHAR_RE.test(manifest.name)) {
    errors.push({ code: 'invalid-manifest', path: 'manifest.json', message: 'manifest.name must be 1-64 printable characters' })
  }
  for (const field of ['author', 'description']) {
    if (manifest[field] != null) {
      if (typeof manifest[field] !== 'string' || manifest[field].length > 160 || CONTROL_CHAR_RE.test(manifest[field])) {
        errors.push({ code: 'invalid-manifest', path: `manifest.${field}`, message: `manifest.${field} is invalid` })
      }
    }
  }
  // Reject external URLs anywhere in manifest metadata fields.
  for (const field of ['name', 'author', 'description']) {
    if (typeof manifest[field] === 'string' && /(?:https?:|javascript:|data:|file:)/i.test(manifest[field])) {
      errors.push({ code: 'external-link-disallowed', path: `manifest.${field}`, message: `External or script URL disallowed in ${field}` })
    }
  }

  const lightTheme = validateThemePalette(manifest.themes?.light, 'themes.light', errors)
  const darkTheme = validateThemePalette(manifest.themes?.dark, 'themes.dark', errors)

  let totalBytes = manifestBytesLen
  const validatedImages = new Map()

  for (const [rawPath, rawContent] of rawFiles) {
    if (rawPath === 'manifest.json') continue
    if (!isSafeRelativePath(rawPath)) {
      errors.push({ code: 'invalid-path', path: String(rawPath), message: `Unsafe file path: ${rawPath}` })
      continue
    }
    const ext = getExtension(rawPath)
    const mime = ALLOWED_IMAGE_MIME[ext]
    if (!mime) {
      const isScript = /\.(?:m?js|cjs|ts|html?|xhtml|css|sh|bat|cmd|ps1|exe|dll|so|dylib|wasm|php|py)$/i.test(rawPath)
      errors.push({
        code: isScript ? 'script-disallowed' : 'disallowed-file-type',
        path: rawPath,
        message: `Disallowed file in skin package: ${rawPath}`,
      })
      continue
    }
    const bytes = toBytes(rawContent)
    if (!bytes || bytes.byteLength === 0) {
      errors.push({ code: 'invalid-image', path: rawPath, message: `Empty or unreadable image: ${rawPath}` })
      continue
    }
    if (bytes.byteLength > limits.maxImageBytes) {
      errors.push({
        code: 'oversized-resource',
        path: rawPath,
        message: `Image ${rawPath} exceeds ${limits.maxImageBytes} bytes`,
      })
      continue
    }
    totalBytes += bytes.byteLength
    if (totalBytes > limits.maxTotalBytes) {
      errors.push({
        code: 'oversized-resource',
        path: rawPath,
        message: `Total skin size exceeds ${limits.maxTotalBytes} bytes`,
      })
      continue
    }

    if (ext === '.svg') {
      let text
      try {
        text = utf8Decoder.decode(bytes)
      } catch {
        errors.push({ code: 'invalid-image', path: rawPath, message: `Invalid UTF-8 SVG: ${rawPath}` })
        continue
      }
      const res = validateSvgText(text, rawPath, limits)
      if (!res.ok) {
        errors.push(res.error)
        continue
      }
      validatedImages.set(rawPath, `data:image/svg+xml;charset=utf-8,${encodeURIComponent(res.text)}`)
    } else {
      const dims =
        ext === '.png'
          ? parsePngDimensions(bytes)
          : ext === '.webp'
            ? parseWebpDimensions(bytes)
            : parseJpegDimensions(bytes)
      if (!dims || dims.width < 1 || dims.height < 1) {
        errors.push({ code: 'invalid-image', path: rawPath, message: `Corrupt or spoofed image signature: ${rawPath}` })
        continue
      }
      if (dims.width > limits.maxDimension || dims.height > limits.maxDimension) {
        errors.push({
          code: 'oversized-resource',
          path: rawPath,
          message: `Image dimensions ${dims.width}x${dims.height} exceed ${limits.maxDimension}px`,
        })
        continue
      }
      validatedImages.set(rawPath, `data:${mime};base64,${bytesToBase64(bytes)}`)
    }
  }

  const resolveImageRef = (ref, fieldPath) => {
    if (typeof ref !== 'string' || !isSafeRelativePath(ref)) {
      const external = typeof ref === 'string' && /^(?:https?:|ftp:|file:|data:|javascript:|\/\/)/i.test(ref.trim())
      errors.push({
        code: external ? 'external-link-disallowed' : 'invalid-path',
        path: fieldPath,
        message: `Invalid image reference in ${fieldPath}: ${String(ref)}`,
      })
      return null
    }
    if (!validatedImages.has(ref)) {
      if (!errors.some((e) => e.path === ref)) {
        errors.push({ code: 'missing-asset', path: fieldPath, message: `Referenced image missing from skin: ${ref}` })
      }
      return null
    }
    return validatedImages.get(ref)
  }

  const lightAssets = {}
  const darkAssets = {}
  const isStaticSkin = manifest.mode === 'static' || typeof manifest.staticImage === 'string'

  if (typeof manifest.staticImage === 'string') {
    const url = resolveImageRef(manifest.staticImage, 'manifest.staticImage')
    if (url) {
      for (const state of COMPANION_STATES) lightAssets[state] = url
    }
  } else if (manifest.states && typeof manifest.states === 'object' && !Array.isArray(manifest.states)) {
    for (const [stateKey, ref] of Object.entries(manifest.states)) {
      if (!STATE_SET.has(stateKey)) {
        errors.push({ code: 'invalid-manifest', path: `states.${stateKey}`, message: `Unknown companion state: ${stateKey}` })
        continue
      }
      const url = resolveImageRef(ref, `states.${stateKey}`)
      if (url) lightAssets[stateKey] = url
    }
    if (!lightAssets.idle) {
      errors.push({ code: 'invalid-manifest', path: 'states.idle', message: 'Skin manifest must provide states.idle or staticImage' })
    } else {
      for (const state of COMPANION_STATES) {
        if (!lightAssets[state]) lightAssets[state] = lightAssets.idle
      }
    }
  } else {
    errors.push({ code: 'invalid-manifest', path: 'states', message: 'Skin manifest must provide states or staticImage' })
  }

  if (manifest.darkStates != null) {
    if (typeof manifest.darkStates !== 'object' || Array.isArray(manifest.darkStates)) {
      errors.push({ code: 'invalid-manifest', path: 'darkStates', message: 'darkStates must be an object' })
    } else {
      for (const [stateKey, ref] of Object.entries(manifest.darkStates)) {
        if (!STATE_SET.has(stateKey)) {
          errors.push({ code: 'invalid-manifest', path: `darkStates.${stateKey}`, message: `Unknown state in darkStates: ${stateKey}` })
          continue
        }
        const url = resolveImageRef(ref, `darkStates.${stateKey}`)
        if (url) darkAssets[stateKey] = url
      }
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors }
  }

  for (const state of COMPANION_STATES) {
    if (!darkAssets[state]) darkAssets[state] = lightAssets[state]
  }

  return {
    ok: true,
    skin: {
      id: manifest.id,
      name: manifest.name.trim(),
      author: manifest.author?.trim() || '',
      description: manifest.description?.trim() || '',
      mode: isStaticSkin ? 'static' : 'illustrated',
      defaultSize: manifest.defaultSize in COMPANION_SIZES ? manifest.defaultSize : 'md',
      themes: {
        light: lightTheme || { ...DEFAULT_SKIN_MANIFEST.themes.light },
        dark: darkTheme || { ...DEFAULT_SKIN_MANIFEST.themes.dark },
      },
      assets: {
        light: lightAssets,
        dark: darkAssets,
      },
      bytes: totalBytes,
      fileCount: validatedImages.size + 1,
    },
  }
}

let cachedDefaultSkin = null
export function createDefaultSkin() {
  if (!cachedDefaultSkin) {
    const res = validateSkinPackage({ manifest: DEFAULT_SKIN_MANIFEST, files: DEFAULT_SKIN_FILES })
    if (!res.ok) throw new Error('Built-in Skywing skin failed validation: ' + res.errors[0]?.message)
    cachedDefaultSkin = res.skin
  }
  return cachedDefaultSkin
}

export async function readSkinFilesFromBrowser(fileList, customLimits = {}) {
  const limits = { ...SKIN_LIMITS, ...customLimits }
  const list = Array.from(fileList || [])
  if (list.length > limits.maxFiles) {
    return {
      ok: false,
      errors: [{ code: 'oversized-resource', path: 'files', message: `Selected more than ${limits.maxFiles} files` }],
    }
  }
  const rawNames = list.map((f) => String(f.webkitRelativePath || f.name || '').replace(/\\/g, '/'))
  const firstParts = rawNames.map((n) => (n.includes('/') ? n.split('/')[0] : ''))
  const stripRoot =
    firstParts.length > 0 && firstParts[0] !== '' && firstParts.every((p) => p === firstParts[0])
  const files = new Map()
  let manifest = null
  let total = 0

  for (let i = 0; i < list.length; i++) {
    const file = list[i]
    const rel = stripRoot ? rawNames[i].slice(firstParts[0].length + 1) : rawNames[i]
    const limit = rel === 'manifest.json' ? limits.maxManifestBytes : limits.maxImageBytes
    if (file.size > limit) {
      return {
        ok: false,
        errors: [{ code: 'oversized-resource', path: rel, message: `File ${rel} exceeds ${limit} bytes` }],
      }
    }
    total += file.size
    if (total > limits.maxTotalBytes) {
      return {
        ok: false,
        errors: [{ code: 'oversized-resource', path: rel, message: `Total skin size exceeds ${limits.maxTotalBytes} bytes` }],
      }
    }
    const bytes = new Uint8Array(await file.arrayBuffer())
    if (rel === 'manifest.json') manifest = bytes
    else files.set(rel, bytes)
  }
  const bundle = { manifest, files }
  const validated = validateSkinPackage(bundle, limits)
  return validated.ok ? { ...validated, bundle } : validated
}

export function createSkinStore({
  defaultSkin = createDefaultSkin(),
  storage = null,
  storageKey = 'open-skydive:companion-skin',
} = {}) {
  let active = defaultSkin
  let previewSkin = null
  const listeners = new Set()

  if (storage && typeof storage.getItem === 'function') {
    try {
      const saved = storage.getItem(storageKey)
      if (saved) {
        const parsed = JSON.parse(saved)
        if (parsed && parsed.id && parsed.assets?.light?.idle) {
          active = parsed
        }
      }
    } catch {}
  }

  const notify = () => {
    const snapshot = { active, preview: previewSkin, displayed: previewSkin || active }
    for (const fn of listeners) fn(snapshot)
  }

  return {
    getDefault: () => defaultSkin,
    getActive: () => active,
    getPreview: () => previewSkin,
    getDisplayed: () => previewSkin || active,
    isDefault: () => active.id === defaultSkin.id && !previewSkin,
    subscribe(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    preview(bundle, limits) {
      const res = validateSkinPackage(bundle, limits)
      if (!res.ok) return res
      previewSkin = res.skin
      notify()
      return res
    },
    applyPreview() {
      if (!previewSkin) return { ok: false, errors: [{ code: 'no-preview', path: '', message: 'No preview skin active' }] }
      active = previewSkin
      previewSkin = null
      if (storage && typeof storage.setItem === 'function') {
        try {
          storage.setItem(storageKey, JSON.stringify(active))
        } catch {}
      }
      notify()
      return { ok: true, skin: active }
    },
    cancelPreview() {
      if (!previewSkin) return false
      previewSkin = null
      notify()
      return true
    },
    importSkin(bundle, limits) {
      const res = this.preview(bundle, limits)
      if (!res.ok) return res
      return this.applyPreview()
    },
    restoreDefault() {
      active = defaultSkin
      previewSkin = null
      if (storage && typeof storage.removeItem === 'function') {
        try {
          storage.removeItem(storageKey)
        } catch {}
      }
      notify()
      return active
    },
  }
}

// --- Tray menu integration helper ---

export function companionTrayItems({
  enabled = true,
  clickThrough = false,
  lang = 'zh',
  onToggleEnabled,
  onToggleClickThrough,
  onOpenPreview,
} = {}) {
  const L = stateLabels(lang).ui
  return [
    {
      id: 'companionEnabled',
      label: L.enabled,
      type: 'checkbox',
      checked: enabled === true,
      click: () => onToggleEnabled?.(!enabled),
    },
    {
      id: 'companionClickThrough',
      label: L.clickThrough,
      type: 'checkbox',
      checked: clickThrough === true,
      click: () => onToggleClickThrough?.(!clickThrough),
    },
    {
      id: 'companionPreview',
      label: L.title,
      click: () => onOpenPreview?.(),
    },
  ]
}

// --- UI Mount: Companion Widget ---

function resolveThemeMode(theme, darkQuery) {
  if (theme === 'dark' || theme === 'light') return theme
  return darkQuery?.matches ? 'dark' : 'light'
}

export function mountCompanion(root, callbacks = {}) {
  if (!root) throw new Error('mountCompanion requires a root element')
  const doc = root.ownerDocument || globalThis.document
  const timerApi = callbacks.timers || {
    setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
    clearTimeout: (id) => globalThis.clearTimeout(id),
  }
  const matchMediaFn =
    callbacks.matchMedia ||
    (typeof globalThis.window?.matchMedia === 'function'
      ? (q) => globalThis.window.matchMedia(q)
      : null)

  const darkQuery = matchMediaFn?.('(prefers-color-scheme: dark)') || null
  const motionQuery = matchMediaFn?.('(prefers-reduced-motion: reduce)') || null

  const skinStore = callbacks.skinStore || createSkinStore()
  let config = { ...DEFAULT_COMPANION_CONFIG, ...(callbacks.config || {}) }
  let lang = normalizeLang(callbacks.lang)
  let state = resolveCompanionState(callbacks.state || 'idle')
  let placement = null
  let lastClickThrough = null
  let sleepTimer = null
  let settleTimer = null
  let disposed = false

  const el = doc.createElement('div')
  el.className = 'sd-companion'
  el.dataset.role = 'companion'

  const trigger = doc.createElement('button')
  trigger.type = 'button'
  trigger.className = 'sd-companion-trigger'

  const img = doc.createElement('img')
  img.className = 'sd-companion-art'
  img.alt = ''
  img.draggable = false
  img.decoding = 'async'

  const dot = doc.createElement('span')
  dot.className = 'sd-companion-dot'
  dot.setAttribute('aria-hidden', 'true')

  trigger.append(img, dot)

  const labelEl = doc.createElement('span')
  labelEl.className = 'sd-companion-label'
  labelEl.setAttribute('role', 'status')
  labelEl.setAttribute('aria-live', 'polite')

  const closeBtn = doc.createElement('button')
  closeBtn.type = 'button'
  closeBtn.className = 'sd-companion-close'
  closeBtn.textContent = '×'

  el.append(trigger, labelEl, closeBtn)
  root.append(el)

  function clearTimers() {
    if (sleepTimer != null) {
      timerApi.clearTimeout(sleepTimer)
      sleepTimer = null
    }
    if (settleTimer != null) {
      timerApi.clearTimeout(settleTimer)
      settleTimer = null
    }
  }

  function scheduleLifecycleTimers() {
    clearTimers()
    if (disposed || !config.enabled) return
    if (state === 'idle' && config.autoSleep && config.sleepAfterMs > 0) {
      sleepTimer = timerApi.setTimeout(() => {
        sleepTimer = null
        if (disposed || !config.enabled || state !== 'idle') return
        state = 'sleeping'
        render()
        callbacks.onStateChange?.(state)
      }, config.sleepAfterMs)
      sleepTimer?.unref?.()
    } else if (state === 'success' && config.autoSettle && config.successHoldMs > 0) {
      settleTimer = timerApi.setTimeout(() => {
        settleTimer = null
        if (disposed || !config.enabled || state !== 'success') return
        state = 'idle'
        scheduleLifecycleTimers()
        render()
        callbacks.onStateChange?.(state)
      }, config.successHoldMs)
      settleTimer?.unref?.()
    }
  }

  function effectiveReducedMotion() {
    return Boolean(config.reducedMotion || motionQuery?.matches)
  }

  function render() {
    if (disposed) return
    const skin = skinStore.getDisplayed()
    const resolvedTheme = resolveThemeMode(config.theme, darkQuery)
    const palette = skin.themes?.[resolvedTheme] || DEFAULT_SKIN_MANIFEST.themes[resolvedTheme]
    const reduced = effectiveReducedMotion()
    const staticOn = Boolean(config.staticMode || skin.mode === 'static')
    const compact = Boolean(placement?.compact)
    const visible = Boolean(config.enabled && (placement ? placement.visible : true))
    const clickThrough = Boolean(placement ? placement.clickThrough : config.clickThrough)
    const sizePx = compact ? Math.min(28, normalizeSizePx(config.size)) : normalizeSizePx(config.size)
    const motionActive =
      visible && !reduced && !staticOn && !compact && ACTIVE_MOTION_STATES.has(state)

    el.hidden = !visible
    el.dataset.state = state
    el.dataset.theme = resolvedTheme
    el.dataset.skin = skin.id
    el.dataset.static = String(staticOn)
    el.dataset.reducedMotion = String(reduced)
    el.dataset.motion = motionActive ? 'active' : 'off'
    el.dataset.compact = String(compact)
    el.dataset.clickThrough = String(clickThrough)
    el.style.setProperty('--sd-size', `${sizePx}px`)

    if (palette) {
      if (palette.surface) el.style.setProperty('--sd-surface', palette.surface)
      if (palette.border) el.style.setProperty('--sd-border', palette.border)
      if (palette.accent) el.style.setProperty('--sd-accent', palette.accent)
      if (palette.text) el.style.setProperty('--sd-text', palette.text)
      if (palette.badge) el.style.setProperty('--sd-badge', palette.badge)
    }

    if (placement && callbacks.applyPosition !== false) {
      el.dataset.positioned = 'fixed'
      el.style.left = `${placement.x}px`
      el.style.top = `${placement.y}px`
    } else {
      delete el.dataset.positioned
      el.style.left = ''
      el.style.top = ''
    }

    const assetMap = skin.assets?.[resolvedTheme] || skin.assets?.light || {}
    const nextSrc = staticOn ? assetMap.idle || assetMap[state] || '' : assetMap[state] || assetMap.idle || ''
    if (img.getAttribute('src') !== nextSrc) {
      img.setAttribute('src', nextSrc)
    }

    const L = stateLabels(lang)
    const stateText = L.states[state] || state
    trigger.setAttribute('aria-label', `${skin.name} · ${stateText}`)
    trigger.title = `${skin.name} · ${stateText}`
    labelEl.hidden = !config.showLabel || compact
    labelEl.textContent = stateText
    closeBtn.hidden = !config.showCloseButton || compact || clickThrough
    closeBtn.title = L.ui.closeCompanion
    closeBtn.setAttribute('aria-label', L.ui.closeCompanion)

    if (lastClickThrough !== clickThrough) {
      lastClickThrough = clickThrough
      callbacks.onClickThroughChange?.(clickThrough)
    }
  }

  const onTriggerClick = () => {
    if (disposed || el.dataset.clickThrough === 'true') return
    callbacks.onTogglePanel?.({ state })
  }
  const onTriggerKeyDown = (event) => {
    if (disposed) return
    if (event.key === 'Escape') {
      callbacks.onStop?.('companion-escape')
    }
  }
  const onCloseClick = (event) => {
    event?.stopPropagation?.()
    if (disposed) return
    config = { ...config, enabled: false }
    clearTimers()
    render()
    callbacks.onClose?.()
  }
  const onMediaChange = () => render()

  trigger.addEventListener('click', onTriggerClick)
  trigger.addEventListener('keydown', onTriggerKeyDown)
  closeBtn.addEventListener('click', onCloseClick)
  darkQuery?.addEventListener?.('change', onMediaChange)
  motionQuery?.addEventListener?.('change', onMediaChange)
  const unsubscribeSkin = skinStore.subscribe(() => render())

  scheduleLifecycleTimers()
  render()

  function setState(nextState) {
    if (disposed) return state
    const resolved = resolveCompanionState(nextState)
    const changed = resolved !== state
    state = resolved
    scheduleLifecycleTimers()
    render()
    if (changed) callbacks.onStateChange?.(state)
    return state
  }

  function setConfig(patch = {}) {
    if (disposed || !patch || typeof patch !== 'object') return { ...config }
    config = { ...config, ...patch }
    if (!config.enabled) clearTimers()
    else scheduleLifecycleTimers()
    render()
    return { ...config }
  }

  function update(next = {}) {
    if (disposed || !next || typeof next !== 'object') return
    if (next.lang) lang = normalizeLang(next.lang)
    if (next.config && typeof next.config === 'object') {
      config = { ...config, ...next.config }
    }
    if (next.state !== undefined) {
      state = resolveCompanionState(next.state)
    } else if (next.session !== undefined) {
      state = resolveCompanionState({ ...next.session, sleepAfterMs: config.sleepAfterMs })
    }
    if (next.placement) {
      placement = next.placement
      callbacks.onPlacementChange?.(placement)
    } else if (
      next.displays ||
      next.avoidRects ||
      next.approvalRect ||
      next.pointer ||
      next.approvalActive !== undefined ||
      next.fullscreenActive !== undefined
    ) {
      placement = computeCompanionPlacement({
        enabled: config.enabled,
        size: config.size,
        anchor: config.anchor,
        margin: config.margin,
        clickThrough: config.clickThrough,
        fullscreenBehavior: config.fullscreenBehavior,
        avoidPointer: config.avoidPointer,
        pointerAvoidRadius: config.pointerAvoidRadius,
        displays: next.displays,
        activeDisplayId: next.activeDisplayId,
        pointer: next.pointer,
        avoidRects: next.avoidRects,
        approvalRect: next.approvalRect,
        approvalActive: next.approvalActive,
        fullscreenActive: next.fullscreenActive,
        allowCrossDisplayAvoidance: next.allowCrossDisplayAvoidance,
      })
      callbacks.onPlacementChange?.(placement)
    }
    scheduleLifecycleTimers()
    render()
  }

  function getRuntimeInfo() {
    return {
      disposed,
      enabled: config.enabled,
      state,
      motion: el.dataset.motion,
      activeTimers: (sleepTimer != null ? 1 : 0) + (settleTimer != null ? 1 : 0),
      rafCount: 0,
      intervalCount: 0,
      clickThrough: el.dataset.clickThrough === 'true',
      compact: el.dataset.compact === 'true',
      visible: !el.hidden,
      theme: el.dataset.theme,
      skinId: skinStore.getDisplayed().id,
    }
  }

  function dispose() {
    if (disposed) return
    disposed = true
    clearTimers()
    trigger.removeEventListener('click', onTriggerClick)
    trigger.removeEventListener('keydown', onTriggerKeyDown)
    closeBtn.removeEventListener('click', onCloseClick)
    darkQuery?.removeEventListener?.('change', onMediaChange)
    motionQuery?.removeEventListener?.('change', onMediaChange)
    unsubscribeSkin()
    el.remove()
  }

  return {
    element: el,
    update,
    setState,
    setConfig,
    getState: () => state,
    getConfig: () => ({ ...config }),
    getPlacement: () => (placement ? { ...placement } : null),
    getRuntimeInfo,
    dispose,
  }
}

// --- UI Mount: Standalone State Preview & Skin Import/Restore Panel ---

export function mountCompanionPreview(root, callbacks = {}) {
  if (!root) throw new Error('mountCompanionPreview requires a root element')
  const doc = root.ownerDocument || globalThis.document
  const lang = normalizeLang(callbacks.lang)
  const L = stateLabels(lang)
  const skinStore = callbacks.skinStore || createSkinStore()

  let config = {
    ...DEFAULT_COMPANION_CONFIG,
    showLabel: true,
    showCloseButton: false,
    autoSleep: false,
    autoSettle: false,
    ...(callbacks.config || {}),
  }
  let selectedState = resolveCompanionState(callbacks.state || 'idle')
  let simFullscreen = false
  let simApproval = false
  let lastError = ''
  let disposed = false

  const wrap = doc.createElement('section')
  wrap.className = 'sd-companion-preview'
  wrap.setAttribute('aria-label', L.ui.title)

  const head = doc.createElement('div')
  head.className = 'sd-companion-preview-head'
  const title = doc.createElement('h2')
  title.textContent = L.ui.title
  const skinStatus = doc.createElement('span')
  skinStatus.className = 'sd-companion-skin-name'
  head.append(title, skinStatus)

  const stage = doc.createElement('div')
  stage.className = 'sd-companion-preview-stage'
  const stageSlot = doc.createElement('div')
  const stageMeta = doc.createElement('div')
  stageMeta.className = 'sd-companion-preview-meta'
  const metaTitle = doc.createElement('strong')
  const metaDetail = doc.createElement('span')
  stageMeta.append(metaTitle, metaDetail)
  stage.append(stageSlot, stageMeta)

  const companion = mountCompanion(stageSlot, {
    config,
    state: selectedState,
    skinStore,
    lang,
    applyPosition: false,
    timers: callbacks.timers,
    matchMedia: callbacks.matchMedia,
    onTogglePanel: callbacks.onTogglePanel,
    onStop: callbacks.onStop,
  })

  const stateGrid = doc.createElement('div')
  stateGrid.className = 'sd-companion-state-grid'
  const stateButtons = new Map()
  for (const st of COMPANION_STATES) {
    const btn = doc.createElement('button')
    btn.type = 'button'
    btn.className = 'sd-companion-state-btn'
    btn.dataset.state = st
    const thumb = doc.createElement('img')
    thumb.alt = ''
    thumb.draggable = false
    const text = doc.createElement('span')
    text.textContent = L.states[st]
    btn.append(thumb, text)
    btn.addEventListener('click', () => selectState(st))
    stateGrid.append(btn)
    stateButtons.set(st, { btn, thumb })
  }

  const controls = doc.createElement('div')
  controls.className = 'sd-companion-controls'

  const makeCheck = (id, labelText, initial, onChange) => {
    const label = doc.createElement('label')
    const input = doc.createElement('input')
    input.type = 'checkbox'
    input.dataset.control = id
    input.checked = Boolean(initial)
    input.addEventListener('change', () => onChange(input.checked))
    label.append(input, doc.createTextNode(labelText))
    controls.append(label)
    return input
  }

  const makeSelect = (id, labelText, options, initial, onChange) => {
    const label = doc.createElement('label')
    const select = doc.createElement('select')
    select.dataset.control = id
    for (const [val, txt] of options) {
      const opt = doc.createElement('option')
      opt.value = val
      opt.textContent = txt
      if (val === initial) opt.selected = true
      select.append(opt)
    }
    select.addEventListener('change', () => onChange(select.value))
    label.append(doc.createTextNode(labelText), select)
    controls.append(label)
    return select
  }

  const enabledChk = makeCheck('enabled', L.ui.enabled, config.enabled, (v) => patchConfig({ enabled: v }))
  const staticChk = makeCheck('staticMode', L.ui.staticMode, config.staticMode, (v) => patchConfig({ staticMode: v }))
  const clickChk = makeCheck('clickThrough', L.ui.clickThrough, config.clickThrough, (v) => patchConfig({ clickThrough: v }))
  const motionChk = makeCheck('reducedMotion', L.ui.reducedMotion, config.reducedMotion, (v) =>
    patchConfig({ reducedMotion: v }),
  )
  const fsChk = makeCheck('fullscreen', L.ui.fullscreen, simFullscreen, (v) => {
    simFullscreen = v
    sync()
  })
  const appChk = makeCheck('approval', L.ui.approval, simApproval, (v) => {
    simApproval = v
    sync()
  })
  const sizeSel = makeSelect(
    'size',
    L.ui.size,
    [
      ['sm', L.ui.sizeSm],
      ['md', L.ui.sizeMd],
      ['lg', L.ui.sizeLg],
    ],
    String(config.size),
    (v) => patchConfig({ size: v }),
  )
  const themeSel = makeSelect(
    'theme',
    L.ui.theme,
    [
      ['system', L.ui.themeSystem],
      ['light', L.ui.themeLight],
      ['dark', L.ui.themeDark],
    ],
    config.theme,
    (v) => patchConfig({ theme: v }),
  )

  const skinBar = doc.createElement('div')
  skinBar.className = 'sd-companion-skin-bar'

  const fileInput = doc.createElement('input')
  fileInput.type = 'file'
  fileInput.multiple = true
  fileInput.accept = '.json,.png,.webp,.jpg,.jpeg,.svg'
  fileInput.hidden = true
  fileInput.dataset.control = 'skinFiles'

  const importBtn = doc.createElement('button')
  importBtn.type = 'button'
  importBtn.className = 'sd-companion-btn'
  importBtn.dataset.action = 'import'
  importBtn.textContent = L.ui.importSkin
  importBtn.addEventListener('click', () => fileInput.click())

  const restoreBtn = doc.createElement('button')
  restoreBtn.type = 'button'
  restoreBtn.className = 'sd-companion-btn'
  restoreBtn.dataset.action = 'restore'
  restoreBtn.textContent = L.ui.restoreDefault
  restoreBtn.addEventListener('click', () => restoreDefault())

  skinBar.append(fileInput, importBtn, restoreBtn)

  const previewBanner = doc.createElement('div')
  previewBanner.className = 'sd-companion-banner'
  previewBanner.hidden = true
  const bannerText = doc.createElement('span')
  const bannerActions = doc.createElement('div')
  bannerActions.style.display = 'flex'
  bannerActions.style.gap = '6px'

  const applyBtn = doc.createElement('button')
  applyBtn.type = 'button'
  applyBtn.className = 'sd-companion-btn primary'
  applyBtn.dataset.action = 'apply'
  applyBtn.textContent = L.ui.applyPreview
  applyBtn.addEventListener('click', () => applyPreview())

  const cancelBtn = doc.createElement('button')
  cancelBtn.type = 'button'
  cancelBtn.className = 'sd-companion-btn'
  cancelBtn.dataset.action = 'cancel'
  cancelBtn.textContent = L.ui.cancelPreview
  cancelBtn.addEventListener('click', () => cancelPreview())

  bannerActions.append(applyBtn, cancelBtn)
  previewBanner.append(bannerText, bannerActions)

  const errorBox = doc.createElement('div')
  errorBox.className = 'sd-companion-error'
  errorBox.setAttribute('role', 'alert')
  errorBox.hidden = true

  fileInput.addEventListener('change', async () => {
    if (!fileInput.files?.length) return
    const res = await readSkinFilesFromBrowser(fileInput.files)
    fileInput.value = ''
    if (!res.ok) {
      lastError = res.errors.map((e) => e.message).join(' · ')
      sync()
      callbacks.onError?.(res.errors)
      return
    }
    previewBundle(res.bundle)
  })

  wrap.append(head, previewBanner, errorBox, stage, stateGrid, controls, skinBar)
  root.append(wrap)

  function previewBundle(bundle, limits) {
    const res = skinStore.preview(bundle, limits)
    if (!res.ok) {
      lastError = res.errors.map((e) => e.message).join(' · ')
      sync()
      callbacks.onError?.(res.errors)
      return res
    }
    lastError = ''
    sync()
    callbacks.onPreview?.(res.skin)
    return res
  }

  function applyPreview() {
    const res = skinStore.applyPreview()
    if (res.ok) {
      lastError = ''
      callbacks.onApplySkin?.(res.skin)
    }
    sync()
    return res
  }

  function cancelPreview() {
    skinStore.cancelPreview()
    lastError = ''
    sync()
  }

  function restoreDefault() {
    const def = skinStore.restoreDefault()
    lastError = ''
    callbacks.onRestoreDefault?.(def)
    sync()
    return def
  }

  function selectState(st) {
    selectedState = resolveCompanionState(st)
    sync()
    return selectedState
  }

  function patchConfig(patch) {
    config = { ...config, ...patch }
    callbacks.onConfigChange?.({ ...config })
    sync()
  }

  function sync() {
    if (disposed) return
    const displayed = skinStore.getDisplayed()
    const previewing = skinStore.getPreview()
    const samplePlacement = computeCompanionPlacement({
      enabled: config.enabled,
      size: config.size,
      anchor: config.anchor,
      clickThrough: config.clickThrough,
      fullscreenActive: simFullscreen,
      fullscreenBehavior: config.fullscreenBehavior,
      approvalActive: simApproval,
      approvalRect: simApproval ? { x: 860, y: 560, width: 400, height: 220, kind: 'approval' } : null,
      displays: [{ id: 'preview', bounds: { x: 0, y: 0, width: 1280, height: 800 }, workArea: { x: 0, y: 0, width: 1280, height: 800 }, primary: true }],
    })

    companion.update({
      config,
      state: selectedState,
      placement: samplePlacement,
    })

    const rt = companion.getRuntimeInfo()
    wrap.dataset.theme = rt.theme
    skinStatus.textContent = (previewing ? L.ui.previewing : L.ui.activeSkin) + displayed.name

    previewBanner.hidden = !previewing
    if (previewing) bannerText.textContent = `${L.ui.previewing}${previewing.name} (${previewing.id})`

    errorBox.hidden = !lastError
    errorBox.textContent = lastError

    metaTitle.textContent = rt.visible ? `${displayed.name} · ${L.states[selectedState]}` : L.ui.hiddenHint
    metaDetail.textContent = `motion=${rt.motion} · clickThrough=${rt.clickThrough} · compact=${rt.compact} · anchor=${samplePlacement.anchor} (${samplePlacement.reason})`

    const thumbs = displayed.assets?.[rt.theme] || displayed.assets?.light || {}
    for (const [st, { btn, thumb }] of stateButtons) {
      btn.setAttribute('aria-pressed', String(st === selectedState))
      const src = config.staticMode || displayed.mode === 'static' ? thumbs.idle : thumbs[st] || thumbs.idle
      if (thumb.getAttribute('src') !== src) thumb.setAttribute('src', src)
    }

    enabledChk.checked = config.enabled
    staticChk.checked = config.staticMode
    clickChk.checked = config.clickThrough
    motionChk.checked = config.reducedMotion
    fsChk.checked = simFullscreen
    appChk.checked = simApproval
    sizeSel.value = String(config.size)
    themeSel.value = config.theme
    restoreBtn.disabled = skinStore.isDefault()
  }

  const unsub = skinStore.subscribe(() => sync())
  sync()

  return {
    element: wrap,
    companion,
    update(next = {}) {
      if (next.config) config = { ...config, ...next.config }
      if (next.state) selectedState = resolveCompanionState(next.state)
      if (typeof next.fullscreenActive === 'boolean') simFullscreen = next.fullscreenActive
      if (typeof next.approvalActive === 'boolean') simApproval = next.approvalActive
      sync()
    },
    selectState,
    previewBundle,
    applyPreview,
    cancelPreview,
    restoreDefault,
    getSnapshot: () => ({
      state: selectedState,
      config: { ...config },
      skinId: skinStore.getDisplayed().id,
      previewing: Boolean(skinStore.getPreview()),
      error: lastError,
      runtime: companion.getRuntimeInfo(),
    }),
    dispose() {
      if (disposed) return
      disposed = true
      unsub()
      companion.dispose()
      wrap.remove()
    },
  }
}
