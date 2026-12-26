// Give the visual model a discrete alternative to estimating coordinates on
// a large screen. Work only on an already cropped, panel-masked frame. These
// regions have no semantic meaning: there is no text recognition or DOM.
function regions(pixels, width, height) {
  if (pixels.length !== width * height * 4) return []
  const rows = []
  let active = []
  for (let y = 0; y < height; y++) {
    const next = []
    let start = -1,
      end = -1,
      edges = 0
    function flush() {
      if (edges < 2) return
      const prev = active.find((b) => start <= b.right && end >= b.left && !next.includes(b))
      if (prev) {
        prev.left = Math.min(prev.left, start)
        prev.right = Math.max(prev.right, end)
        prev.bottom = y
        prev.edges += edges
        next.push(prev)
      } else {
        const box = { left: start, right: end, top: y, bottom: y, edges }
        rows.push(box)
        next.push(box)
      }
    }
    for (let x = 1, i = (y * width + 1) * 4; x < width; x++, i += 4) {
      if (Math.abs(pixels[i + 1] - pixels[i - 3]) < 45 && Math.abs(pixels[i + 2] - pixels[i - 2]) < 65)
        continue
      if (x - end > 10 || start < 0) {
        flush()
        start = x
        edges = 0
      }
      edges++
      end = x
    }
    flush()
    active = next
    if (rows.length > 4000) return []
  }
  return rows.filter((b) => {
    const w = b.right - b.left,
      h = b.bottom - b.top
    return w >= 14 && w <= 240 && h >= 7 && h <= 36 && w > h * 1.25 && b.edges >= w && b.top >= 20
  })
}

// Five-bit rows keep tags platform independent, with no extra font or renderer.
const digits = [
  [14, 17, 17, 17, 17, 17, 14],
  [4, 12, 4, 4, 4, 4, 14],
  [14, 17, 1, 2, 4, 8, 31],
  [30, 1, 1, 14, 1, 1, 30],
  [2, 6, 10, 18, 31, 2, 2],
  [31, 16, 16, 30, 1, 1, 30],
  [14, 16, 16, 30, 17, 17, 14],
  [31, 1, 2, 4, 8, 8, 8],
  [14, 17, 17, 14, 17, 17, 14],
  [14, 17, 17, 15, 1, 1, 14],
]
// Live text and video can arrive out of order. Put the observation ID in the
// JPEG itself, below the captured pixels so no controls are covered.
export function tagLiveFrame(nativeImage, frame, id, options) {
  let source = nativeImage.createFromDataURL(frame)
  const maxScale = options ? 7 : 4
  if (options) {
    const size = source.getSize()
    const ratio = Math.min(1, options.width / size.width, (options.height - 9 * maxScale) / size.height)
    if (ratio < 1) source = source.resize({ width: Math.max(1, Math.floor(size.width * ratio)), quality: 'good' })
  }
  const { width, height } = source.getSize()
  const scale = Math.min(maxScale, Math.floor(width / (id.length * 6 + 2)))
  if (!scale || height < 2) throw Error('共享区域太小，请重新选择')
  const footer = 9 * scale
  const pixels = Buffer.alloc(width * footer * 4, Buffer.from([0, 0, 0, 255]))
  const left = Math.floor((width - (id.length * 6 - 1) * scale) / 2)
  for (let i = 0; i < id.length; i++) {
    for (const [row, bits] of digits[id[i]].entries()) {
      for (let col = 0; col < 5; col++) {
        if (!(bits & (16 >> col))) continue
        for (let y = 0; y < scale; y++) {
          const offset = (((row + 1) * scale + y) * width + left + (i * 6 + col) * scale) * 4
          pixels.fill(255, offset, offset + scale * 4)
        }
      }
    }
  }
  const image = nativeImage.createFromBitmap(Buffer.concat([source.toBitmap({ scaleFactor: 1 }), pixels]), {
    width, height: height + footer,
  })
  // toPoint maps 0..1000 to the first and last pixel centers.
  return { image: 'data:image/jpeg;base64,' + image.toJPEG(options?.quality ?? 86).toString('base64'), scaleY: (height + footer - 1) / (height - 1) }
}

export function numberRegions(pixels, width, height, outline = false) {
  const boxes = regions(pixels, width, height)
  if (boxes.length < 2 || boxes.length > 80) return []
  const points = []
  for (const b of boxes) {
    const cx = Math.floor((b.left + b.right) / 2),
      cy = Math.floor((b.top + b.bottom) / 2)
    const left = cx - 13,
      top = b.top - 20
    if (
      left < 0 ||
      left + 26 > width ||
      boxes.some(
        (p) => p !== b && p.bottom >= top && p.top < top + 18 && p.left < left + 26 && p.right >= left,
      )
    )
      continue
    if (points.some((p) => Math.abs(p.cx - cx) < 27 && Math.abs(p.top - top) < 19)) continue
    // Associate each tag with its own text run, even when a neighboring
    // icon has a tag. Leave every pixel of the actual label untouched.
    if (outline) {
      const l = Math.max(0, b.left - 2), r = Math.min(width - 1, b.right + 2)
      const t = b.top - 2, bottom = b.bottom + 2
      const ink = (x, y) => {
        const offset = (y * width + x) * 4
        pixels[offset] = 176
        pixels[offset + 1] = 0
        pixels[offset + 2] = 110
      }
      for (let x = l; x <= r; x++) {
        ink(x, t)
        if (bottom < height) ink(x, bottom)
      }
      for (let y = t; y < Math.min(height, bottom); y++) {
        if (l < b.left) ink(l, y)
        if (r > b.right) ink(r, y)
      }
    }
    const id = points.length + 1
    points.push({ cx, top, x: Math.round((cx * 1000) / width), y: Math.round((cy * 1000) / height) })
    for (let y = 0; y < 18; y++)
      for (let x = 0; x < 26; x++) {
        const digit = x < 13 ? Math.floor(id / 10) : id % 10
        const row = digits[digit][(y >> 1) - 1]
        const col = ((x - 2) % 12) >> 1
        const ink = x >= 2 && col < 5 && row & (16 >> col)
        const offset = ((y + top) * width + x + left) * 4
        pixels[offset] = ink ? 255 : 176
        pixels[offset + 1] = ink ? 255 : 0
        pixels[offset + 2] = ink ? 255 : 110
      }
  }
  return points.map(({ x, y }) => ({ x, y }))
}

export function landmarks(nativeImage, frame, outline = false) {
  const source = nativeImage.createFromDataURL(frame)
  if (source.isEmpty?.()) return null
  const { width, height } = source.getSize()
  if (width < 1 || height < 1) return null
  const pixels = source.toBitmap({ scaleFactor: 1 })
  const points = numberRegions(pixels, width, height, outline)
  if (points.length < 2) return null
  const annotated = nativeImage.createFromBitmap(pixels, { width, height })
  return { points, image: 'data:image/jpeg;base64,' + annotated.toJPEG(86).toString('base64') }
}

function isPanelMaskColor(b, g, r, tolerance = 6) {
  return Math.abs(b - 239) <= tolerance && Math.abs(g - 233) <= tolerance && Math.abs(r - 228) <= tolerance
}

function toPixelRect(rect, width, height, area) {
  const r = rect?.rawRect ?? rect
  if (!r || ![r.x, r.y, r.width, r.height].every(Number.isFinite) || r.width <= 0 || r.height <= 0) return null
  if (rect?.space === 'pixel') {
    return { left: r.x, top: r.y, right: r.x + r.width, bottom: r.y + r.height }
  }
  if (area && area.width > 0 && area.height > 0 && rect?.space !== 'normalized') {
    const left = ((r.x - area.x) * width) / area.width
    const top = ((r.y - area.y) * height) / area.height
    const right = ((r.x + r.width - area.x) * width) / area.width
    const bottom = ((r.y + r.height - area.y) * height) / area.height
    return { left, top, right, bottom }
  }
  return {
    left: (r.x * width) / 1000,
    top: (r.y * height) / 1000,
    right: ((r.x + r.width) * width) / 1000,
    bottom: ((r.y + r.height) * height) / 1000,
  }
}

function rectIntersects(a, b, margin = 0) {
  return (
    a.left < b.right + margin &&
    a.right > b.left - margin &&
    a.top < b.bottom + margin &&
    a.bottom > b.top - margin
  )
}

export function classifyPatchColor(r, g, b) {
  const toHex = (n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0')
  const hex = `#${toHex(r)}${toHex(g)}${toHex(b)}`
  const rn = r / 255
  const gn = g / 255
  const bn = b / 255
  const max = Math.max(rn, gn, bn)
  const min = Math.min(rn, gn, bn)
  const delta = max - min
  const light = (max + min) / 2
  const sat = delta === 0 ? 0 : delta / (1 - Math.abs(2 * light - 1))
  let name = 'gray'
  if (sat < 0.14 || delta < 0.08) {
    if (light >= 0.88) name = 'white'
    else if (light <= 0.18) name = 'black'
    else name = 'gray'
  } else {
    let hue = 0
    if (max === rn) hue = ((gn - bn) / delta) % 6
    else if (max === gn) hue = (bn - rn) / delta + 2
    else hue = (rn - gn) / delta + 4
    hue = (hue * 60 + 360) % 360
    if (hue < 15 || hue >= 345) name = light > 0.72 ? 'pink' : 'red'
    else if (hue < 42) name = light < 0.36 ? 'brown' : 'orange'
    else if (hue < 70) name = 'yellow'
    else if (hue < 160) name = 'green'
    else if (hue < 195) name = 'teal'
    else if (hue < 255) name = 'blue'
    else if (hue < 305) name = 'purple'
    else name = 'pink'
  }
  return { r: Math.round(r), g: Math.round(g), b: Math.round(b), hex, name }
}

function estimateBorderBackground(pixels, width, height, step) {
  const bins = new Map()
  const add = (x, y) => {
    const i = (y * width + x) * 4
    const b = pixels[i],
      g = pixels[i + 1],
      r = pixels[i + 2]
    if (isPanelMaskColor(b, g, r)) return
    const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4)
    const entry = bins.get(key)
    if (entry) {
      entry.count++
      entry.r += r
      entry.g += g
      entry.b += b
    } else {
      bins.set(key, { count: 1, r, g, b })
    }
  }
  for (let x = 0; x < width; x += step) {
    add(x, 0)
    add(x, height - 1)
  }
  for (let y = 0; y < height; y += step) {
    add(0, y)
    add(width - 1, y)
  }
  let best = null
  for (const entry of bins.values()) {
    if (!best || entry.count > best.count) best = entry
  }
  if (!best) return null
  return { r: best.r / best.count, g: best.g / best.count, b: best.b / best.count }
}

function sortPatchesReadingOrder(patches) {
  if (patches.length <= 1) return patches
  const sorted = patches.slice().sort((a, b) => a.y - b.y || a.x - b.x)
  const rows = []
  for (const patch of sorted) {
    const row = rows.at(-1)
    if (row && Math.abs(patch.y - row.anchorY) <= Math.max(12, Math.round(Math.min(row.anchorH, patch.height) * 0.6))) {
      row.items.push(patch)
    } else {
      rows.push({ anchorY: patch.y, anchorH: patch.height, items: [patch] })
    }
  }
  const out = []
  for (const row of rows) {
    row.items.sort((a, b) => a.x - b.x || a.y - b.y)
    out.push(...row.items)
  }
  return out
}

// Local color-patch detector for unsemantic canvases (e.g. Paint swatches,
// icon tiles, solid buttons without AX/OCR). Works only on already cropped,
// panel-masked BGRA bitmaps and skips excluded/masked areas.
export function colorPatches(pixels, width, height, options = {}) {
  if (!pixels || pixels.length !== width * height * 4 || width < 8 || height < 8) return []
  const scaleFactor = Number.isFinite(options.scaleFactor) && options.scaleFactor > 0 ? options.scaleFactor : 1
  const area = options.area && options.area.width > 0 && options.area.height > 0 ? options.area : null
  const minW = options.minWidth ?? Math.max(8, Math.round(10 * scaleFactor))
  const minH = options.minHeight ?? Math.max(8, Math.round(10 * scaleFactor))
  const maxFraction = options.maxFraction ?? 0.18
  const minFillRatio = options.minFillRatio ?? 0.55
  const maxPatches = options.maxPatches ?? 48
  const colorTol = options.colorTolerance ?? 28
  const bgTol = options.backgroundTolerance ?? 26
  const excluded = [...(options.excludedRects ?? []), ...(options.maskRects ?? [])]
    .map((r) => toPixelRect(r, width, height, area))
    .filter(Boolean)
  const protectedPx = (options.protectedRects ?? [])
    .map((r) => toPixelRect(r, width, height, area))
    .filter(Boolean)
  const protectMargin = Math.round(16 * scaleFactor)

  const step = options.stride ?? (width * height > 260_000 ? 2 : 1)
  const gw = Math.ceil(width / step)
  const gh = Math.ceil(height / step)
  const bg = options.background ?? estimateBorderBackground(pixels, width, height, step)
  const visited = new Uint8Array(gw * gh)

  const cellPixel = (gx, gy) => {
    const px = Math.min(width - 1, gx * step)
    const py = Math.min(height - 1, gy * step)
    const i = (py * width + px) * 4
    return [pixels[i], pixels[i + 1], pixels[i + 2], px, py]
  }
  const blockedCell = (px, py) =>
    excluded.some((r) => px >= r.left && px < r.right && py >= r.top && py < r.bottom)
  const isBgOrMask = (b, g, r) => {
    if (isPanelMaskColor(b, g, r)) return true
    if (!bg) return false
    return Math.abs(r - bg.r) <= bgTol && Math.abs(g - bg.g) <= bgTol && Math.abs(b - bg.b) <= bgTol
  }

  const raw = []
  const queue = new Int32Array(gw * gh)
  for (let gy = 0; gy < gh; gy++) {
    for (let gx = 0; gx < gw; gx++) {
      const idx = gy * gw + gx
      if (visited[idx]) continue
      visited[idx] = 1
      const [sb, sg, sr, spx, spy] = cellPixel(gx, gy)
      if (blockedCell(spx, spy) || isBgOrMask(sb, sg, sr)) continue

      let head = 0,
        tail = 0
      queue[tail++] = idx
      let minGx = gx,
        maxGx = gx,
        minGy = gy,
        maxGy = gy
      let sumR = 0,
        sumG = 0,
        sumB = 0,
        count = 0

      while (head < tail) {
        const cur = queue[head++]
        const cx = cur % gw
        const cy = (cur - cx) / gw
        const [cb, cg, cr] = cellPixel(cx, cy)
        sumR += cr
        sumG += cg
        sumB += cb
        count++
        if (cx < minGx) minGx = cx
        if (cx > maxGx) maxGx = cx
        if (cy < minGy) minGy = cy
        if (cy > maxGy) maxGy = cy

        const neighbors = [
          [cx - 1, cy],
          [cx + 1, cy],
          [cx, cy - 1],
          [cx, cy + 1],
        ]
        for (const [nx, ny] of neighbors) {
          if (nx < 0 || nx >= gw || ny < 0 || ny >= gh) continue
          const nIdx = ny * gw + nx
          if (visited[nIdx]) continue
          const [nb, ng, nr, npx, npy] = cellPixel(nx, ny)
          if (blockedCell(npx, npy) || isBgOrMask(nb, ng, nr)) {
            visited[nIdx] = 1
            continue
          }
          if (Math.abs(nr - sr) <= colorTol && Math.abs(ng - sg) <= colorTol && Math.abs(nb - sb) <= colorTol) {
            visited[nIdx] = 1
            queue[tail++] = nIdx
          }
        }
      }

      const left = minGx * step
      const top = minGy * step
      const right = Math.min(width, (maxGx + 1) * step)
      const bottom = Math.min(height, (maxGy + 1) * step)
      const boxW = right - left
      const boxH = bottom - top
      if (boxW < minW || boxH < minH) continue
      if (boxW * boxH > width * height * maxFraction) continue
      const aspect = Math.max(boxW / boxH, boxH / boxW)
      if (aspect > 12) continue
      const boxCells = (maxGx - minGx + 1) * (maxGy - minGy + 1)
      const fillRatio = count / boxCells
      if (fillRatio < minFillRatio) continue

      const pixelBox = { left, top, right, bottom }
      if (excluded.some((r) => rectIntersects(pixelBox, r))) continue
      const protectedHit = protectedPx.some((r) => rectIntersects(pixelBox, r))
      const nearProtected = !protectedHit && protectedPx.some((r) => rectIntersects(pixelBox, r, protectMargin))
      if (protectedHit && options.dropProtected !== false) continue

      const color = classifyPatchColor(sumR / count, sumG / count, sumB / count)
      const x = Math.round(((left + right) * 500) / width)
      const y = Math.round(((top + bottom) * 500) / height)
      const normW = Math.max(1, Math.round((boxW * 1000) / width))
      const normH = Math.max(1, Math.round((boxH * 1000) / height))
      const rawRect = area
        ? {
            x: Math.round(area.x + (left / width) * area.width),
            y: Math.round(area.y + (top / height) * area.height),
            width: Math.max(1, Math.round((boxW / width) * area.width)),
            height: Math.max(1, Math.round((boxH / height) * area.height)),
          }
        : null

      raw.push({
        x,
        y,
        width: normW,
        height: normH,
        pixelRect: { x: left, y: top, width: boxW, height: boxH },
        ...(rawRect ? { rawRect } : {}),
        color,
        fillRatio: Math.round(fillRatio * 1000) / 1000,
        areaPx: count * step * step,
        scaleFactor,
        protectedHit,
        nearProtected,
      })
    }
  }

  return sortPatchesReadingOrder(raw)
    .slice(0, maxPatches)
    .map((patch, index) => ({
      id: `patch-${index + 1}`,
      number: index + 1,
      ...patch,
    }))
}

export function canvasLandmarks(nativeImage, frame, options = {}) {
  let source
  try {
    source = nativeImage.createFromDataURL(frame)
  } catch {
    return null
  }
  if (!source || source.isEmpty?.()) return null
  const { width, height } = source.getSize()
  if (width < 8 || height < 8) return null
  const pixels = source.toBitmap({ scaleFactor: 1 })
  if (!pixels || pixels.length !== width * height * 4) return null
  const patches = colorPatches(pixels, width, height, options)
  if (!patches.length) return null
  const scaleFactor = Number.isFinite(options.scaleFactor) && options.scaleFactor > 0 ? options.scaleFactor : 1
  const points = patches.map(({ id, number, x, y, width: w, height: h, color }) => ({
    id,
    number,
    x,
    y,
    width: w,
    height: h,
    color: color.name,
    hex: color.hex,
  }))
  if (!options.annotate) {
    return { patches, points, width, height, scaleFactor }
  }
  const annotatedPixels = Buffer.from(pixels)
  for (const patch of patches) {
    const left = Math.max(0, Math.min(width - 26, Math.floor(patch.pixelRect.x + patch.pixelRect.width / 2) - 13))
    const top = Math.max(0, patch.pixelRect.y - 20)
    if (top + 18 > patch.pixelRect.y && patch.pixelRect.y >= 20) continue
    const id = patch.number
    if (id > 99) continue
    for (let y = 0; y < 18; y++) {
      for (let x = 0; x < 26; x++) {
        const digit = x < 13 ? Math.floor(id / 10) : id % 10
        const row = digits[digit][(y >> 1) - 1]
        const col = ((x - 2) % 12) >> 1
        const ink = x >= 2 && col < 5 && row & (16 >> col)
        const offset = ((y + top) * width + x + left) * 4
        annotatedPixels[offset] = ink ? 255 : 176
        annotatedPixels[offset + 1] = ink ? 255 : 0
        annotatedPixels[offset + 2] = ink ? 255 : 110
      }
    }
  }
  const annotated = nativeImage.createFromBitmap(annotatedPixels, { width, height })
  return {
    patches,
    points,
    width,
    height,
    scaleFactor,
    image: 'data:image/jpeg;base64,' + annotated.toJPEG(86).toString('base64'),
  }
}
