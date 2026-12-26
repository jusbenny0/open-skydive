import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import test from 'node:test'
import { deflateSync } from 'node:zlib'
import { inspectTarget, isTargetStable, visualEvidence } from '../desktop/capture.mjs'
import { FrameDeltaSession } from '../desktop/frame-delta.mjs'
import { IncrementalPlan } from '../desktop/incremental.mjs'
import { createOcrReader, recognize } from '../desktop/ocr.mjs'
import {
  PRIVACY_MASK_BGRA,
  PrivacyPauseError,
  bindVisualStreamPrivacy,
  capturePrivacySnapshot,
  computePrivacyMasks,
  createBridgeObserveGuard,
  createLivePrivacyBridge,
  createPrivacyAxCollector,
  createPrivacyFrameDeltaSession,
  createPrivacyGate,
  createPrivacyOcrReader,
  defaultMatchAppPolicy,
  filterAxObservation,
  filterOcrBoxes,
  focusTokenWithPolicyRevision,
  formatPrivacyLog,
  guardOutboundPayload,
  wrapSelectionPanels,
} from '../desktop/privacy-frame.mjs'
import {
  describePrivacyScope,
  enumerateVisibleWindows,
  getPrivacyPlatformCapabilities,
  resolveWindowSourceIdentity,
} from '../desktop/privacy-windows.mjs'
import { VisualStream } from '../desktop/visual-stream.mjs'
import { windowShare } from '../desktop/window-share.mjs'

// Minimal pure-JS PNG encoder from BGRA pixels so real Tesseract OCR can read
// synthetic test frames without any external imaging library.
const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii')
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0)
  return Buffer.concat([len, typeBuf, data, crc])
}

function encodeBgraToPng(bgra, width, height) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
  const raw = Buffer.alloc((width * 4 + 1) * height)
  for (let y = 0; y < height; y++) {
    const rowOff = y * (width * 4 + 1)
    raw[rowOff] = 0
    for (let x = 0; x < width; x++) {
      const src = (y * width + x) * 4
      const dst = rowOff + 1 + x * 4
      raw[dst] = bgra[src + 2] // R
      raw[dst + 1] = bgra[src + 1] // G
      raw[dst + 2] = bgra[src] // B
      raw[dst + 3] = bgra[src + 3] // A
    }
  }
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0))])
}

// 5x7 crisp pixel font for real OCR acceptance testing.
const FONT_5X7 = {
  A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  B: ['11110', '10001', '10001', '11110', '10001', '10001', '11110'],
  C: ['01111', '10000', '10000', '10000', '10000', '10000', '01111'],
  E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
  I: ['11111', '00100', '00100', '00100', '00100', '00100', '11111'],
  K: ['10001', '10010', '10100', '11000', '10100', '10010', '10001'],
  L: ['10000', '10000', '10000', '10000', '10000', '10000', '11111'],
  O: ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  P: ['11110', '10001', '10001', '11110', '10000', '10000', '10000'],
  R: ['11110', '10001', '10001', '11110', '10100', '10010', '10001'],
  S: ['01111', '10000', '10000', '01110', '00001', '00001', '11110'],
  T: ['11111', '00100', '00100', '00100', '00100', '00100', '00100'],
  U: ['10001', '10001', '10001', '10001', '10001', '10001', '01110'],
  '9': ['01110', '10001', '10001', '01111', '00001', '00001', '01110'],
  ' ': ['00000', '00000', '00000', '00000', '00000', '00000', '00000'],
}

function fillRectBgra(buf, w, h, rect, bgra) {
  const x0 = Math.max(0, Math.floor(rect.x))
  const y0 = Math.max(0, Math.floor(rect.y))
  const x1 = Math.min(w, Math.ceil(rect.x + rect.width))
  const y1 = Math.min(h, Math.ceil(rect.y + rect.height))
  const pixel = Buffer.from(bgra)
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      pixel.copy(buf, (y * w + x) * 4)
    }
  }
}

function drawTextBgra(buf, w, h, text, x0, y0, scale = 4, bgra = [0, 0, 0, 255]) {
  let cursorX = x0
  for (const ch of text) {
    const glyph = FONT_5X7[ch] || FONT_5X7[' ']
    for (let gy = 0; gy < glyph.length; gy++) {
      for (let gx = 0; gx < glyph[gy].length; gx++) {
        if (glyph[gy][gx] === '1') {
          fillRectBgra(buf, w, h, { x: cursorX + gx * scale, y: y0 + gy * scale, width: scale, height: scale }, bgra)
        }
      }
    }
    cursorX += 7 * scale
  }
}

function countColorBgra(buf, targetBgra) {
  let count = 0
  for (let i = 0; i < buf.length; i += 4) {
    if (
      buf[i] === targetBgra[0] &&
      buf[i + 1] === targetBgra[1] &&
      buf[i + 2] === targetBgra[2] &&
      buf[i + 3] === targetBgra[3]
    ) {
      count++
    }
  }
  return count
}

function cropBgra(src, sw, sh, { x, y, width, height }) {
  const out = Buffer.alloc(width * height * 4)
  for (let row = 0; row < height; row++) {
    const srcStart = ((y + row) * sw + x) * 4
    src.copy(out, row * width * 4, srcStart, srcStart + width * 4)
  }
  return out
}

function resizeBgraNearest(src, sw, sh, dw, dh) {
  const out = Buffer.alloc(dw * dh * 4)
  for (let y = 0; y < dh; y++) {
    const sy = Math.min(sh - 1, Math.floor((y * sh) / dh))
    for (let x = 0; x < dw; x++) {
      const sx = Math.min(sw - 1, Math.floor((x * sw) / dw))
      const si = (sy * sw + sx) * 4
      const di = (y * dw + x) * 4
      out[di] = src[si]
      out[di + 1] = src[si + 1]
      out[di + 2] = src[si + 2]
      out[di + 3] = src[si + 3]
    }
  }
  return out
}

// Synthetic nativeImage backed by real BGRA buffers + real PNG encoding (stored
// in a map by base64 payload so tests can inspect exact encoded output pixels
// and feed real PNG bytes to Tesseract).
function createMockPlatform(rawPixels, width, height, display, displays = [display]) {
  const encodedByDataUrl = new Map()
  const makeImg = (buf, w, h) => ({
    isEmpty: () => w <= 0 || h <= 0,
    getSize: () => ({ width: w, height: h }),
    crop: (r) => makeImg(cropBgra(buf, w, h, r), r.width, r.height),
    resize: (o) => makeImg(resizeBgraNearest(buf, w, h, o.width, o.height), o.width, o.height),
    toBitmap: () => Buffer.from(buf),
    toJPEG: () => {
      const png = encodeBgraToPng(buf, w, h)
      const url = 'data:image/jpeg;base64,' + png.toString('base64')
      encodedByDataUrl.set(url, { pixels: Buffer.from(buf), width: w, height: h, png })
      return png
    },
  })
  const platform = {
    desktopCapturer: {
      getSources: async () => [{ display_id: String(display.id), thumbnail: makeImg(rawPixels, width, height) }],
    },
    nativeImage: {
      createFromBitmap: (pixels, sz) => makeImg(Buffer.from(pixels), sz.width, sz.height),
      createFromDataURL: (url) => {
        const rec = encodedByDataUrl.get(url)
        if (!rec) return { isEmpty: () => true, getSize: () => ({ width: 0, height: 0 }) }
        return makeImg(rec.pixels, rec.width, rec.height)
      },
    },
    screen: {
      getAllDisplays: () => displays,
      dipToScreenPoint: (pt) => {
        const d = displays.find(
          (item) =>
            pt.x >= item.bounds.x &&
            pt.x < item.bounds.x + item.bounds.width &&
            pt.y >= item.bounds.y &&
            pt.y < item.bounds.y + item.bounds.height,
        )
        if (d?.physicalOrigin) {
          return {
            x: d.physicalOrigin.x + (pt.x - d.bounds.x) * (d.scaleFactor ?? 1),
            y: d.physicalOrigin.y + (pt.y - d.bounds.y) * (d.scaleFactor ?? 1),
          }
        }
        return { x: pt.x, y: pt.y }
      },
    },
  }
  return { platform, encodedByDataUrl }
}

function hasTesseract() {
  try {
    execFileSync('tesseract', ['--version'], { stdio: 'ignore', timeout: 3000 })
    return true
  } catch {
    return false
  }
}

const SECRET_COLOR_BGRA = [220, 0, 255, 255] // unique magenta block RGB(255, 0, 220)
const ALLOWED_COLOR_BGRA = [80, 200, 0, 255] // unique green block RGB(0, 200, 80)

test('end-to-end: unique color block & secret text are absent from outbound frame, real OCR, AX, delta cache, and logs', async () => {
  const width = 640
  const height = 360
  const raw = Buffer.alloc(width * height * 4)
  fillRectBgra(raw, width, height, { x: 0, y: 0, width, height }, [255, 255, 255, 255])

  // Left side: allowed window with green marker + "PUBLIC"
  fillRectBgra(raw, width, height, { x: 24, y: 24, width: 60, height: 40 }, ALLOWED_COLOR_BGRA)
  drawTextBgra(raw, width, height, 'PUBLIC', 30, 140, 6, [0, 0, 0, 255])

  // Right side: excluded window with unique magenta block + "SECRET"
  const secretRect = { x: 340, y: 40, width: 270, height: 260 }
  fillRectBgra(raw, width, height, { x: 360, y: 60, width: 80, height: 60 }, SECRET_COLOR_BGRA)
  drawTextBgra(raw, width, height, 'SECRET', 360, 160, 6, [0, 0, 0, 255])

  assert.ok(countColorBgra(raw, SECRET_COLOR_BGRA) > 4000, 'fixture must contain unique secret color block')

  const tesseractReady = hasTesseract()
  if (tesseractReady) {
    // Prove real Tesseract actually reads SECRET from the unmasked frame.
    const unmaskedPng = encodeBgraToPng(raw, width, height)
    const rawBoxes = await recognize(unmaskedPng, new AbortController().signal, 'eng')
    const rawText = rawBoxes.map((b) => b.text).join(' ').toUpperCase()
    assert.match(rawText, /PUBLIC/)
    assert.match(rawText, /SECRET/)
  }

  const display = { id: 1, bounds: { x: 0, y: 0, width, height }, size: { width, height }, scaleFactor: 1 }
  const { platform, encodedByDataUrl } = createMockPlatform(raw, width, height, display)
  const panel = { getBounds: () => ({ x: 0, y: 0, width: 10, height: 10 }) }
  const control = { os: 'darwin', display, assertDisplay() {} }

  const logs = []
  const gate = createPrivacyGate({
    policy: {
      revision: 1,
      rules: [{ platform: 'darwin', bundleId: 'com.secret.vault', policy: 'exclude' }],
    },
    platform: 'darwin',
    onLog: (entry) => logs.push(entry),
  })

  const osWindows = [
    {
      id: 'cg:200',
      windowId: 200,
      pid: 2000,
      platform: 'darwin',
      appId: 'com.secret.vault',
      bundleId: 'com.secret.vault',
      name: '1Password - SECRET Vault',
      bounds: secretRect,
      coordSpace: 'dip',
      zIndex: 0,
      layer: 0,
      alpha: 1,
      opaque: true,
      ownerWindowId: null,
      isPopup: false,
      systemChrome: false,
      identityVerified: true,
    },
    {
      id: 'cg:100',
      windowId: 100,
      pid: 1000,
      platform: 'darwin',
      appId: 'com.public.notes',
      bundleId: 'com.public.notes',
      name: 'Public Notes',
      bounds: { x: 0, y: 0, width: 320, height: 360 },
      coordSpace: 'dip',
      zIndex: 1,
      layer: 0,
      alpha: 1,
      opaque: true,
      ownerWindowId: null,
      isPopup: false,
      systemChrome: false,
      identityVerified: true,
    },
  ]

  const snap = await capturePrivacySnapshot(platform, control, panel, null, new AbortController().signal, false, {
    gate,
    listWindows: () => ({ ok: true, supported: true, platform: 'darwin', windows: osWindows }),
  })

  // 1. Outbound pixels: ZERO secret magenta pixels, excluded rect filled with #e4e9ef, allowed green preserved.
  const encoded = encodedByDataUrl.get(snap.frame)
  assert.ok(encoded, 'masked frame must be encoded')
  assert.equal(countColorBgra(encoded.pixels, SECRET_COLOR_BGRA), 0, 'secret color block must be completely removed')
  assert.ok(countColorBgra(encoded.pixels, ALLOWED_COLOR_BGRA) > 2000, 'allowed region pixels must stay intact')
  assert.equal(snap.privacy.excludedCount, 1)
  assert.equal(snap.privacy.verified, true)

  // Check center of excluded rect is painted with PRIVACY_MASK_BGRA.
  const cx = (180 * width + 450) * 4
  assert.deepEqual([...encoded.pixels.subarray(cx, cx + 4)], [...PRIVACY_MASK_BGRA])

  // 2. Real OCR (and privacy OCR wrapper): PUBLIC remains, SECRET is completely absent.
  const privacyOcr = createPrivacyOcrReader({
    reader: createOcrReader(
      tesseractReady
        ? (img, sig, lang) => recognize(encodedByDataUrl.get(img).png, sig, lang)
        : async () => [
            { text: 'PUBLIC', x: 160, y: 450, width: 200, height: 80 },
            // Simulate a rogue box inside the excluded rect to also prove filterOcrBoxes strips it.
            { text: 'SECRET', x: 700, y: 500, width: 150, height: 80 },
          ],
    ),
    gate,
  })
  const boxes = await privacyOcr.scan(snap.frame, new AbortController().signal, 'eng')
  const ocrText = boxes.map((b) => b.text).join(' ').toUpperCase()
  assert.match(ocrText, /PUBLIC/)
  assert.doesNotMatch(ocrText, /SECRET/)

  // 3. AX control tree: excluded app blocked; allowed app filters out controls under excluded masks.
  let rawAxCalls = 0
  const rawCollector = {
    async snapshot() {
      rawAxCalls++
      return {
        ok: true,
        observation: {
          candidates: [
            { id: 'c1', role: 'button', name: 'PUBLIC Button', x: 150, y: 400, width: 100, height: 40 },
            { id: 'c2', role: 'textbox', name: 'SECRET Password', x: 750, y: 500, width: 120, height: 40 },
          ],
          bindings: {
            c1: { id: 'c1', rawRect: { x: 40, y: 120, width: 100, height: 40 } },
            c2: { id: 'c2', rawRect: { x: 380, y: 150, width: 120, height: 40 } },
          },
        },
      }
    },
    async hitTest() {
      return { ok: true, matched: true }
    },
  }
  const axGuard = createPrivacyAxCollector({
    collector: rawCollector,
    gate,
    resolveFocusIdentity: (req) =>
      req.pid === 2000
        ? { platform: 'darwin', appId: 'com.secret.vault', bundleId: 'com.secret.vault', pid: 2000, windowId: 200 }
        : { platform: 'darwin', appId: 'com.public.notes', bundleId: 'com.public.notes', pid: 1000, windowId: 100 },
  })
  const blockedAx = await axGuard.snapshot({ pid: 2000, area: snap.area, maskRects: snap.maskRects })
  assert.equal(blockedAx.ok, false)
  assert.equal(blockedAx.reason, 'window_excluded')
  assert.equal(blockedAx.observation, null)
  assert.equal(rawAxCalls, 0, 'excluded focused app must never even enter raw AX collector')

  const allowedAx = await axGuard.snapshot({ pid: 1000, area: snap.area, maskRects: snap.maskRects })
  assert.equal(allowedAx.ok, true)
  assert.deepEqual(
    allowedAx.observation.candidates.map((c) => c.name),
    ['PUBLIC Button'],
  )
  assert.equal(Object.hasOwn(allowedAx.observation.bindings, 'c2'), false)

  // 4. Outbound payload guard (dual-brain / planner / decider):
  const checked = guardOutboundPayload({
    gate,
    frame: snap.frame,
    ocrBoxes: [
      { text: 'PUBLIC', x: 160, y: 450, width: 200, height: 80 },
      { text: 'SECRET', x: 720, y: 500, width: 150, height: 80 },
    ],
    axObservation: {
      candidates: [{ id: 'c2', name: 'SECRET', x: 750, y: 500, width: 100, height: 40 }],
      bindings: { c2: { id: 'c2', rawRect: { x: 380, y: 150, width: 100, height: 40 } } },
    },
  })
  assert.equal(checked.revision, 1)
  assert.deepEqual(checked.ocrBoxes.map((b) => b.text), ['PUBLIC'])
  assert.deepEqual(checked.axObservation.candidates, [])

  // 5. Logs must never contain secret window title, secret text, or frame data.
  const serializedLogs = JSON.stringify(logs)
  assert.doesNotMatch(serializedLogs, /SECRET|1Password|data:image/i)
  const sanitized = formatPrivacyLog({
    event: 'capture_masked',
    revision: 1,
    excludedCount: 1,
    title: 'SECRET Vault',
    text: 'SECRET',
    frame: snap.frame,
  })
  assert.doesNotMatch(JSON.stringify(sanitized), /SECRET|data:image/)
})

test('rule revision change invalidates old frames across VisualStream, FrameDeltaSession, OCR, dual-brain, and outbound gate', async () => {
  const width = 128
  const height = 128
  const raw = Buffer.alloc(width * height * 4, 255)
  fillRectBgra(raw, width, height, { x: 64, y: 16, width: 48, height: 48 }, SECRET_COLOR_BGRA)
  const display = { id: 1, bounds: { x: 0, y: 0, width, height }, size: { width, height }, scaleFactor: 1 }
  const { platform, encodedByDataUrl } = createMockPlatform(raw, width, height, display)
  const panel = { getBounds: () => ({ x: 0, y: 0, width: 4, height: 4 }) }
  const control = { os: 'darwin', display, assertDisplay() {} }

  const unfiltered = await capturePrivacySnapshot(platform, control, panel, null, new AbortController().signal)
  assert.equal(unfiltered.privacy.excludedCount, 0)
  const secretWin = {
    id: 'cg:9',
    windowId: 9,
    pid: 900,
    platform: 'darwin',
    appId: 'com.bank.app',
    bundleId: 'com.bank.app',
    name: 'Bank',
    bounds: { x: 60, y: 12, width: 56, height: 56 },
    coordSpace: 'dip',
    zIndex: 0,
    layer: 0,
    alpha: 1,
    opaque: true,
    identityVerified: true,
  }

  // Revision 1: no exclusion rules yet (frame contains magenta pixels).
  const gate = createPrivacyGate({ policy: { revision: 1, rules: [] }, platform: 'darwin' })
  const listWindows = () => ({ ok: true, supported: true, platform: 'darwin', windows: [secretWin] })

  let focus = 900
  const stream = new VisualStream({
    capture: async (sig) =>
      (await capturePrivacySnapshot(platform, control, panel, null, sig, false, { gate, listWindows })).frame,
    digest: (f) => f.slice(-24),
    focus: () => focusTokenWithPolicyRevision(focus, gate.getRevision()),
    wants: () => true,
  })
  const unbindStream = bindVisualStreamPrivacy({ stream, gate })

  const delta = createPrivacyFrameDeltaSession({ session: new FrameDeltaSession(), gate })
  let ocrCalls = 0
  const ocr = createPrivacyOcrReader({
    reader: createOcrReader(async () => {
      ocrCalls++
      return [{ text: 'BALANCE', x: 700, y: 300, width: 100, height: 40 }]
    }),
    gate,
  })

  stream.start('turn')
  const frameRev1 = await stream.read(new AbortController().signal)
  const enc1 = encodedByDataUrl.get(frameRev1)
  assert.ok(countColorBgra(enc1.pixels, SECRET_COLOR_BGRA) > 0)

  const baseDecision = delta.observe({ width, height, pixels: enc1.pixels }, { scope: 'bridge' }, frameRev1)
  assert.equal(baseDecision.kind, 'full')
  await ocr.scan(frameRev1, new AbortController().signal, 'eng')
  assert.equal(ocrCalls, 1)

  // Rule changes -> revision 2 now excludes com.bank.app!
  gate.setPolicy({
    revision: 2,
    rules: [{ platform: 'darwin', bundleId: 'com.bank.app', policy: 'exclude' }],
  })

  // Old VisualStream slot was immediately evicted.
  assert.equal(stream.peek(), null)

  // Old frame CANNOT pass outbound gate, OCR, FrameDeltaSession, or dual-brain selectionPanels.
  assert.throws(() => gate.verifyOutboundFrame(frameRev1), PrivacyPauseError)
  await assert.rejects(() => ocr.scan(frameRev1, new AbortController().signal, 'eng'), PrivacyPauseError)
  assert.throws(
    () => delta.observe({ width, height, pixels: enc1.pixels }, { scope: 'bridge', baseFrameIds: [baseDecision.frameId] }, frameRev1),
    PrivacyPauseError,
  )
  const guardedPanels = wrapSelectionPanels(platform.nativeImage, gate, () => 'stitched')
  assert.throws(() => guardedPanels(frameRev1, frameRev1, { x: 500, y: 500 }), PrivacyPauseError)

  // Fresh capture at revision 2 masks the secret color block and CANNOT diff against revision 1 baseFrameId.
  const frameRev2 = await stream.read(new AbortController().signal)
  const enc2 = encodedByDataUrl.get(frameRev2)
  assert.equal(countColorBgra(enc2.pixels, SECRET_COLOR_BGRA), 0)
  const deltaRev2 = delta.observe(
    { width, height, pixels: enc2.pixels },
    { scope: 'bridge', baseFrameIds: [baseDecision.frameId] },
    frameRev2,
  )
  assert.equal(deltaRev2.kind, 'full', 'old baseFrameId from revision 1 must never be reused')
  assert.equal(deltaRev2.baseFrameId, undefined)

  // Second identical masked frame at revision 2 CAN reuse revision 2's masked base.
  const deltaRev2Repeat = delta.observe(
    { width, height, pixels: enc2.pixels },
    { scope: 'bridge', baseFrameIds: [deltaRev2.frameId] },
    frameRev2,
  )
  assert.equal(deltaRev2Repeat.kind, 'unchanged')
  assert.equal(deltaRev2Repeat.baseFrameId, deltaRev2.frameId)

  unbindStream()
  delta.dispose()
  ocr.dispose()
  stream.stop()
})

test('multi-display fractional scaling (150% negative origin), window movement, popup inheritance, and occlusion race', async () => {
  // Secondary Windows display at negative DIP origin (-1280, 0), 150% scale (physical -1920, 0, 1920x1080).
  const display = {
    id: 22,
    bounds: { x: -1280, y: 0, width: 1280, height: 720 },
    size: { width: 1280, height: 720 },
    scaleFactor: 1.5,
    physicalOrigin: { x: -1920, y: 0 },
  }
  const physW = 1920
  const physH = 1080
  const raw = Buffer.alloc(physW * physH * 4, 240)

  // Excluded window moves during capture:
  // before: DIP (-1180, 100, 200x160) -> physical (-1770, 150, 300x240)
  // after:  DIP (-1020, 100, 200x160) -> physical (-1530, 150, 300x240)
  // Suppose the compositor caught the window mid-drag at DIP (-1100, 100) -> physical (-1650, 150, 300x240)!
  fillRectBgra(raw, physW, physH, { x: 270, y: 150, width: 300, height: 240 }, SECRET_COLOR_BGRA)

  // Owned popup of the excluded window (different PID, linked by ownerWindowId) at DIP (-500, 300, 160x100)
  // -> local physical x = (-500 - -1280) * 1.5 = 1170, y = 450, w = 240, h = 150
  fillRectBgra(raw, physW, physH, { x: 1170, y: 450, width: 240, height: 150 }, SECRET_COLOR_BGRA)

  // Allowed window area at DIP (-200, 50, 140x140) -> local physical x = 1620, y = 75, w = 210, h = 210
  fillRectBgra(raw, physW, physH, { x: 1620, y: 75, width: 210, height: 210 }, ALLOWED_COLOR_BGRA)

  const { platform, encodedByDataUrl } = createMockPlatform(raw, physW, physH, display, [display])
  const panel = { getBounds: () => ({ x: -1280, y: 0, width: 8, height: 8 }) }
  const control = { os: 'win32', display, assertDisplay() {} }
  const gate = createPrivacyGate({
    policy: {
      revision: 3,
      rules: [{ platform: 'win32', exePath: 'C:\\Program Files\\Vault\\vault.exe', policy: 'exclude' }],
    },
    platform: 'win32',
  })

  const snapshots = [
    [
      {
        id: 'hwnd:9001',
        windowId: '9001',
        pid: 4001,
        platform: 'win32',
        appId: 'c:\\windows\\system32\\picker.exe',
        exePath: 'C:\\Windows\\System32\\picker.exe',
        bounds: { x: -750, y: 450, width: 240, height: 150 },
        coordSpace: 'physical',
        zIndex: 0,
        alpha: 1,
        opaque: false,
        ownerWindowId: '8001',
        isPopup: true,
        identityVerified: true,
      },
      {
        id: 'hwnd:8001',
        windowId: '8001',
        pid: 4000,
        platform: 'win32',
        appId: 'c:\\program files\\vault\\vault.exe',
        exePath: 'C:\\Program Files\\Vault\\vault.exe',
        bounds: { x: -1770, y: 150, width: 300, height: 240 },
        coordSpace: 'physical',
        zIndex: 1,
        alpha: 1,
        opaque: true,
        ownerWindowId: null,
        isPopup: false,
        identityVerified: true,
      },
    ],
    [
      {
        id: 'hwnd:9001',
        windowId: '9001',
        pid: 4001,
        platform: 'win32',
        appId: 'c:\\windows\\system32\\picker.exe',
        exePath: 'C:\\Windows\\System32\\picker.exe',
        bounds: { x: -750, y: 450, width: 240, height: 150 },
        coordSpace: 'physical',
        zIndex: 0,
        alpha: 1,
        opaque: false,
        ownerWindowId: '8001',
        isPopup: true,
        identityVerified: true,
      },
      {
        id: 'hwnd:8001',
        windowId: '8001',
        pid: 4000,
        platform: 'win32',
        appId: 'c:\\program files\\vault\\vault.exe',
        exePath: 'C:\\Program Files\\Vault\\vault.exe',
        bounds: { x: -1530, y: 150, width: 300, height: 240 },
        coordSpace: 'physical',
        zIndex: 1,
        alpha: 1,
        opaque: true,
        ownerWindowId: null,
        isPopup: false,
        identityVerified: true,
      },
    ],
  ]

  let call = 0
  const snap = await capturePrivacySnapshot(platform, control, panel, null, new AbortController().signal, false, {
    gate,
    platform: 'win32',
    listWindows: () => ({ ok: true, supported: true, platform: 'win32', windows: snapshots[call++] }),
  })
  const encoded = encodedByDataUrl.get(snap.frame)
  assert.equal(
    countColorBgra(encoded.pixels, SECRET_COLOR_BGRA),
    0,
    'mid-drag excluded window AND its owned popup must both be masked at 150% negative-origin scaling',
  )
  assert.ok(countColorBgra(encoded.pixels, ALLOWED_COLOR_BGRA) > 1000)

  // Missing physicalOrigin on negative secondary display must fail closed!
  const badPlan = computePrivacyMasks({
    beforeWindows: snapshots[0],
    afterWindows: snapshots[0],
    display: { id: 22, bounds: { x: -1280, y: 0, width: 1280, height: 720 }, scaleFactor: 1.5 },
    rules: gate.getPolicy().rules,
    platform: 'win32',
  })
  assert.equal(badPlan.ok, false)
  assert.equal(badPlan.pause, true)
  assert.equal(badPlan.reason, 'display_origin_unverified')
})

test('occlusion race: moving or translucent occluder cannot expose excluded window underneath', () => {
  const display = { id: 1, bounds: { x: 0, y: 0, width: 800, height: 600 }, scaleFactor: 1 }
  const rules = [{ platform: 'darwin', bundleId: 'com.secret.app', policy: 'exclude' }]
  const excluded = {
    id: 'cg:2',
    windowId: 2,
    pid: 20,
    platform: 'darwin',
    appId: 'com.secret.app',
    bounds: { x: 100, y: 100, width: 200, height: 200 },
    coordSpace: 'dip',
    opaque: true,
    alpha: 1,
    identityVerified: true,
  }
  const cover = {
    id: 'cg:1',
    windowId: 1,
    pid: 10,
    platform: 'darwin',
    appId: 'com.allowed.editor',
    bounds: { x: 80, y: 80, width: 240, height: 240 },
    coordSpace: 'dip',
    opaque: true,
    alpha: 1,
    identityVerified: true,
  }

  // Stationary opaque allowed cover fully encloses excluded window -> excluded rect is safely occluded.
  const stationary = computePrivacyMasks({
    beforeWindows: [cover, excluded],
    afterWindows: [cover, excluded],
    display,
    rules,
    platform: 'darwin',
  })
  assert.equal(stationary.ok, true)
  assert.equal(stationary.dipMaskRects.length, 0)

  // Occlusion race: cover moves away during capture -> MUST mask excluded window!
  const movedCover = { ...cover, bounds: { x: 400, y: 80, width: 240, height: 240 } }
  const race = computePrivacyMasks({
    beforeWindows: [cover, excluded],
    afterWindows: [movedCover, excluded],
    display,
    rules,
    platform: 'darwin',
  })
  assert.equal(race.ok, true)
  assert.ok(race.dipMaskRects.length > 0, 'moving cover must not be trusted as occluder')

  // Translucent cover -> MUST mask excluded window!
  const translucentCover = { ...cover, alpha: 0.85, opaque: false }
  const translucent = computePrivacyMasks({
    beforeWindows: [translucentCover, excluded],
    afterWindows: [translucentCover, excluded],
    display,
    rules,
    platform: 'darwin',
  })
  assert.equal(translucent.ok, true)
  assert.ok(translucent.dipMaskRects.length > 0)
})

test('unverified window identity pauses sharing across capture, Live, and bridge MCP', async () => {
  const width = 320
  const height = 240
  const raw = Buffer.alloc(width * height * 4, 255)
  const display = { id: 1, bounds: { x: 0, y: 0, width, height }, size: { width, height }, scaleFactor: 1 }
  const { platform } = createMockPlatform(raw, width, height, display)
  const panel = { getBounds: () => ({ x: 0, y: 0, width: 4, height: 4 }) }
  const control = { os: 'win32', display, assertDisplay() {} }
  const gate = createPrivacyGate({
    policy: {
      revision: 1,
      rules: [{ platform: 'win32', exePath: 'C:\\Vault\\vault.exe', policy: 'exclude' }],
    },
    platform: 'win32',
  })

  // Elevated UIPI window whose exePath could not be queried (identityVerified: false).
  const unknownWin = {
    id: 'hwnd:77',
    windowId: '77',
    pid: 777,
    platform: 'win32',
    appId: '',
    bounds: { x: 20, y: 20, width: 120, height: 120 },
    coordSpace: 'physical',
    alpha: 1,
    opaque: true,
    identityVerified: false,
  }
  const listWindows = () => ({ ok: true, supported: true, platform: 'win32', windows: [unknownWin] })

  const pauseLogs = []
  const live = createLivePrivacyBridge({
    gate,
    captureMasked: (sig) =>
      capturePrivacySnapshot(platform, control, panel, null, sig, true, { gate, platform: 'win32', listWindows }),
    onPause: (log) => pauseLogs.push(log),
  })
  await assert.rejects(() => live.captureAndVerify(new AbortController().signal), (err) => {
    assert.ok(err instanceof PrivacyPauseError)
    assert.equal(err.reason, 'window_identity_unverified')
    return true
  })
  assert.equal(live.isPaused(), true)
  assert.equal(pauseLogs.length, 1)
  assert.equal(pauseLogs[0].paused, true)

  const bridgeGuard = createBridgeObserveGuard({
    gate,
    platform: 'win32',
    captureMasked: (sig) =>
      capturePrivacySnapshot(platform, control, panel, null, sig, false, { gate, platform: 'win32', listWindows }),
  })
  await assert.rejects(() => bridgeGuard.observe(new AbortController().signal), PrivacyPauseError)
  assert.equal(bridgeGuard.status().paused, true)
  assert.equal(bridgeGuard.status().scope.systemWide, false)
  live.dispose()
})

test('window-share and /handoff hide excluded windows, mask overlapping popups, and reject stale policy revisions', async () => {
  const makeImage = (bytes, w, h) => ({
    getSize: () => ({ width: w, height: h }),
    crop: ({ x, y, width, height }) => makeImage(cropBgra(bytes, w, h, { x, y, width, height }), width, height),
    isEmpty: () => false,
    toPNG: () => bytes,
    toBitmap: () => Buffer.from(bytes),
    toDataURL: () => 'data:image/png;base64,' + bytes.toString('base64'),
  })

  const w = 100
  const h = 80
  const allowedPixels = Buffer.alloc(w * h * 4, 255)
  fillRectBgra(allowedPixels, w, h, { x: 0, y: 0, width: 30, height: 30 }, ALLOWED_COLOR_BGRA)
  // Simulate an excluded popup visually bleeding into bottom-right of captured window buffer.
  fillRectBgra(allowedPixels, w, h, { x: 60, y: 50, width: 40, height: 30 }, SECRET_COLOR_BGRA)

  const allowedSource = { id: 'window:101:0', name: 'Terminal', thumbnail: makeImage(allowedPixels, w, h) }
  const secretSource = { id: 'window:202:0', name: '1Password - SECRET', thumbnail: makeImage(Buffer.alloc(w * h * 4, 1), w, h) }
  const unverifiedSource = { id: 'window:303:0', name: 'Mystery', thumbnail: makeImage(Buffer.alloc(w * h * 4, 2), w, h) }

  let osWindows = [
    {
      id: 'cg:203',
      windowId: 203,
      pid: 2020,
      platform: 'darwin',
      appId: 'com.1password.app',
      bounds: { x: 160, y: 150, width: 40, height: 30 },
      coordSpace: 'dip',
      zIndex: 0,
      isPopup: true,
      identityVerified: true,
    },
    {
      id: 'cg:101',
      windowId: 101,
      pid: 1010,
      platform: 'darwin',
      appId: 'com.apple.terminal',
      bounds: { x: 100, y: 100, width: 100, height: 80 },
      coordSpace: 'dip',
      zIndex: 1,
      identityVerified: true,
    },
    {
      id: 'cg:202',
      windowId: 202,
      pid: 2020,
      platform: 'darwin',
      appId: 'com.1password.app',
      bounds: { x: 300, y: 100, width: 200, height: 200 },
      coordSpace: 'dip',
      zIndex: 2,
      identityVerified: true,
    },
  ]

  const gate = createPrivacyGate({
    policy: { revision: 1, rules: [{ platform: 'darwin', bundleId: 'com.1password.app', policy: 'exclude' }] },
    platform: 'darwin',
  })

  const handoffCalls = []
  const share = windowShare({
    ownId: 'window:1:0',
    allowed: () => true,
    sources: async () => [allowedSource, secretSource, unverifiedSource],
    bitmap: {
      createFromBuffer: (buf) => makeImage(buf, w, h),
      createFromBitmap: (buf, sz) => makeImage(buf, sz.width, sz.height),
    },
    model: 'Codex',
    handoff: {
      choose: async () => '/trusted/project',
      send: async (...args) => {
        handoffCalls.push(args)
        return { answer: 'Fixed' }
      },
    },
    privacy: {
      gate,
      platform: 'darwin',
      listWindows: () => ({ ok: true, supported: true, platform: 'darwin', windows: osWindows }),
    },
  })

  // List omits both excluded and unverified windows (never exposes secret title).
  const listed = await share.request({ action: 'list' })
  assert.deepEqual(listed.windows, [{ id: 'window:101:0', name: 'Terminal' }])
  assert.doesNotMatch(JSON.stringify(listed), /1Password|SECRET|Mystery/)

  // Capture masks the overlapping excluded popup on Terminal's bitmap.
  const cap = await share.request({ action: 'capture', id: 'window:101:0' })
  const capBytes = Buffer.from(cap.frame.split(',')[1], 'base64')
  assert.equal(countColorBgra(capBytes, SECRET_COLOR_BGRA), 0, 'overlapping excluded popup must be masked on window capture')
  assert.ok(countColorBgra(capBytes, ALLOWED_COLOR_BGRA) > 0)

  // Crop & choose project at revision 1.
  const cropped = await share.request({ action: 'crop', version: cap.revision, rect: { x: 0, y: 0, right: 0.5, bottom: 0.5 } })
  await share.request({ action: 'project', version: cropped.revision })

  // Policy changes to revision 2 BEFORE clicking send -> /handoff MUST block and never call handoff.send!
  gate.setPolicy({
    revision: 2,
    rules: [
      { platform: 'darwin', bundleId: 'com.1password.app', policy: 'exclude' },
      { platform: 'darwin', bundleId: 'com.apple.terminal', policy: 'exclude' },
    ],
  })
  await assert.rejects(
    () => share.request({ action: 'ask', version: cropped.revision, question: 'Explain error' }),
    (err) => err instanceof PrivacyPauseError && err.reason === 'stale_policy_revision',
  )
  assert.equal(handoffCalls.length, 0)
})

test('restricted platform (Wayland) degrades safely, real macOS enumeration works, and standalone CLI scope is explicit', async () => {
  // Wayland capability & safe degradation:
  const waylandCap = getPrivacyPlatformCapabilities({ platform: 'linux', sessionType: 'wayland' })
  assert.equal(waylandCap.supported, false)
  assert.equal(waylandCap.reason, 'wayland_windows_unverified')

  const waylandEnum = enumerateVisibleWindows({ platform: 'linux', sessionType: 'wayland' })
  assert.equal(waylandEnum.ok, false)
  assert.equal(waylandEnum.reason, 'wayland_windows_unverified')

  const width = 160
  const height = 120
  const raw = Buffer.alloc(width * height * 4, 255)
  const display = { id: 1, bounds: { x: 0, y: 0, width, height }, size: { width, height }, scaleFactor: 1 }
  const { platform } = createMockPlatform(raw, width, height, display)
  const panel = { getBounds: () => ({ x: 0, y: 0, width: 4, height: 4 }) }
  const control = { os: 'linux', display, assertDisplay() {} }

  // With exclusion rules on Wayland -> MUST pause sharing!
  const gateWithRules = createPrivacyGate({
    policy: { revision: 1, rules: [{ platform: 'linux', wmClass: 'KeePassXC', policy: 'exclude' }] },
    platform: 'linux',
  })
  await assert.rejects(
    () =>
      capturePrivacySnapshot(platform, control, panel, null, new AbortController().signal, false, {
        gate: gateWithRules,
        platform: 'linux',
        sessionType: 'wayland',
      }),
    (err) => err instanceof PrivacyPauseError && err.reason === 'wayland_windows_unverified',
  )

  // Without exclusion rules on Wayland -> degrades explicitly without falsely claiming verified exclusion.
  const gateEmpty = createPrivacyGate({ policy: { revision: 1, rules: [] }, platform: 'linux' })
  const degraded = await capturePrivacySnapshot(platform, control, panel, null, new AbortController().signal, false, {
    gate: gateEmpty,
    platform: 'linux',
    sessionType: 'wayland',
  })
  assert.equal(degraded.privacy.degraded, true)
  assert.equal(degraded.privacy.verified, false)
  assert.equal(degraded.privacy.reason, 'wayland_windows_unverified')

  // Standalone CLI scope explicitly discloses it does NOT enforce GUI rules and GUI rules are not system-wide.
  const cliScope = describePrivacyScope({ mode: 'standalone-cli', platform: process.platform })
  assert.equal(cliScope.systemWide, false)
  assert.equal(cliScope.guiPolicyEnforced, false)
  assert.equal(cliScope.captureScope, 'full-screen')
  assert.match(cliScope.noticeZh, /并非系统全局生效/)
  assert.match(cliScope.noticeEn, /not system-wide/i)

  const guiScope = describePrivacyScope({ mode: 'desktop-gui', platform: 'darwin', hasRules: true })
  assert.equal(guiScope.systemWide, false)
  assert.equal(guiScope.guiPolicyEnforced, true)

  // Real macOS live window enumeration + identity resolution test when running on macOS.
  if (process.platform === 'darwin') {
    const liveRes = enumerateVisibleWindows({ platform: 'darwin' })
    assert.equal(liveRes.ok, true)
    assert.equal(liveRes.supported, true)
    assert.ok(Array.isArray(liveRes.windows))
    if (liveRes.windows.length > 0) {
      const sample = liveRes.windows.find((w) => w.windowId != null)
      if (sample) {
        const resolved = resolveWindowSourceIdentity({ id: `window:${sample.windowId}:0` }, liveRes.windows, {
          platform: 'darwin',
        })
        assert.equal(resolved.verified, sample.identityVerified)
        assert.equal(resolved.identity.windowId, sample.windowId)
        assert.ok(['allow', 'observe-only', 'exclude', 'unknown'].includes(defaultMatchAppPolicy([], resolved.identity)))
      }
    }
  }
})

test('filterOcrBoxes and filterAxObservation drop items overlapping excluded rects even on boundaries', () => {
  const area = { x: 0, y: 0, width: 1000, height: 1000 }
  const masks = [{ x: 400, y: 400, width: 200, height: 200 }]
  const boxes = [
    { text: 'Safe', x: 100, y: 100, width: 80, height: 40 },
    { text: 'EdgeLeak', x: 395, y: 450, width: 30, height: 30 },
    { text: 'Inside', x: 500, y: 500, width: 60, height: 30 },
  ]
  assert.deepEqual(
    filterOcrBoxes(boxes, masks, area).map((b) => b.text),
    ['Safe'],
  )

  const ax = filterAxObservation(
    {
      candidates: [
        { id: 'a', name: 'SafeBtn', x: 100, y: 100, width: 50, height: 30 },
        { id: 'b', name: 'SecretInput', x: 500, y: 500, width: 100, height: 30 },
      ],
      bindings: {
        a: { id: 'a', rawRect: { x: 80, y: 80, width: 50, height: 30 } },
        b: { id: 'b', rawRect: { x: 450, y: 480, width: 100, height: 30 } },
      },
    },
    masks,
    area,
  )
  assert.deepEqual(
    ax.candidates.map((c) => c.id),
    ['a'],
  )
  assert.deepEqual(Object.keys(ax.bindings), ['a'])
})

test('region crop + HiDPI masking integrates with visualEvidence, mid-capture revision race, and IncrementalPlan', async () => {
  const display = { id: 5, bounds: { x: 0, y: 0, width: 640, height: 360 }, size: { width: 640, height: 360 }, scaleFactor: 2 }
  const physW = 1280
  const physH = 720
  const raw = Buffer.alloc(physW * physH * 4, 255)
  const region = { x: 100, y: 60, width: 400, height: 240 }
  // Textured target inside allowed part of region (DIP 140..220, 100..180 -> phys 280..440, 200..360)
  for (let y = 200; y < 360; y += 8) {
    for (let x = 280; x < 440; x += 8) {
      fillRectBgra(raw, physW, physH, { x, y, width: 4, height: 4 }, ((x + y) / 8) % 2 ? [10, 10, 10, 255] : [240, 240, 240, 255])
    }
  }
  // Excluded window overlapping right side of region: DIP (320, 80, 200, 200) -> phys (640, 160, 400, 400)
  fillRectBgra(raw, physW, physH, { x: 640, y: 160, width: 400, height: 400 }, SECRET_COLOR_BGRA)

  const { platform, encodedByDataUrl } = createMockPlatform(raw, physW, physH, display)
  const panel = { getBounds: () => ({ x: 0, y: 0, width: 10, height: 10 }) }
  const control = { os: 'darwin', display, assertDisplay() {} }
  const gate = createPrivacyGate({
    policy: { revision: 1, rules: [{ platform: 'darwin', bundleId: 'com.secret.notes', policy: 'exclude' }] },
    platform: 'darwin',
  })
  const osWindows = [
    {
      id: 'cg:50',
      windowId: 50,
      pid: 500,
      platform: 'darwin',
      appId: 'com.secret.notes',
      bounds: { x: 320, y: 80, width: 200, height: 200 },
      coordSpace: 'dip',
      zIndex: 0,
      alpha: 1,
      opaque: true,
      identityVerified: true,
    },
  ]

  const snap = await capturePrivacySnapshot(platform, control, panel, region, new AbortController().signal, false, {
    gate,
    listWindows: () => ({ ok: true, supported: true, platform: 'darwin', windows: osWindows }),
  })
  const enc = encodedByDataUrl.get(snap.frame)
  assert.equal(countColorBgra(enc.pixels, SECRET_COLOR_BGRA), 0, 'region-cropped HiDPI excluded pixels must be masked')

  // visualEvidence treats excluded region as masked (non-clickable) while allowed textured target stays inspectable.
  const ev = visualEvidence(platform.nativeImage, snap.frame)
  assert.ok(ev)
  assert.equal(inspectTarget(ev, ev, { x: 200, y: 333 }), true)
  assert.equal(inspectTarget(ev, ev, { x: 800, y: 500 }), false)
  assert.equal(isTargetStable(ev, ev, { x: 800, y: 500 }), false)

  // Mid-capture policy revision change aborts capture before encoding/returning frame.
  let encodedDuringRace = false
  const racingPlatform = {
    ...platform,
    desktopCapturer: {
      getSources: async (opts) => {
        const res = await platform.desktopCapturer.getSources(opts)
        gate.setPolicy({ revision: 2, rules: gate.getPolicy().rules })
        return res
      },
    },
    nativeImage: {
      ...platform.nativeImage,
      createFromBitmap: (pixels, sz) => {
        const img = platform.nativeImage.createFromBitmap(pixels, sz)
        return {
          ...img,
          toJPEG: (...args) => {
            encodedDuringRace = true
            return img.toJPEG(...args)
          },
        }
      },
    },
  }
  await assert.rejects(
    () =>
      capturePrivacySnapshot(racingPlatform, control, panel, region, new AbortController().signal, false, {
        gate,
        listWindows: () => ({ ok: true, supported: true, platform: 'darwin', windows: osWindows }),
      }),
    (err) => err instanceof PrivacyPauseError && err.reason === 'policy_revision_changed',
  )
  assert.equal(encodedDuringRace, false, 'stale mid-capture frame must never be JPEG-encoded')

  // IncrementalPlan bound to focusTokenWithPolicyRevision drops speculative draft when revision changes.
  const draft = new IncrementalPlan({
    route: 'vision',
    settings: { desktop: true, guide: false, speed: 'fast' },
    focus: () => focusTokenWithPolicyRevision(1000, gate.getRevision()),
    read: async () => ({ id: 'scene-2', labels: [{ text: 'Settings', x: 200, y: 200, width: 40, height: 20 }] }),
    plan: async () => [{ name: 'click', x: 200, y: 200 }],
    preview: () => {},
    stage: () => {},
    timing: () => {},
  })
  draft.partial('click Settings')
  assert.ok(draft.job)
  gate.setPolicy({ revision: 3, rules: gate.getPolicy().rules })
  assert.equal(draft.valid(draft.job), false)
  draft.cancel()
})


test('corrupt policy blocks capture and invalidates cached frames until explicit recovery', async () => {
  const gate = createPrivacyGate()
  const frame = 'data:image/png;base64,AAAA'
  gate.stampFrame(frame)
  assert.equal(guardOutboundPayload({ gate, frame }).revision, 0)
  gate.setPolicy({ revision: 0, corrupted: true, rules: [] })
  gate.clearPause()
  assert.equal(gate.status().pauseReason, 'policy_corrupted')
  assert.throws(() => guardOutboundPayload({ gate, frame }), PrivacyPauseError)
  await assert.rejects(capturePrivacySnapshot({}, {}, null, null, null, false, { gate }), PrivacyPauseError)
  gate.setPolicy({ revision: 1, rules: [] })
  assert.equal(gate.isPaused(), false)
  assert.throws(() => guardOutboundPayload({ gate, frame }), PrivacyPauseError)
  gate.stampFrame(frame)
  assert.equal(guardOutboundPayload({ gate, frame }).revision, 1)
})

test('empty privacy rules preserve AX warmup and collection without a platform identity lookup', async () => {
  const gate = createPrivacyGate({ policy: { revision: 1, rules: [] } })
  let warmed = false
  const ax = createPrivacyAxCollector({
    collector: {
      warmup() { warmed = true },
      async snapshot() { return { ok: warmed } },
      async hitTest() { return { ok: warmed, matched: true } },
    },
    gate,
    resolveFocusIdentity: () => assert.fail('unexpected identity lookup'),
  })
  ax.warmup()
  assert.ok((await ax.snapshot({})).ok)
  assert.ok((await ax.hitTest({})).matched)
})
