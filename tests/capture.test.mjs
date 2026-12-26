import assert from 'node:assert/strict'
import test from 'node:test'
import { toPoint } from '../src/actions.mjs'
import { clearPanelPosition, maskScreenRect, panelCornerPosition, panelPointsFor, viewport } from '../src/viewport.mjs'
import { snapshot, snapshotWithMeta, targetPadding, selectDisplaySource } from '../desktop/capture.mjs'
import { textPlan } from '../desktop/text-model.mjs'
import { requestText, withScreenshotCoordinates } from '../desktop/vision.mjs'

test('only the chosen display and crop reach the encoder, with both panel positions masked', async () => {
  const region = { x: 75, y: 45, width: 180, height: 125 }
  const display = {
    id: 42,
    bounds: { x: 0, y: 0, width: 640, height: 480 },
    size: { width: 640, height: 480 },
  }
  const controller = new AbortController()
  const panels = [
    { x: 75, y: 45, width: 30, height: 30 },
    { x: 210, y: 135, width: 20, height: 20 },
  ]
  const panel = { getBounds: () => panels.shift() }
  const frame = {
    isEmpty: () => false,
    getSize: () => display.size,
    crop: (bounds) => {
      assert.deepEqual(bounds, region)
      return { toBitmap: () => Buffer.alloc(bounds.width * bounds.height * 4, 66) }
    },
  }
  const platform = {
    desktopCapturer: {
      getSources: async () => [
        { display_id: '7', thumbnail: null },
        { display_id: '42', thumbnail: frame },
      ],
    },
    nativeImage: {
      createFromBitmap(pixels, { width, height }) {
        assert.equal(width, 180)
        assert.equal(height, 125)
        const pixel = (x, y) => pixels[4 * (x + y * width)]
        assert.equal(pixel(10, 10), 239)
        assert.equal(pixel(145, 100), 239)
        assert.equal(pixel(85, 60), 66)
        return { toJPEG: () => Buffer.from('cropped') }
      },
    },
    screen: { getAllDisplays: () => [display, {}] },
  }
  const result = await snapshot(platform, { display, assertDisplay() {} }, panel, region, controller.signal)
  assert.equal(result, 'data:image/jpeg;base64,' + Buffer.from('cropped').toString('base64'))
  platform.desktopCapturer.getSources = async () => [{ display_id: '7', thumbnail: frame }]
  await assert.rejects(
    snapshot(platform, { display, assertDisplay() {} }, panel, region, controller.signal),
    /主屏/,
  )
  platform.desktopCapturer.getSources = async () => [{ display_id: '42', thumbnail: null }]
  await assert.rejects(
    snapshot(platform, { display, assertDisplay() {} }, panel, region, controller.signal),
    /主屏/,
  )
})

test('clearPanelPosition relocates the floating panel away from covered target points', () => {
  const workArea = { x: 0, y: 25, width: 1440, height: 875 }
  const panel = { x: 914, y: 39, width: 510, height: 144 }
  assert.equal(clearPanelPosition(panel, [{ x: 200, y: 400 }], workArea), null)
  const moved = clearPanelPosition(panel, [{ x: 1100, y: 100 }], workArea)
  assert.ok(moved)
  assert.ok(moved.x >= workArea.x && moved.y >= workArea.y)
  assert.equal(clearPanelPosition({ ...panel, ...moved }, [{ x: 1100, y: 100 }], workArea), null)
  // Drag covering two corners still picks a third clear corner.
  const dragMoved = clearPanelPosition(panel, [{ x: 1100, y: 100 }, { x: 100, y: 800 }], workArea)
  assert.deepEqual(dragMoved, { x: 16, y: 39 })
  // Panel larger than workArea returns null cleanly.
  assert.equal(clearPanelPosition({ x: 0, y: 0, width: 2000, height: 1000 }, [{ x: 10, y: 10 }], workArea), null)
})

test('panelPointsFor covers coordinate-less scroll cursor and drag paths crossing the floating panel', () => {
  const workArea = { x: 0, y: 25, width: 1440, height: 875 }
  const area = { x: 0, y: 0, width: 1440, height: 900 }
  const panel = { x: 914, y: 39, width: 510, height: 144 }

  // Coordinate-less scroll while pointer rests on the floating panel yields the pointer sample so clearPanelPosition dodges.
  const scrollPts = panelPointsFor({ name: 'scroll', dy: -380 }, area, { x: 1120, y: 90 })
  assert.deepEqual(scrollPts, [{ x: 1120, y: 90 }])
  const scrollDodged = clearPanelPosition(panel, scrollPts, workArea)
  assert.ok(scrollDodged)
  assert.equal(clearPanelPosition({ ...panel, ...scrollDodged }, scrollPts, workArea), null)

  // Drag whose endpoints are outside the panel but whose midpoint crosses through it still triggers dodge.
  const dragPts = panelPointsFor({ name: 'drag', x: 550, y: 100, x2: 999, y2: 100 }, area, { x: 200, y: 200 })
  for (const point of [dragPts[0], dragPts.at(-1)])
    assert.equal(clearPanelPosition(panel, [point], workArea), null)
  const dragDodged = clearPanelPosition(panel, dragPts, workArea)
  assert.ok(dragDodged)
  assert.equal(clearPanelPosition({ ...panel, ...dragDodged }, dragPts, workArea), null)

  // panelCornerPosition moves to a requested corner or diagonally opposite corner when omitted.
  assert.deepEqual(panelCornerPosition(panel, workArea, 'bottom-left'), { x: 16, y: 740 })
  assert.deepEqual(panelCornerPosition(panel, workArea), { x: 16, y: 740 })
  assert.equal(panelCornerPosition(panel, workArea, 'top-right'), null)
  assert.deepEqual(panelCornerPosition({ ...panel, x: 16, y: 740 }, workArea), { x: 914, y: 39 })
  assert.equal(panelCornerPosition({ x: 0, y: 0, width: 2000, height: 1000 }, workArea, 'bottom-left'), null)
})

test('target padding includes the verification patch and mask border in screen coordinates', () => {
  const work = { x: -3840, y: 0, width: 3840, height: 2160 }
  const panel = { x: -526, y: 14, width: 510, height: 144 }
  const targets = [{ x: -600, y: 70 }]
  const evidence = { width: 768, height: 432, sourceWidth: 1440, sourceHeight: 810 }
  const padding = targetPadding(work, evidence)
  assert.ok(padding >= 2160 * 0.04)
  assert.equal(clearPanelPosition(panel, targets, work), null)
  const next = clearPanelPosition(panel, targets, work, padding)
  assert.ok(next)
  assert.equal(clearPanelPosition({ ...panel, ...next }, targets, work, padding), null)
  assert.equal(targetPadding({ width: 160, height: 120 }, { width: 320, height: 240, sourceWidth: 320, sourceHeight: 240 }), 10)
})

test('panel dodging catches a short diagonal crossing between samples on a large display', () => {
  const area = { x: 0, y: 0, width: 7681, height: 4321 }
  const panel = { x: 3870, y: 2050, width: 510, height: 144 }
  const path = panelPointsFor({ name: 'drag', x: 0, y: 0, x2: 1000, y2: 1000 }, area)
  const moved = clearPanelPosition(panel, path, area)
  assert.ok(moved)
  assert.equal(clearPanelPosition({ ...panel, ...moved }, path, area), null)
  assert.equal(clearPanelPosition({ ...panel, y: 1900 }, path, area), null)
  assert.deepEqual(panelPointsFor({ name: 'scroll', dy: 200 }, area, { x: null, y: null }), [])
})

test('movePanel fits a narrow secondary work area even without room for margins', () => {
  const work = { x: -510, y: 32, width: 510, height: 760 }
  const panel = { x: -510, y: 46, width: 510, height: 144 }
  assert.deepEqual(panelCornerPosition(panel, work), { x: -510, y: 632 })
  assert.equal(panelCornerPosition(panel, work, 'top-left'), null)
})

test('desktop guide instructions allow movePanel without allowing clicks', () => {
  const { mode } = JSON.parse(requestText({ config: { desktop: true, guide: true }, history: [] }))
  assert.match(mode, /movePanel/)
  assert.doesNotMatch(mode, /click/)
})

test('viewport and frameLayout reject invalid selection objects and non-finite video dimensions', async () => {
  const { frameLayout, viewport } = await import('../src/viewport.mjs')
  const display = { x: 0, y: 0, width: 1280, height: 720 }
  const panel = { x: 0, y: 0, width: 100, height: 100 }
  assert.throws(() => viewport(display, [0, 0, 200, 200]), /框选/)
  assert.throws(() => frameLayout({ display, region: null, panel }, Infinity, Infinity), /屏幕比例/)
  assert.throws(
    () => frameLayout({ display: { ...display, width: 0 }, region: null, panel }, 1280, 720),
    /屏幕比例/,
  )
})

test('the text provider receives only the cropped OCR labels, never pixels or config', async () => {
  await textPlan(
    {
      model: 'deepseek-v4.1-flash',
      responses: 'https://example.invalid/v1/responses',
      token: 'local-test-only',
    },
    {
      history: [],
      memory: [],
      goal: 'read',
      config: { region: { displayId: 'other-screen' }, localOcr: true },
    },
    [{ text: 'visible', x: 10, y: 50, width: 20, height: 20 }],
    new AbortController().signal,
    async (_, options) => {
      assert.doesNotMatch(options.body, /other-screen|local-test-only|data:image|image_url/)
      const payload = JSON.parse(JSON.parse(options.body).messages[1].content)
      assert.deepEqual(payload.screenText, [[['t0', 'visible', 10, 50]]])
      return Response.json({
        choices: [{ message: { content: '{"actions":[{"name":"done","text":"ok"}]}' } }],
      })
    },
  )
})

function mockFrame(size, tag = 'frame', { onCrop, onResize } = {}) {
  const image = (w, h) => ({
    isEmpty: () => false,
    getSize: () => ({ width: w, height: h }),
    crop(bounds) {
      onCrop?.(bounds)
      return image(bounds.width, bounds.height)
    },
    resize(opts) {
      onResize?.(opts)
      return image(opts.width, opts.height)
    },
    toBitmap: () => Buffer.alloc(w * h * 4, 66),
    tag,
  })
  return image(size.width, size.height)
}

test('X11 matches a single truncated display ID for both full-screen and region capture (#153)', async () => {
  const size = { width: 1920, height: 1080 }
  // An eDP-1 ID pair observed on X11 in getopenscreen/openscreen#1810.
  const display = { id: 2785062953156674, size, scaleFactor: 1, bounds: { x: 0, y: 0, ...size } }
  const control = { os: 'linux', capabilities: { backend: 'native' }, display, assertDisplay() {} }
  const panel = { getBounds: () => ({ x: 0, y: 0, width: 80, height: 40 }) }
  const source = { id: 'screen:382:0', display_id: '66', thumbnail: mockFrame(size) }
  const platform = {
    screen: { getAllDisplays: () => [display] },
    desktopCapturer: { getSources: async () => [source] },
    nativeImage: { createFromBitmap: () => ({ toJPEG: () => Buffer.from('jpeg') }) },
  }
  const capture = (region) => snapshotWithMeta(platform, control, panel, region, new AbortController().signal)
  const region = { x: 100, y: 80, width: 400, height: 300 }
  assert.deepEqual((await capture(null)).area, display.bounds)
  assert.deepEqual((await capture(region)).area, region)

  // electron/electron#41755: the full ID is rounded when exposed as a JS number.
  display.id = 13702250537190212
  source.display_id = '3487859523'
  assert.deepEqual((await capture(null)).area, display.bounds)
})

test('a truncated display ID never selects an ambiguous, stale or non-X11 screen', async () => {
  const size = { width: 640, height: 480 }
  const display = { id: 2785062953156674, size, scaleFactor: 1, bounds: { x: 0, y: 0, ...size } }
  const other = { ...display, id: 66 }
  const source = { id: 'screen:382:0', display_id: '66', thumbnail: mockFrame(size) }
  const panel = { getBounds: () => display.bounds }
  const reject = (displays, sources, os = 'linux', backend = 'native') => {
    const platform = { screen: { getAllDisplays: () => displays }, desktopCapturer: { getSources: async () => sources } }
    const control = { os, capabilities: { backend }, display, assertDisplay() {} }
    return assert.rejects(snapshot(platform, control, panel, null, new AbortController().signal), /无法唯一确定/)
  }
  await reject([display, other], [source])
  await reject([display], [source, source])
  await reject([other], [source])
  await reject([{ ...display, scaleFactor: 2 }], [source])
  await reject([display], [{ ...source, display_id: '67' }])
  await reject([display], [{ ...source, display_id: '4294967362' }])
  await reject([display], [source], 'linux', 'wayland-portal')
  await reject([display], [source], 'darwin')
  await reject([display], [source], 'win32')
})

test('X11 matches truncated display IDs across multiple displays only when every pair is unique', () => {
  const size = { width: 1920, height: 1080 }
  const left = { id: 2785062953156674, size, scaleFactor: 1, bounds: { x: 0, y: 0, ...size } }
  const right = { id: 1288491423367890, size, scaleFactor: 1, bounds: { x: 1920, y: 0, ...size } }
  const a = { id: 'screen:1:0', display_id: '66' }
  const b = { id: 'screen:2:0', display_id: '1234567890' }
  const pick = (sources, display, displays = [left, right], x11 = true) =>
    selectDisplaySource(sources, display, () => displays, { x11 })

  for (const sources of [[a, b], [b, a]]) {
    assert.equal(pick(sources, left), a)
    assert.equal(pick(sources, right), b)
  }
  // An ID that fits in 32 bits still matches exactly next to a truncated one.
  const small = { ...left, id: 66 }
  assert.equal(pick([a, b], right, [small, right]), b)
  assert.equal(pick([a, b], small, [small, right]), a)
  assert.equal(pick([a, b], small, [small, left]), null)
  assert.equal(pick([a, b], left, [small, left]), null)
  assert.equal(pick([a, b], small, [{ ...small, scaleFactor: 2 }, right]), null)
  assert.equal(pick([a, b], small, [small, null]), null)
  assert.equal(pick([a, b], small, [small, left], false), a)
  const unnamed = { ...b, display_id: '' }
  assert.equal(pick([a, unnamed], small, [small, right]), a)
  assert.equal(pick([a, unnamed], right, [small, right]), unnamed)
  assert.equal(pick([a, unnamed], small, [small, left]), null)
  assert.equal(pick([a, unnamed], left, [small, left]), null)

  const collision = { ...left, id: right.id + 2 ** 32 }
  assert.equal(pick([a, b], right, [collision, right]), null)
  assert.equal(pick([b, { ...b, id: 'screen:3:0' }], right), null)
  assert.equal(pick([{ ...a, display_id: '67' }, b], right), null)
  assert.equal(pick([a, b], right, [left, right, { ...left, id: 5 }]), null)
  assert.equal(pick([a, b], right, [left, { ...right, id: 5 }]), null)
  assert.equal(pick([a, b], right, [left, { ...right, bounds: left.bounds }]), null)
  assert.equal(pick([a, b], right, [left, right], false), null)
})

test('snapshot requests scaled HiDPI thumbnailSize and preserves full physical pixels in crops', async () => {
  const cases = [
    {
      name: '150% 1080p crop',
      display: {
        id: 1,
        scaleFactor: 1.5,
        bounds: { x: 0, y: 0, width: 1280, height: 720 },
        size: { width: 1280, height: 720 },
      },
      region: { x: 100, y: 80, width: 400, height: 300 },
      expectedThumb: { width: 1920, height: 1080 },
      expectedCrop: { x: 150, y: 120, width: 600, height: 450 },
      expectedOutput: { width: 600, height: 450 },
    },
    {
      name: '200% 4K crop at 1440x960 ceiling',
      display: {
        id: 2,
        scaleFactor: 2,
        bounds: { x: 0, y: 0, width: 1920, height: 1080 },
        size: { width: 1920, height: 1080 },
      },
      region: { x: 200, y: 100, width: 720, height: 480 },
      expectedThumb: { width: 3840, height: 2160 },
      expectedCrop: { x: 400, y: 200, width: 1440, height: 960 },
      expectedOutput: { width: 1440, height: 960 },
    },
  ]

  for (const c of cases) {
    let requestedSize, croppedBounds, resized, encodedSize
    const panelBounds = { x: c.region.x, y: c.region.y, width: 40, height: 30 }
    const panel = { getBounds: () => panelBounds }
    const platform = {
      desktopCapturer: {
        async getSources({ thumbnailSize }) {
          requestedSize = thumbnailSize
          return [
            {
              display_id: String(c.display.id),
              thumbnail: mockFrame(thumbnailSize, c.name, {
                onCrop: (b) => {
                  croppedBounds = b
                },
                onResize: (o) => {
                  resized = o
                },
              }),
            },
          ]
        },
      },
      nativeImage: {
        createFromBitmap(pixels, size) {
          encodedSize = size
          // Top-left corner inside the masked panel area should be filled with #e4e9ef (BGRA 239,233,228,255).
          assert.equal(pixels[0], 239)
          assert.equal(pixels[4 * (size.width - 1 + (size.height - 1) * size.width)], 66)
          return { toJPEG: () => Buffer.from(c.name) }
        },
      },
      screen: { getAllDisplays: () => [c.display] },
    }
    await snapshot(platform, { display: c.display, assertDisplay() {} }, panel, c.region, new AbortController().signal)
    assert.deepEqual(requestedSize, c.expectedThumb, c.name)
    assert.deepEqual(croppedBounds, c.expectedCrop, c.name)
    assert.equal(resized, undefined, `${c.name} should not downsample crops <= 1440x960`)
    assert.deepEqual(encodedSize, c.expectedOutput, c.name)
  }
})

test('snapshot rounds 125% fractional crops inward and keeps the floating panel masked', async () => {
  const scale = 1.25
  const display = {
    id: 3,
    scaleFactor: scale,
    bounds: { x: 0, y: 0, width: 1536, height: 864 },
    size: { width: 1536, height: 864 },
  }
  const region = { x: 101, y: 81, width: 402, height: 302 }
  const panelBounds = [
    { x: 101, y: 81, width: 41, height: 31 },
    { x: 251, y: 181, width: 74, height: 42 },
  ]
  const pendingPanels = [...panelBounds]
  const panel = { getBounds: () => pendingPanels.shift() ?? panelBounds.at(-1) }

  const selLeft = region.x * scale
  const selTop = region.y * scale
  const selRight = (region.x + region.width) * scale
  const selBottom = (region.y + region.height) * scale
  const inPanel = (px, py) =>
    panelBounds.some(
      (b) =>
        px + 1 > b.x * scale &&
        px < (b.x + b.width) * scale &&
        py + 1 > b.y * scale &&
        py < (b.y + b.height) * scale,
    )

  let requestedSize,
    croppedBounds,
    resized,
    encodedSize,
    verifiedPixels = false
  const frame = {
    isEmpty: () => false,
    getSize: () => requestedSize,
    crop(bounds) {
      croppedBounds = bounds
      return {
        resize(opts) {
          resized = opts
          return this
        },
        toBitmap() {
          const buf = Buffer.alloc(bounds.width * bounds.height * 4)
          for (let cy = 0; cy < bounds.height; cy++) {
            const py = bounds.y + cy
            for (let cx = 0; cx < bounds.width; cx++) {
              const px = bounds.x + cx
              const off = 4 * (cx + cy * bounds.width)
              const insideSelection =
                px >= selLeft && px + 1 <= selRight && py >= selTop && py + 1 <= selBottom
              if (!insideSelection) {
                buf[off] = 11
                buf[off + 1] = 22
                buf[off + 2] = 33
                buf[off + 3] = 255
              } else if (inPanel(px, py)) {
                buf[off] = 200
                buf[off + 1] = 100
                buf[off + 2] = 50
                buf[off + 3] = 255
              } else {
                buf[off] = 66
                buf[off + 1] = 66
                buf[off + 2] = 66
                buf[off + 3] = 255
              }
            }
          }
          return buf
        },
      }
    },
  }

  const platform = {
    desktopCapturer: {
      async getSources({ thumbnailSize }) {
        requestedSize = thumbnailSize
        return [{ display_id: '3', thumbnail: frame }]
      },
    },
    nativeImage: {
      createFromBitmap(pixels, size) {
        encodedSize = size
        let maskedPanelPixels = 0
        let unmaskedSelectionPixels = 0
        for (let cy = 0; cy < size.height; cy++) {
          const py = croppedBounds.y + cy
          for (let cx = 0; cx < size.width; cx++) {
            const px = croppedBounds.x + cx
            const off = 4 * (cx + cy * size.width)
            const b = pixels[off]
            const g = pixels[off + 1]
            const r = pixels[off + 2]
            const a = pixels[off + 3]
            if (b === 11 && g === 22 && r === 33) {
              assert.fail(`pixel (${px}, ${py}) leaked from outside the selection`)
            }
            if (b === 200 && g === 100 && r === 50) {
              assert.fail(`panel pixel (${px}, ${py}) leaked past the mask`)
            }
            if (inPanel(px, py)) {
              if (b !== 239 || g !== 233 || r !== 228 || a !== 255) {
                assert.fail(`panel pixel (${px}, ${py}) must be masked with #e4e9ef`)
              }
              maskedPanelPixels++
            } else if (b === 66 && g === 66 && r === 66 && a === 255) {
              unmaskedSelectionPixels++
            }
          }
        }
        assert.ok(maskedPanelPixels > 0, 'expected floating panel pixels to be covered by the mask')
        assert.ok(unmaskedSelectionPixels > 0, 'expected non-panel selection pixels to remain unmasked')
        const cornerOff = 4 * (size.width - 1 + (size.height - 1) * size.width)
        assert.deepEqual(
          [pixels[cornerOff], pixels[cornerOff + 1], pixels[cornerOff + 2], pixels[cornerOff + 3]],
          [66, 66, 66, 255],
        )
        verifiedPixels = true
        return { toJPEG: () => Buffer.from('125-percent') }
      },
    },
    screen: { getAllDisplays: () => [display] },
  }

  await snapshot(platform, { display, assertDisplay() {} }, panel, region, new AbortController().signal)

  assert.deepEqual(requestedSize, { width: 1920, height: 1080 })
  assert.deepEqual(croppedBounds, { x: 127, y: 102, width: 501, height: 376 })
  assert.ok(croppedBounds.x >= selLeft, 'left edge must round inward')
  assert.ok(croppedBounds.y >= selTop, 'top edge must round inward')
  assert.ok(croppedBounds.x + croppedBounds.width <= selRight, 'right edge must round inward')
  assert.ok(croppedBounds.y + croppedBounds.height <= selBottom, 'bottom edge must round inward')
  assert.equal(resized, undefined, '125% crop <= 1440x960 should not downsample')
  assert.deepEqual(encodedSize, { width: 501, height: 376 })
  assert.equal(verifiedPixels, true)
})

test('snapshot caps huge 8K HiDPI captures uniformly while keeping aspect ratio and PR #52 dimensions accurate', async () => {
  const display8k = {
    id: 10,
    scaleFactor: 2,
    bounds: { x: 0, y: 0, width: 3840, height: 2160 },
    size: { width: 3840, height: 2160 },
  }
  let requested8k, encoded8k
  const platform8k = {
    desktopCapturer: {
      async getSources({ thumbnailSize }) {
        requested8k = thumbnailSize
        return [{ display_id: '10', thumbnail: mockFrame(thumbnailSize) }]
      },
    },
    nativeImage: {
      createFromBitmap(_pixels, size) {
        encoded8k = size
        return { toJPEG: () => Buffer.from('8k') }
      },
    },
    screen: { getAllDisplays: () => [display8k] },
  }
  await snapshot(
    platform8k,
    { display: display8k, assertDisplay() {} },
    { getBounds: () => ({ x: 0, y: 0, width: 100, height: 40 }) },
    null,
    new AbortController().signal,
  )
  assert.deepEqual(requested8k, { width: 3840, height: 2160 })
  assert.deepEqual(encoded8k, { width: 1440, height: 810 })

  // 175% fractional Windows scaling (1920x1080 physical -> 1097x617 DIP): verify
  // full-screen and cropped outputs align with PR #52 screenshot coordinate reporting.
  const display175 = {
    id: 11,
    scaleFactor: 1.75,
    bounds: { x: 0, y: 0, width: 1097, height: 617 },
    size: { width: 1097, height: 617 },
  }
  const region = { x: 100, y: 50, width: 400, height: 300 }
  const encodedSizes = []
  let requested175
  const platform175 = {
    desktopCapturer: {
      async getSources({ thumbnailSize }) {
        requested175 = thumbnailSize
        return [{ display_id: '11', thumbnail: mockFrame(thumbnailSize) }]
      },
    },
    nativeImage: {
      createFromBitmap(_pixels, size) {
        encodedSizes.push(size)
        return { toJPEG: () => Buffer.from(`${size.width}x${size.height}`) }
      },
    },
    screen: { getAllDisplays: () => [display175] },
  }
  const panel = { getBounds: () => ({ x: 0, y: 0, width: 80, height: 40 }) }
  await snapshot(platform175, { display: display175, assertDisplay() {} }, panel, null, new AbortController().signal)
  await snapshot(platform175, { display: display175, assertDisplay() {} }, panel, region, new AbortController().signal)

  assert.deepEqual(requested175, { width: 1920, height: 1080 })
  assert.deepEqual(encodedSizes[0], { width: 1440, height: 810 })
  assert.deepEqual(encodedSizes[1], { width: 699, height: 524 })
  assert.match(
    withScreenshotCoordinates('base', encodedSizes[0]),
    /1440 pixels wide and 810 pixels tall/,
  )
  assert.match(
    withScreenshotCoordinates('base', encodedSizes[1]),
    /699 pixels wide and 524 pixels tall/,
  )
  const cropRect = viewport(display175.bounds, region)
  assert.deepEqual(toPoint({ x: 500, y: 500 }, cropRect), { x: 300, y: 200 })
})

test('snapshot safely handles empty Windows multi-display display_id while rejecting mismatched non-empty display_id', async () => {
  const primary = {
    id: 42,
    scaleFactor: 1.5,
    bounds: { x: 0, y: 0, width: 1280, height: 720 },
    size: { width: 1280, height: 720 },
  }
  const secondary = {
    id: 7,
    scaleFactor: 1,
    bounds: { x: 1280, y: 0, width: 1920, height: 1080 },
    size: { width: 1920, height: 1080 },
  }
  const region = { x: 100, y: 80, width: 400, height: 300 }
  const panel = { getBounds: () => ({ x: 0, y: 0, width: 80, height: 40 }) }
  const run = async (sources, displays) => {
    let picked = null
    const tagged = (size, name) =>
      mockFrame(size, name, {
        onCrop() {
          picked = name
        },
      })
    const platform = {
      desktopCapturer: {
        async getSources({ thumbnailSize }) {
          return sources(thumbnailSize, tagged)
        },
      },
      nativeImage: {
        createFromBitmap: () => ({ toJPEG: () => Buffer.from(picked ?? 'none') }),
      },
      screen: { getAllDisplays: () => displays },
    }
    const result = await snapshot(
      platform,
      { display: primary, assertDisplay() {} },
      panel,
      region,
      new AbortController().signal,
    )
    return { result, picked }
  }

  // Single display with empty display_id -> selects the sole source.
  const singleEmpty = await run(
    (size, tagged) => [{ id: 'screen:0:0', display_id: '', thumbnail: tagged(size, 'single-empty') }],
    [primary],
  )
  assert.equal(singleEmpty.picked, 'single-empty')

  // The two physical displays have the same dimensions. Enumeration order
  // cannot disambiguate them, even if their source IDs look sequential.
  for (const displays of [[primary, secondary], [secondary, primary]]) {
    await assert.rejects(
      run(
        (size, tagged) => [
          { id: 'screen:0:0', display_id: '', thumbnail: tagged(size, 'secondary') },
          { id: 'screen:1:0', display_id: '', thumbnail: tagged(size, 'primary') },
        ],
        displays,
      ),
      /主屏/,
    )
  }

  // Duplicate claims on the requested display are also ambiguous.
  await assert.rejects(
    run(
      (size, tagged) => [
        { display_id: '42', thumbnail: tagged(size, 'duplicate') },
        { display_id: '42', thumbnail: tagged(size, 'primary') },
      ],
      [primary, secondary],
    ),
    /主屏/,
  )

  // Unambiguous elimination: secondary has matching non-empty display_id, primary has empty display_id.
  const eliminated = await run(
    (size, tagged) => [
      { id: 'screen:0:0', display_id: '7', thumbnail: tagged(size, 'secondary-id') },
      { id: 'screen:1:0', display_id: '', thumbnail: tagged(size, 'primary-empty') },
    ],
    [primary, secondary],
  )
  assert.equal(eliminated.picked, 'primary-empty')

  // Strict rejection: non-empty mismatched display_id must fail on both multi-display and single-display setups.
  await assert.rejects(
    run(
      (size, tagged) => [
        { display_id: '7', thumbnail: tagged(size, 'wrong-7') },
        { display_id: '8', thumbnail: tagged(size, 'wrong-8') },
      ],
      [primary, secondary],
    ),
    /主屏/,
  )
  await assert.rejects(
    run((size, tagged) => [{ display_id: '7', thumbnail: tagged(size, 'wrong-single') }], [primary]),
    /主屏/,
  )

  // Ambiguous empty display_id cases must also fail rather than guessing the wrong screen.
  await assert.rejects(
    run((size, tagged) => [{ display_id: '', thumbnail: tagged(size, 'only-one') }], [primary, secondary]),
    /主屏/,
  )
  await assert.rejects(
    run(
      (size, tagged) => [
        { display_id: '999', thumbnail: tagged(size, 'unknown-id') },
        { display_id: '', thumbnail: tagged(size, 'ambiguous-empty') },
      ],
      [primary, secondary],
    ),
    /主屏/,
  )
  // Exact display_id match with missing thumbnail must never fall back to an empty-display_id source.
  await assert.rejects(
    run(
      (size, tagged) => [
        { display_id: '42', thumbnail: null },
        { display_id: '', thumbnail: tagged(size, 'other-empty') },
      ],
      [primary, secondary],
    ),
    /主屏/,
  )
})

test('3A-2: maskScreenRect and snapshotWithMeta map padded masks back to screen DIPs across non-zero regions, fractional scaling, and moved panels', async () => {
  // Exact 3A-2 scenario: 1440x900 display, 2880x1800 source, panel (200,20,500,164) -> mask [196,16,508,172] (bottom 188).
  const display = { id: 1, scaleFactor: 2, bounds: { x: 0, y: 0, width: 1440, height: 900 }, size: { width: 1440, height: 900 } }
  const rawPanel = { x: 200, y: 20, width: 500, height: 164 }
  assert.deepEqual(maskScreenRect({ display: display.bounds, region: null, panel: rawPanel }, 2880, 1800), {
    x: 196,
    y: 16,
    width: 508,
    height: 172,
  })

  // Non-zero display origin + non-zero region + fractional 1.75x scaling + panel moving during capture.
  const disp2 = {
    id: 2,
    scaleFactor: 1.75,
    bounds: { x: 100, y: 50, width: 1097, height: 617 },
    size: { width: 1097, height: 617 },
  }
  const region = { x: 120, y: 80, width: 500, height: 400 }
  const startPanel = { x: 260, y: 150, width: 200, height: 60 }
  const endPanel = { x: 260, y: 240, width: 200, height: 60 }
  let panelCalls = 0
  const panel = { getBounds: () => (panelCalls++ === 0 ? startPanel : endPanel) }
  const platform = {
    desktopCapturer: {
      async getSources({ thumbnailSize }) {
        return [{ display_id: '2', thumbnail: mockFrame(thumbnailSize) }]
      },
    },
    nativeImage: {
      createFromBitmap: () => ({ toJPEG: () => Buffer.from('jpg') }),
    },
    screen: { getAllDisplays: () => [disp2] },
  }
  const res = await snapshotWithMeta(
    platform,
    { display: disp2, assertDisplay() {} },
    panel,
    region,
    new AbortController().signal,
  )
  assert.equal(res.panelMoved, true)
  assert.deepEqual(res.area, { x: 220, y: 130, width: 500, height: 400 })
  // rawPanels preserves both unpadded panel bounds with endPanel last for Control.
  assert.deepEqual(res.rawPanels, [startPanel, endPanel])
  assert.equal(res.maskRects.length, 2)
  // Both screen mask rects conservatively cover their respective raw panels.
  for (let i = 0; i < 2; i++) {
    const raw = res.rawPanels[i]
    const m = res.maskRects[i]
    assert.ok(m.x <= raw.x && m.y <= raw.y)
    assert.ok(m.x + m.width >= raw.x + raw.width && m.y + m.height >= raw.y + raw.height)
  }
})
