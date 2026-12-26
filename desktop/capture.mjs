import { isAxClick } from '../src/actions.mjs'
import { frameLayout, maskScreenRect, viewport } from '../src/viewport.mjs'
import { sameDisplayMetrics, withOverlayHidden } from './virtual-pointer.mjs'

// Evidence belongs to one local comparison. Keep its quantized thumbnail out
// of enumerable task data, provider prompts, logs and saved activity reports.
const features = new WeakMap()
const masked = 0x8000

// Both capture paths paint the panel #e4e9ef. A single antialiased glyph
// pixel often decodes to the same grey, especially on pale blue buttons.
// Only treat the colour as a panel where it forms a solid neighbourhood.
function panelColour(bytes, p, tolerance) {
  return (
    Math.abs(bytes[p] - 239) <= tolerance &&
    Math.abs(bytes[p + 1] - 233) <= tolerance &&
    Math.abs(bytes[p + 2] - 228) <= tolerance
  )
}

function panelPixel(bytes, width, height, i) {
  if (!panelColour(bytes, i * 4, 6)) return false
  const x = i % width,
    y = Math.floor(i / width)
  let count = 0
  for (let row = Math.max(0, y - 1); row <= Math.min(height - 1, y + 1); row++) {
    for (let col = Math.max(0, x - 1); col <= Math.min(width - 1, x + 1); col++) {
      if (panelColour(bytes, (row * width + col) * 4, 3)) count++
    }
  }
  return count >= 6
}

export function visualEvidence(nativeImage, frame) {
  try {
    const source = nativeImage.createFromDataURL(frame)
    if (source.isEmpty()) return null
    const size = source.getSize()
    // At 384 px a 12 px label can collapse to a nearly solid patch. Keep
    // enough texture to distinguish a small control from blank space.
    const scale = Math.min(1, 768 / size.width, 512 / size.height)
    const width = Math.round(size.width * scale)
    const height = Math.round(size.height * scale)
    if (width < 12 || height < 12) return null
    const small = scale < 1 ? source.resize({ width, height, quality: 'good' }) : source
    const bytes = small.toBitmap({ scaleFactor: 1 })
    if (bytes.length !== width * height * 4) return null
    const colors = new Uint16Array(width * height)
    for (let i = 0; i < colors.length; i++) {
      const b = bytes[i * 4],
        g = bytes[i * 4 + 1],
        r = bytes[i * 4 + 2]
      colors[i] = panelPixel(bytes, width, height, i) ? masked : ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3)
    }
    const evidence = Object.freeze({ width, height, sourceWidth: size.width, sourceHeight: size.height })
    features.set(evidence, colors)
    return evidence
  } catch {
    return null
  }
}

function comparable(a, b) {
  return (
    features.has(a) && features.has(b) && a.sourceWidth === b.sourceWidth && a.sourceHeight === b.sourceHeight
  )
}

function distance(a, b) {
  return (
    8 *
    Math.max(
      Math.abs((a >> 10) - (b >> 10)),
      Math.abs(((a >> 5) & 31) - ((b >> 5) & 31)),
      Math.abs((a & 31) - (b & 31)),
    )
  )
}

const targetRadius = (width, height) => Math.max(4, Math.round(Math.min(width, height) * 0.04))

// Convert the verification patch, rounding allowance and the four-pixel
// capture mask border back to the display's coordinate system.
export function targetPadding(area, evidence) {
  const { width, height, sourceWidth, sourceHeight } = evidence
  const radius = targetRadius(width, height) + 1
  const patch = radius * Math.max(area.width / width, area.height / height)
  const border = 4 * Math.max(area.width / sourceWidth, area.height / sourceHeight)
  return Math.max(10, Math.ceil(patch + border))
}

function targetArea({ width, height }, action) {
  const { x, y } = action ?? {}
  if (![x, y].every((v) => Number.isFinite(v) && v >= 0 && v <= 1000)) return null
  const cx = Math.round((x * (width - 1)) / 1000)
  const cy = Math.round((y * (height - 1)) / 1000)
  const radius = targetRadius(width, height)
  return {
    left: Math.max(0, cx - radius),
    right: Math.min(width - 1, cx + radius),
    top: Math.max(0, cy - radius),
    bottom: Math.min(height - 1, cy + radius),
  }
}

// Reject blank or obscured targets even when both frames are identical.
// This is a local stability check, not a replacement for OCR or approval.
// Only the planning watcher can opt into ignoring a blinking caret.
export function inspectTarget(before, after, click, { tolerateCaret = false } = {}) {
  if (!comparable(before, after)) return false
  const area = targetArea(before, click)
  if (!area) return false
  const a = features.get(before),
    b = features.get(after)
  const localSize = (area.right - area.left + 1) * (area.bottom - area.top + 1)
  const maxInk = tolerateCaret && localSize >= 400 ? Math.min(20, Math.floor(localSize * 0.015)) : 0
  let horizontal = 0,
    vertical = 0,
    ink = 0,
    rows = 0,
    lastRow = -1,
    first = -1,
    minX = Infinity,
    maxX = -1,
    minY = Infinity,
    maxY = -1
  for (let y = area.top; y <= area.bottom; y++) {
    for (let x = area.left; x <= area.right; x++) {
      const i = y * before.width + x
      if (a[i] === masked || b[i] === masked) return false
      const delta = distance(a[i], b[i])
      if (delta >= 24) {
        if (!maxInk) return false
        // A shifted stroke removes ink on one side and adds it on the other.
        if (first < 0) first = i
        else if ((a[i] < b[i]) !== (a[first] < b[first])) return false
        if (x < minX) minX = x
        if (x > maxX) maxX = x
        if (y < minY) minY = y
        if (y > maxY) maxY = y
        if (maxX - minX > 1 || maxY - minY > 18) return false
        // JPEG resizing can leave a faint fringe around a continuous stroke.
        if (delta >= 48) {
          if (++ink > maxInk) return false
          if (lastRow !== y) {
            if (rows && y !== lastRow + 1) return false
            rows++
            lastRow = y
          }
        }
      }
      if (x > area.left && distance(a[i], a[i - 1]) >= 48) horizontal++
      if (y > area.top && distance(a[i], a[i - before.width]) >= 48) vertical++
    }
  }
  if (first >= 0 && (rows < 5 || maxY - minY + 1 > rows + 2)) return false
  return horizontal >= 4 && vertical >= 4
}

// A reviewed click can land inside an empty search bar or chat composer whose
// center has no texture. Keep inspectTarget strict for textured controls, and
// allow an originally uniform, unmasked region only while it stays unchanged
// (tolerating a tiny blinking caret).
export function isTargetStable(before, after, click, { allowUniform = true } = {}) {
  if (!comparable(before, after)) return false
  if (inspectTarget(before, before, click)) return inspectTarget(before, after, click)
  if (!allowUniform) return false
  const area = targetArea(before, click)
  if (!area) return false
  const a = features.get(before),
    b = features.get(after)
  let changed = 0
  const localSize = (area.right - area.left + 1) * (area.bottom - area.top + 1)
  const budget = Math.max(4, Math.floor(localSize * 0.015))
  for (let y = area.top; y <= area.bottom; y++) {
    for (let x = area.left; x <= area.right; x++) {
      const i = y * before.width + x
      if (a[i] === masked || b[i] === masked) return false
      if (distance(a[i], b[i]) >= 24 && ++changed > budget) return false
    }
  }
  return true
}

// A repaint at a target or a distributed content change can justify a new
// model observation. Neither alone proves that the requested goal succeeded.
export function compareEvidence(
  before,
  after,
  action,
  { delta = 32, targetFraction = 0.035, bodyFraction = 0.09, allowListUpdate = false } = {},
) {
  if (!comparable(before, after)) return { changed: false, target: false, body: false, relevant: false }
  const a = features.get(before),
    b = features.get(after)
  const { width, height } = before
  const area = targetArea(before, action)
  const bins = new Uint32Array(16)
  const bands = allowListUpdate && new Uint32Array(12)
  let outline = 0
  let changedPixels = 0,
    near = 0,
    content = 0
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x
      if (a[i] === masked || b[i] === masked) continue
      const contrast = distance(a[i], b[i])
      if (
        allowListUpdate &&
        area &&
        contrast >= 16 &&
        y >= area.top &&
        y <= area.bottom &&
        x >= area.left - width * 0.04 &&
        x <= area.right + width * 0.04
      )
        outline++
      if (contrast < delta) continue
      changedPixels++
      if (area && x >= area.left && x <= area.right && y >= area.top && y <= area.bottom) near++
      // Ignore the outside edges for broad transitions (clocks, status bars).
      if (x < width * 0.08 || x >= width * 0.92 || y < height * 0.08 || y >= height * 0.92) continue
      bins[Math.floor((y * 4) / height) * 4 + Math.floor((x * 4) / width)]++
      if (allowListUpdate) bands[Math.floor((y * 12) / height)]++
      content++
    }
  }
  const localSize = area ? (area.right - area.left + 1) * (area.bottom - area.top + 1) : 0
  const target = near >= Math.max(6, localSize * targetFraction)
  const pixels = width * height
  const body = content >= bodyFraction * pixels && bins.filter((count) => count >= pixels * 0.003).length >= 4
  // A thin tab outline accompanied by new list rows can be much smaller
  // than a navigation repaint. Only allow a fresh look at the NEXT clause:
  // this evidence alone can never complete a task or validate a cached point.
  const list =
    allowListUpdate &&
    outline >= Math.max(10, localSize * 0.007) &&
    content >= pixels * 0.0035 &&
    bands.filter((n) => n >= pixels * 0.0008).length >= 2
  return { changed: changedPixels >= 6, target, body, relevant: target || body || list }
}

// Align two crops of the already masked observations. The model sees
// only the selected region, never an additional desktop capture.
export function selectionPanels(nativeImage, before, after, point) {
  if (!before || !after || ![point?.x, point?.y].every(n => n >= 0 && n <= 1000 && Number.isFinite(n))) return
  try {
    const frames = [before, after].map(url => nativeImage.createFromDataURL(url))
    const { width: w, height: h } = frames[0].getSize()
    if (w < 48 || h < 48 || frames.some(f => f.isEmpty() || f.getSize().width !== w || f.getSize().height !== h)) return
    const width = Math.min(720, w)
    const height = Math.min(320, h)
    const x = Math.max(0, Math.min(w - width, Math.round(w * point.x / 1000 - width / 2)))
    const y = Math.max(0, Math.min(h - height, Math.round(h * point.y / 1000 - height * 0.65)))
    const parts = frames.map(f => f.crop({ x, y, width, height }).toBitmap({ scaleFactor: 1 }))
    if (parts.some(p => p.length !== width * height * 4)) return
    return nativeImage.createFromBitmap(Buffer.concat(parts), { width, height: height * 2 }).toDataURL()
  } catch {
    return undefined
  }
}

export async function revalidateAction({ planned, action, capture, review, signal, verifyTarget, settle = [0] }) {
  signal.throwIfAborted()
  if (!planned?.evidence) return false
  // A cleared approval marker can survive for one compositor frame.
  // Re-sample a covered target only, and never retry after a model vote.
  const strictTarget = !!(action?.messageReview || action?.review || isAxClick(action))
  const targetMatches = (before, after) =>
    strictTarget ? inspectTarget(before, after, action) : isTargetStable(before, after, action)
  let current
  for (const ms of settle) {
    const sample = await capture(ms)
    signal.throwIfAborted()
    if (!comparable(planned.evidence, sample?.evidence)) return false
    if (!verifyTarget || targetMatches(planned.evidence, sample.evidence)) {
      current = sample
      break
    }
  }
  if (!current) return false

  const options = { bodyFraction: 0.03 }
  if (!compareEvidence(planned.evidence, current.evidence, action, options).relevant) return true

  const verdict = await review(current)
  signal.throwIfAborted()
  if (verdict !== 'keep') return false
  // A vote can only authorize the frame the reviewer actually saw.
  const latest = await capture()
  signal.throwIfAborted()
  return comparable(current.evidence, latest?.evidence) &&
    !compareEvidence(current.evidence, latest.evidence, action, options).relevant &&
    (!verifyTarget || targetMatches(current.evidence, latest.evidence))
}

// Cap physical capture edge so 5K/8K displays stay bounded in memory while
// preserving full physical pixels for HiDPI displays up to 4K and crops up to 1440x960.
const MAX_CAPTURE_EDGE = 3840

function captureThumbnailSize(display) {
  const base = display?.size ?? display?.bounds
  const width = base?.width
  const height = base?.height
  if (!(Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0)) return display?.size
  const scale = Number.isFinite(display.scaleFactor) && display.scaleFactor > 1 ? display.scaleFactor : 1
  const physicalWidth = width * scale
  const physicalHeight = height * scale
  const fit = Math.min(1, MAX_CAPTURE_EDGE / physicalWidth, MAX_CAPTURE_EDGE / physicalHeight)
  return {
    width: Math.max(1, Math.round(physicalWidth * fit)),
    height: Math.max(1, Math.round(physicalHeight * fit)),
  }
}

function matchesX11CaptureId(displayId, sourceId) {
  // Electron's X11 MonitorAtomIdToDisplayId stores the 64-bit EDID ID as uint32.
  const low = Number(sourceId) >>> 0
  if (String(low) !== sourceId || !Number.isInteger(displayId) || displayId < 2 ** 32) return false
  // Rebuild the ID before comparing. Above 2^53 the screen API's JS number
  // may already have rounded away some low bits (electron/electron#41755).
  const high = Math.round((displayId - low) / 2 ** 32)
  return high * 2 ** 32 + low === displayId
}

export function selectDisplaySource(sources, display, getDisplays, { x11 = false } = {}) {
  if (display?.id == null || !Array.isArray(sources)) return null
  const id = String(display.id)
  const matches = sources.filter(
    (s) => s && s.display_id != null && String(s.display_id) !== '' && String(s.display_id) === id,
  )
  if (matches.length > 1) return null

  // Even an exact 32-bit ID can be another display's truncated ID on X11.
  // Recheck the selection before capturing. Inferring a truncated ID requires
  // a one-to-one mapping, but an unrelated unnamed source needn't block an exact ID.
  if (x11 && (matches.length || sources.some((s) => matchesX11CaptureId(display.id, s?.display_id)))) {
    const displays = getDisplays()
    if (!Array.isArray(displays) || displays.length !== sources.length || displays.some((d) => d?.id == null))
      return null
    const pairs = displays.map((d) =>
      sources.filter((s) => String(s?.display_id) === String(d.id) || matchesX11CaptureId(d.id, s?.display_id)),
    )
    const at = displays.findIndex((d) => sameDisplayMetrics(d, display))
    if (at < 0 || pairs[at].length !== 1) return null
    if (matches.length) return pairs.some((p, i) => i !== at && p.includes(matches[0])) ? null : matches[0]
    if (pairs.some((p) => p.length !== 1) || new Set(pairs.map((p) => p[0])).size !== sources.length) return null
    return pairs[at][0]
  }
  if (matches.length) return matches[0]

  // Screen and capture sources can arrive in different orders. Only infer an
  // unidentified source by elimination when every other display is uniquely
  // matched. Same-size or multi-unidentified displays must fail closed.
  const unidentified = sources.filter((s) => s && (s.display_id === '' || s.display_id == null))
  if (unidentified.length !== 1) return null

  const displays = getDisplays()
  if (!Array.isArray(displays) || sources.length !== displays.length || displays.some((d) => d?.id == null))
    return null
  const remaining = new Set(displays.map((d) => String(d.id)))
  if (remaining.size !== displays.length || !remaining.delete(id)) return null
  for (const source of sources) {
    if (source === unidentified[0]) continue
    const sid = source?.display_id != null ? String(source.display_id) : ''
    if (!sid || !remaining.delete(sid)) return null
  }
  return remaining.size === 0 ? unidentified[0] : null
}

function sameBounds(a, b) {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
}

// One-shot capture keeps the pointer out of the OCR input on X11 and binds
// strictly to control.display. Never silently fall back to the primary display.
export async function snapshotWithMeta(platform, control, panel, region, signal, compact = false, options = {}) {
  const { desktopCapturer, nativeImage, screen } = platform
  const display = control.display
  const startBounds = { ...panel.getBounds() }
  if (control.capabilities?.captureSource === 'none') {
    throw Error('无法从 Wayland Portal 授权流获取一致画面，已停止控制')
  }
  const portal = control.driver?.captureFrame
  const captured = await withOverlayHidden(
    options?.overlay,
    () => {
      // Hiding the overlay can yield to a screen lock. Check on both sides
      // of the native request and discard the result if the session changed.
      control.assertDisplay()
      if (portal) return control.driver.captureFrame(signal)
      return desktopCapturer.getSources({
        types: ['screen'],
        thumbnailSize: captureThumbnailSize(display),
        fetchWindowIcons: false,
      })
    },
    signal,
  )
  signal.throwIfAborted()
  control.assertDisplay()
  let frame
  if (portal) {
    const { bitmap, width, height } = captured
    frame = nativeImage.createFromBitmap(bitmap, { width, height })
    if (frame.isEmpty()) throw Error('无法从 Wayland Portal 授权流获取画面')
  } else {
    const x11 = control.os === 'linux' && control.capabilities?.backend === 'native'
    const source = selectDisplaySource(captured, display, () => screen.getAllDisplays(), { x11 })
    if (!source) throw Error('无法唯一确定所选显示器画面，请重新选择屏幕（不会回退到主屏）')
    if (control.driver?.verifyCaptureSource && !control.driver.verifyCaptureSource(source, display, screen.getAllDisplays()))
      throw Error('无法确认捕获画面与 Wayland 授权流来源一致，已停止控制')
    if (!source.thumbnail || source.thumbnail.isEmpty())
      throw Error('无法获取所选显示器画面，请检查录屏权限或重新选择屏幕（不会回退到主屏）')
    frame = source.thumbnail
  }
  const size = frame.getSize()
  const layout = (bounds) =>
    frameLayout({ display: display.bounds, region, panel: bounds }, size.width, size.height)
  const firstLayout = layout(startBounds)
  const {
    source: [x, y, w, h],
    width,
    height,
    mask,
  } = firstLayout
  let cropped =
    !region && !x && !y && w === size.width && h === size.height && frame.toBitmap
      ? frame
      : frame.crop({ x, y, width: w, height: h })
  if (w !== width || h !== height) cropped = cropped.resize({ width, height, quality: 'good' })
  const pixels = cropped.toBitmap({ scaleFactor: 1 })
  if (pixels.length !== width * height * 4) throw Error('无效的屏幕尺寸')
  const fill = Buffer.from([239, 233, 228, 255])
  const endBounds = { ...panel.getBounds() }
  const lastLayout = layout(endBounds)
  const last = lastLayout.mask
  const masks = last.every((v, i) => v === mask[i]) ? [mask] : [mask, last]
  for (const [left, top, mw, mh] of masks) {
    const start = Math.max(0, left),
      end = Math.min(width, left + mw)
    if (start >= end) continue
    for (let row = Math.max(0, top); row < Math.min(top + mh, height); row++) {
      pixels.fill(fill, (row * width + start) * 4, (row * width + end) * 4)
    }
  }
  const scoped = nativeImage.createFromBitmap(pixels, { width, height })
  const dataUrl = 'data:image/jpeg;base64,' + scoped.toJPEG(compact ? 78 : 90).toString('base64')
  const maskRects = []
  const firstMaskRect = maskScreenRect(
    { display: display.bounds, region, panel: startBounds },
    size.width,
    size.height,
    firstLayout,
  )
  if (firstMaskRect) maskRects.push(firstMaskRect)
  if (!sameBounds(startBounds, endBounds)) {
    const lastMaskRect = maskScreenRect(
      { display: display.bounds, region, panel: endBounds },
      size.width,
      size.height,
      lastLayout,
    )
    if (lastMaskRect) maskRects.push(lastMaskRect)
  }
  const rawPanels = sameBounds(startBounds, endBounds) ? [endBounds] : [startBounds, endBounds]
  return {
    frame: dataUrl,
    area: viewport(display.bounds, region),
    rawPanels,
    maskRects,
    panelMoved: !sameBounds(startBounds, endBounds),
  }
}

export async function snapshot(platform, control, panel, region, signal, compact = false, options) {
  const { frame } = await snapshotWithMeta(platform, control, panel, region, signal, compact, options)
  return frame
}
