import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { colorPatches, canvasLandmarks, classifyPatchColor } from '../desktop/landmarks.mjs'
import {
  buildGroundingCandidates,
  buildMarkerSignature,
  createGroundingReviewSession,
  evaluateClickAlignment,
  mergeSplitCjkOcrBoxes,
  normalizeBoundsToViewport,
  normalizeGroundingLabel,
  resolveGroundingTarget,
  runAlignmentReplay,
} from '../desktop/grounding-candidates.mjs'
import { controlStrip, narrowTarget } from '../desktop/narrow-target.mjs'
import { visualEvidence } from '../desktop/capture.mjs'
import { createAxContext } from '../src/actions.mjs'

function makeCanvas(width, height, bg = [245, 245, 245]) {
  const bytes = Buffer.alloc(width * height * 4, 255)
  for (let i = 0; i < width * height; i++) {
    bytes[i * 4] = bg[2]
    bytes[i * 4 + 1] = bg[1]
    bytes[i * 4 + 2] = bg[0]
    bytes[i * 4 + 3] = 255
  }
  const fillRect = (x, y, w, h, rgb) => {
    for (let row = y; row < y + h; row++) {
      if (row < 0 || row >= height) continue
      for (let col = x; col < x + w; col++) {
        if (col < 0 || col >= width) continue
        const offset = (row * width + col) * 4
        bytes[offset] = rgb[2]
        bytes[offset + 1] = rgb[1]
        bytes[offset + 2] = rgb[0]
        bytes[offset + 3] = 255
      }
    }
  }
  return { bytes, fillRect }
}

function makeNativeImage(width, height, bytes) {
  return {
    createFromDataURL: () => ({
      isEmpty: () => false,
      getSize: () => ({ width, height }),
      toBitmap: () => Buffer.from(bytes),
    }),
    createFromBitmap: (buf, size) => ({
      toJPEG: () => Buffer.from(`${size.width}x${size.height}:${buf.length}`),
    }),
  }
}

test('colorPatches and canvasLandmarks locate unsemantic canvas swatches, ignore dividers/panel masks/excluded rects, and handle 2x scaling', () => {
  // 2x HiDPI canvas (400x200 physical px = 200x100 logical DIPs)
  const { bytes, fillRect } = makeCanvas(400, 200)
  // Red swatch at logical (20, 30, 24, 24) -> physical (40, 60, 48, 48)
  fillRect(40, 60, 48, 48, [229, 57, 53])
  // Blue swatch at logical (90, 30, 24, 24) -> physical (180, 60, 48, 48)
  fillRect(180, 60, 48, 48, [30, 136, 229])
  // Green swatch inside an excluded window rect -> must NEVER be returned
  fillRect(280, 60, 48, 48, [67, 160, 71])
  // Thin straight divider -> must be ignored
  fillRect(10, 150, 360, 2, [40, 40, 40])
  // Panel mask (#e4e9ef -> RGB 228,233,239) -> must be ignored
  fillRect(40, 140, 60, 40, [228, 233, 239])

  const area = { x: 100, y: 50, width: 200, height: 100 }
  const patches = colorPatches(bytes, 400, 200, {
    scaleFactor: 2,
    area,
    excludedRects: [{ x: 235, y: 75, width: 40, height: 40 }],
  })
  assert.equal(patches.length, 2)
  assert.equal(patches[0].color.name, 'red')
  assert.equal(patches[0].color.hex, '#e53935')
  // Normalized center of [40..88] in 400 = 64 -> 160/1000; [60..108] in 200 = 84 -> 420/1000
  assert.equal(patches[0].x, 160)
  assert.equal(patches[0].y, 420)
  // Logical DIP rawRect stays 1x aligned (no 2x drift!)
  assert.deepEqual(patches[0].rawRect, { x: 120, y: 80, width: 24, height: 24 })

  assert.equal(patches[1].color.name, 'blue')
  assert.equal(patches[1].x, 510)
  assert.equal(patches[1].y, 420)
  assert.deepEqual(patches[1].rawRect, { x: 190, y: 80, width: 24, height: 24 })

  const annotated = canvasLandmarks(makeNativeImage(400, 200, bytes), 'data:image/jpeg;base64,TEST', {
    scaleFactor: 2,
    area,
    excludedRects: [{ x: 235, y: 75, width: 40, height: 40 }],
    annotate: true,
  })
  assert.ok(annotated)
  assert.equal(annotated.patches.length, 2)
  assert.equal(annotated.points[0].color, 'red')
  assert.match(annotated.image, /^data:image\/jpeg;base64,/)
  assert.equal(classifyPatchColor(245, 205, 30).name, 'yellow')
  assert.equal(canvasLandmarks({ createFromDataURL: () => ({ isEmpty: () => true }) }, 'empty'), null)
})

test('CJK OCR split-word reassembly joins Chinese and Japanese runs while keeping English/Korean spaces and separate buttons intact', () => {
  assert.equal(normalizeGroundingLabel('第 ３ 页'), '第3页')
  assert.equal(normalizeGroundingLabel('ファイル を 開く'), 'ファイルを開く')
  assert.equal(normalizeGroundingLabel('Save note'), 'save note')
  assert.notEqual(normalizeGroundingLabel('Save note'), normalizeGroundingLabel('Savenote'))
  assert.notEqual(normalizeGroundingLabel('새 폴더'), normalizeGroundingLabel('새폴더'))

  const merged = mergeSplitCjkOcrBoxes([
    { text: '新', x: 100, y: 200, width: 18, height: 20, frameId: 'f1', windowId: 'w1' },
    { text: '建文', x: 128, y: 200, width: 32, height: 20, frameId: 'f1', windowId: 'w1' },
    { text: '件', x: 155, y: 200, width: 16, height: 20, frameId: 'f1', windowId: 'w1' },
    { text: '夹', x: 173, y: 200, width: 16, height: 20, frameId: 'f1', windowId: 'w1' },
    { text: 'ファイル', x: 420, y: 200, width: 52, height: 20, frameId: 'f1', windowId: 'w1' },
    { text: 'を', x: 456, y: 200, width: 14, height: 20, frameId: 'f1', windowId: 'w1' },
    { text: '開く', x: 482, y: 200, width: 30, height: 20, frameId: 'f1', windowId: 'w1' },
    // Two distinct English buttons on the same row must NOT merge
    { text: 'Save', x: 200, y: 400, width: 40, height: 20, frameId: 'f1', windowId: 'w1' },
    { text: 'Cancel', x: 260, y: 400, width: 52, height: 20, frameId: 'f1', windowId: 'w1' },
    // Different frameId must NOT merge with adjacent CJK
    { text: '保', x: 100, y: 600, width: 18, height: 20, frameId: 'f1', windowId: 'w1' },
    { text: '存', x: 120, y: 600, width: 18, height: 20, frameId: 'f2', windowId: 'w1' },
  ])

  const texts = merged.map((b) => b.text)
  assert.ok(texts.includes('新建文件夹'))
  assert.ok(texts.includes('ファイルを開く'))
  assert.ok(texts.includes('Save'))
  assert.ok(texts.includes('Cancel'))
  assert.ok(texts.includes('保'))
  assert.ok(texts.includes('存'))
  assert.equal(texts.includes('SaveCancel'), false)
})

test('buildGroundingCandidates fuses multi-source evidence and enforces same-frame, same-window, scope, policy, 2x scaling, and sensitivity boundaries', () => {
  const area = { x: 0, y: 0, width: 1000, height: 800 }
  const frameContext = {
    frameId: 'frame-10',
    windowId: 'win-main',
    windowBounds: { x: 0, y: 0, width: 1000, height: 800 },
    area,
    scaleFactor: 2,
    revision: 3,
    scrollSeq: 2,
    capturedAt: 5000,
    excludedRects: [{ x: 800, y: 0, width: 200, height: 800 }],
    protectedRects: [{ rawRect: { x: 100, y: 600, width: 180, height: 32 } }],
    appIdentity: { platform: 'darwin', appId: 'com.example.notes', pid: 123, windowId: 'win-main', name: 'Notes' },
    rules: { 'com.example.notes': 'allow', 'com.example.bank': 'exclude' },
    matchAppPolicy: (rules, id) => rules[id.appId] ?? 'unknown',
  }

  const snap = buildGroundingCandidates({
    ax: {
      observationId: 'frame-10',
      windowId: 'win-main',
      candidates: [
        // Fused with OCR + number at (250, 200)
        { id: 'ax-1', name: '新建文件夹', role: 'AXButton', x: 250, y: 200, width: 80, height: 28 },
        // Duplicate "确定" controls
        { id: 'ax-2', name: '确定', role: 'button', context: '左侧栏', x: 200, y: 360, width: 56, height: 28 },
        { id: 'ax-3', name: '确定', role: 'button', context: '弹窗', x: 600, y: 360, width: 56, height: 28 },
        // Sensitive password field
        { id: 'ax-4', name: '密码', role: 'AXSecureTextField', x: 190, y: 770, width: 180, height: 40, rawRect: { x: 100, y: 600, width: 180, height: 32 } },
        // Inside excluded window area -> dropped
        { id: 'ax-5', name: 'SecretChat', role: 'button', rawRect: { x: 860, y: 120, width: 80, height: 30 } },
        // Offscreen -> dropped
        { id: 'ax-6', name: 'OffscreenBtn', role: 'button', x: 1200, y: 200, width: 60, height: 24 },
        // Disabled -> dropped
        { id: 'ax-7', name: 'DisabledBtn', role: 'button', x: 300, y: 500, width: 60, height: 24, disabled: true },
        // 2x physical pixelRect -> maps cleanly to (500, 500)
        { id: 'ax-8', name: '设置', role: 'button', pixelRect: { x: 960, y: 780, width: 80, height: 40 } },
      ],
    },
    ocr: [
      { text: '新', x: 222, y: 200, width: 16, height: 20, frameId: 'frame-10', windowId: 'win-main' },
      { text: '建文件夹', x: 262, y: 200, width: 54, height: 20, frameId: 'frame-10', windowId: 'win-main' },
      // Stale frame OCR -> dropped
      { text: '旧帧按钮', x: 400, y: 200, width: 60, height: 20, frameId: 'frame-09', windowId: 'win-main' },
      // Wrong window OCR -> dropped
      { text: '后台窗口按钮', x: 400, y: 260, width: 80, height: 20, frameId: 'frame-10', windowId: 'win-other' },
    ],
    numbers: [{ number: 1, name: '新建文件夹', role: 'button', x: 250, y: 200, width: 80, height: 28, frameId: 'frame-10', windowId: 'win-main' }],
    dualBrain: [{ name: '新建文件夹', x: 252, y: 201, width: 80, height: 28, confidence: 0.88, frameId: 'frame-10', windowId: 'win-main' }],
    colorPatches: [{ id: 'patch-1', x: 350, y: 500, width: 24, height: 24, color: { name: 'red', hex: '#e53935' }, frameId: 'frame-10', windowId: 'win-main' }],
    frameContext,
    now: () => 5200,
  })

  assert.equal(snap.ok, true)
  assert.equal(snap.rejected.excludedOrMasked, 1)
  assert.equal(snap.rejected.offscreen, 1)
  assert.equal(snap.rejected.disabled, 1)
  assert.equal(snap.rejected.staleFrame, 1)
  assert.equal(snap.rejected.wrongWindow, 1)

  const folder = snap.candidates.find((c) => c.name === '新建文件夹')
  assert.ok(folder)
  assert.deepEqual(folder.sources.sort(), ['ax', 'dual-brain', 'number', 'ocr'])
  assert.equal(folder.unique, true)

  const settings = snap.candidates.find((c) => c.name === '设置')
  assert.equal(settings.x, 500)
  assert.equal(settings.y, 500)
  assert.deepEqual(settings.rawRect, { x: 480, y: 390, width: 40, height: 20 })

  // Duplicate "确定" never auto-clicks without unique hint
  const dup = resolveGroundingTarget(snap, { label: '确定' }, { now: () => 5200 })
  assert.equal(dup.status, 'ambiguous')
  assert.equal(dup.autoClickAllowed, false)
  assert.equal(dup.candidates.length, 2)

  // With unique local context hint, resolves to the modal button
  const narrowed = resolveGroundingTarget(snap, { label: '确定', hint: '弹窗' }, { now: () => 5200 })
  assert.equal(narrowed.status, 'resolved')
  assert.equal(narrowed.candidate.x, 600)

  // Sensitive password control is rejected from direct click targeting
  const pwd = resolveGroundingTarget(snap, { label: '密码' }, { now: () => 5200 })
  assert.equal(pwd.status, 'rejected')
  assert.equal(pwd.reason, 'sensitive_target')
  assert.equal(pwd.autoClickAllowed, false)

  // Color patch resolves by color name and requires review
  const red = resolveGroundingTarget(snap, { color: 'red' }, { now: () => 5200 })
  assert.equal(red.status, 'resolved')
  assert.equal(red.candidate.x, 350)
  assert.equal(red.requiresReview, true)
  assert.equal(red.autoClickAllowed, false)

  // Excluded / unknown policy apps leak zero candidates
  const excluded = buildGroundingCandidates({
    ax: [{ id: 'a', name: 'Transfer', role: 'button', x: 500, y: 500 }],
    frameContext: {
      ...frameContext,
      appIdentity: { ...frameContext.appIdentity, appId: 'com.example.bank' },
    },
    now: () => 5200,
  })
  assert.equal(excluded.ok, false)
  assert.equal(excluded.reason, 'policy_exclude')
  assert.deepEqual(excluded.candidates, [])

  // Observe-only policy permits mark preview only, never click
  const obsSnap = buildGroundingCandidates({
    ax: [{ id: 'a', name: 'Next', role: 'button', x: 500, y: 500 }],
    frameContext: { ...frameContext, matchAppPolicy: () => 'observe-only' },
    now: () => 5200,
  })
  assert.equal(obsSnap.readOnly, true)
  assert.equal(resolveGroundingTarget(obsSnap, { label: 'Next', gesture: 'click' }, { now: () => 5200 }).reason, 'read_only')
  assert.equal(resolveGroundingTarget(obsSnap, { label: 'Next', gesture: 'mark' }, { now: () => 5200 }).status, 'resolved')

  // Scroll / revision / stale-frame invalidation on lookup
  assert.equal(resolveGroundingTarget(snap, { label: '设置' }, { currentContext: { scrollSeq: 3 }, now: () => 5200 }).reason, 'scrolled')
  assert.equal(resolveGroundingTarget(snap, { label: '设置' }, { currentContext: { revision: 4 }, now: () => 5200 }).reason, 'policy_revision_changed')
  assert.equal(resolveGroundingTarget(snap, { label: '设置' }, { now: () => 40_000 }).reason, 'stale_frame')
})

test('createGroundingReviewSession enforces preview-before-review and revokes old approvals on any marker, scroll, dynamic-button, visual, or policy change', () => {
  let clock = 1000
  const session = createGroundingReviewSession({ now: () => clock })
  const baseCtx = {
    frameId: 'f1',
    windowId: 'w1',
    revision: 1,
    scrollSeq: 0,
    area: { x: 0, y: 0, width: 1000, height: 800 },
  }

  // 1. Preview -> approve -> verify succeeds once, then cannot be replayed
  const p1 = session.preview({ x: 300, y: 400, width: 60, height: 28, label: '保存草稿' }, baseCtx)
  assert.equal(p1.ok, true)
  assert.equal(session.verifyBeforeClick(p1.previewId, { frameContext: baseCtx }).reason, 'approval_required')
  assert.equal(session.approve(p1.previewId).ok, true)
  const v1 = session.verifyBeforeClick(p1.previewId, { frameContext: baseCtx })
  assert.equal(v1.ok, true)
  assert.deepEqual(v1.action, { name: 'click', x: 300, y: 400, label: '保存草稿' })
  assert.equal(session.verifyBeforeClick(p1.previewId, { frameContext: baseCtx }).reason, 'approval_already_consumed')

  // 2. Changing the target marker (coordinates or label) immediately revokes old approval
  const p2 = session.preview({ x: 300, y: 400, width: 60, height: 28, label: '保存草稿' }, baseCtx)
  assert.equal(session.approve(p2.previewId).ok, true)
  const p3 = session.preview({ x: 320, y: 400, width: 60, height: 28, label: '保存草稿' }, baseCtx)
  assert.equal(p3.revokedPrior, true)
  assert.equal(session.verifyBeforeClick(p2.previewId, { frameContext: baseCtx }).ok, false)

  // 3. Dynamic button moves or changes label between approval and click -> revokes approval
  const p4 = session.preview({ x: 500, y: 300, width: 70, height: 28, label: '刷新' }, baseCtx)
  assert.equal(session.approve(p4.previewId).ok, true)
  const movedSnap = buildGroundingCandidates({
    ocr: [{ text: '刷新', x: 530, y: 300, width: 70, height: 28, frameId: 'f1', windowId: 'w1' }],
    frameContext: baseCtx,
    now: () => clock,
  })
  const vMoved = session.verifyBeforeClick(p4.previewId, { frameContext: baseCtx, snapshot: movedSnap })
  assert.equal(vMoved.ok, false)
  assert.equal(vMoved.revoked, true)
  assert.equal(vMoved.reason, 'target_moved')

  // 4. Visual pixel change at target revokes approval via real visualEvidence / inspectTarget
  const makeEv = (shift) => {
    const { bytes, fillRect } = makeCanvas(160, 100, [240, 240, 240])
    fillRect(77 + shift, 48, 7, 5, [16, 16, 16])
    return visualEvidence(makeNativeImage(160, 100, bytes), 'frame')
  }
  const beforeEv = makeEv(0)
  const shiftedEv = makeEv(2)
  const p5 = session.preview({ x: 500, y: 500, width: 40, height: 24, label: '提交审核' }, { ...baseCtx, evidence: beforeEv })
  assert.equal(session.approve(p5.previewId).ok, true)
  const vVis = session.verifyBeforeClick(p5.previewId, { frameContext: baseCtx, evidence: shiftedEv })
  assert.equal(vVis.ok, false)
  assert.equal(vVis.reason, 'visual_target_changed')

  // 5. Scroll, policy revision change, and explicit notifyChange revoke approval
  for (const [label, check] of [
    ['scroll', () => session.verifyBeforeClick(p6.previewId, { frameContext: { ...baseCtx, scrollSeq: 1 } })],
    ['policy_revision', () => session.verifyBeforeClick(p6.previewId, { frameContext: { ...baseCtx, revision: 2 } })],
    ['window_change', () => session.verifyBeforeClick(p6.previewId, { frameContext: { ...baseCtx, windowId: 'w2' } })],
  ]) {
    var p6 = session.preview({ x: 400, y: 400, width: 50, height: 24, label: '导出' }, baseCtx)
    assert.equal(session.approve(p6.previewId).ok, true, label)
    const res = check()
    assert.equal(res.ok, false, label)
    assert.equal(res.revoked, true, label)
  }

  const p7 = session.preview({ x: 400, y: 400, width: 50, height: 24, label: '导出' }, baseCtx)
  assert.equal(session.approve(p7.previewId).ok, true)
  assert.equal(session.notifyChange('escape').revoked, true)
  assert.equal(session.verifyBeforeClick(p7.previewId, { frameContext: baseCtx }).ok, false)
  assert.notEqual(
    buildMarkerSignature({ x: 100, y: 100, label: 'A' }, baseCtx),
    buildMarkerSignature({ x: 100, y: 100, label: 'B' }, baseCtx),
  )
})

test('narrow-target supports 2x Retina controlStrip crops, blocks excluded rects, and invalidates on frame/policy revision change', async () => {
  const area = { x: 100, y: 80, width: 1000, height: 800 }
  const bitmap2x = {
    createFromDataURL: () => ({
      getSize: () => ({ width: 2000, height: 1600 }),
      crop: ({ x, y, width, height }) => {
        // 2x physical size for a 200x60 logical button -> 400x120 px (would fail 1x 320x96 cap!)
        assert.equal(width, 400)
        assert.equal(height, 120)
        return { toBitmap: () => Buffer.alloc(width * height * 4, x === 200 ? 10 : 20) }
      },
    }),
    createFromBitmap: (data, size) => ({ toDataURL: () => ({ data, size }) }),
  }
  const items = [
    { rawRect: { x: 200, y: 200, width: 200, height: 60 } },
    { rawRect: { x: 600, y: 200, width: 200, height: 60 } },
  ]
  const strip = controlStrip(bitmap2x, 'frame', area, items)
  assert.deepEqual(strip.size, { width: 400, height: 252 })

  // Intersecting an excluded rect must fail closed (return null)
  const blocked = controlStrip(bitmap2x, 'frame', area, items, {
    excludedRects: [{ x: 590, y: 190, width: 220, height: 80 }],
  })
  assert.equal(blocked, null)

  // narrowTarget with CJK hint matching and frameMeta revision invalidation
  const ctx = createAxContext({
    observationId: 'obs-1',
    windowId: 'win-1',
    scope: { area },
    candidates: [
      { id: 'c1', name: '保存', role: 'button', context: '左侧 面板', x: 200, y: 300, width: 60, height: 28 },
      { id: 'c2', name: '保存', role: 'button', context: '右侧 面板', x: 700, y: 300, width: 60, height: 28 },
    ],
    bindings: {
      c1: { id: 'c1', windowId: 'win-1', rawRect: { x: 270, y: 300, width: 60, height: 28 } },
      c2: { id: 'c2', windowId: 'win-1', rawRect: { x: 770, y: 300, width: 60, height: 28 } },
    },
  })
  const makeNumbers = () => ({
    async resolveByName() {
      return { status: 'disambiguate', incomplete: false, count: 2, items: [{ number: 1 }, { number: 2 }] }
    },
    async resolveNumber(n) {
      const idx = n - 1
      const c = idx === 0
        ? { number: 1, name: '保存', role: 'button', context: '左侧 面板', x: 200, y: 300, rawRect: { x: 270, y: 300, width: 60, height: 28 } }
        : { number: 2, name: '保存', role: 'button', context: '右侧 面板', x: 700, y: 300, rawRect: { x: 770, y: 300, width: 60, height: 28 } }
      return { item: c, axContext: ctx }
    },
  })
  const controller = new AbortController()
  // Space-insensitive CJK local hint resolves without remote call
  const localHit = await narrowTarget(
    { label: '保存', hint: '右侧面板' },
    controller.signal,
    { numbers: makeNumbers(), allow: () => false, confirm: () => false, ask: () => 0, crop: () => null },
  )
  assert.equal(localHit.item.number, 2)

  // Policy revision bump between confirm and ask invalidates & notifies
  let revision = 1
  const invalidated = []
  await assert.rejects(
    narrowTarget(
      { label: '保存', hint: '底部' },
      controller.signal,
      {
        numbers: makeNumbers(),
        allow: () => true,
        getFrameMeta: () => ({ frameId: 'f1', revision }),
        onInvalidate: (r) => invalidated.push(r),
        confirm: async () => {
          revision = 2
          return true
        },
        ask: async () => 2,
        crop: async () => null,
      },
    ),
    /已变化/,
  )
  assert.deepEqual(invalidated, ['marker_changed'])
})

test('offline #333 alignment replay reports raw hits, rescues, false corrections, rejection rates, latency, and zero ambiguous/sensitive auto-clicks', () => {
  const fixturePath = fileURLToPath(new URL('./fixtures/grounding/alignment-replay.json', import.meta.url))
  const { fixtures } = JSON.parse(readFileSync(fixturePath, 'utf8'))
  assert.equal(fixtures.length, 18)

  const report = runAlignmentReplay(fixtures, {
    modes: ['baseline_veto', 'snap_point', 'snap_bbox'],
    pointMinConfidence: 0.75,
    bboxMinConfidence: 0.6,
  })

  for (const mode of ['baseline_veto', 'snap_point', 'snap_bbox']) {
    const r = report[mode]
    assert.equal(r.attempts, 18, mode)
    assert.equal(r.ambiguousAutoClicks, 0, `${mode} must never auto-click ambiguous targets`)
    assert.equal(r.sensitiveAutoClicks, 0, `${mode} must never auto-click sensitive targets`)
    assert.equal(r.timing.kind, 'simulated_fixture')
    assert.equal(r.timing.rawMs.length, 18)
    assert.ok(r.timing.totalMs >= 0)
  }

  // Baseline veto: raw hits only, zero rescues, zero false corrections
  assert.equal(report.baseline_veto.rawHits, 4)
  assert.equal(report.baseline_veto.rescued, 0)
  assert.equal(report.baseline_veto.falseCorrections, 0)
  assert.equal(report.baseline_veto.effectiveHits, 2)

  // #333 snap_point (threshold 0.75): rescues Calculator, Paint swatch, Japanese split OCR, and 2x HiDPI
  assert.equal(report.snap_point.rescued, 5)
  assert.equal(report.snap_point.effectiveHits, 7)
  // Captures the unlabeled isolated bad-decision probe as a false correction (showing why preview+review is required)
  assert.equal(report.snap_point.falseCorrections, 1)
  // Dynamic button moved after preview must be revoked before click
  assert.equal(
    report.snap_point.cases.find((c) => c.id === 'dynamic-button-moved-after-preview-revoked').outcome,
    'revoked_before_click',
  )
  // Offscreen decision outside visible windowBounds must be rejected as offscreen
  assert.equal(
    report.snap_point.cases.find((c) => c.id === 'offscreen-target-rejected').reason,
    'offscreen',
  )
  // OCR-labeled planned click must NOT be falsely snapped to adjacent label
  assert.equal(
    report.snap_point.cases.find((c) => c.id === 'ocr-labeled-planned-protected-from-bad-snap').reason,
    'planned_click_has_label',
  )

  // #333 snap_bbox (threshold 0.60): additionally rescues the 0.67-confidence Calculator "=" case
  assert.equal(report.snap_bbox.rescued, 6)
  assert.equal(report.snap_bbox.effectiveHits, 8)
  assert.equal(report.snap_bbox.falseCorrections, 1)

  // Count redirection of an already correct click separately from a missed rescue.
  for (const mode of ['snap_point', 'snap_bbox']) {
    const cases = report[mode].cases
    const redirected = cases.filter(c => c.plannedIsHit && c.outcome === 'false_correction')
    assert.deepEqual(redirected.map(c => c.id), ['unlabeled-isolated-bad-decision-false-correction'])
    for (const id of ['duplicate-save-buttons-rejected', 'adjacent-dense-controls-blocked']) {
      assert.equal(cases.find(c => c.id === id).outcome, 'rejected', mode + ' ' + id)
    }
  }

  // Direct evaluateClickAlignment contract check: alignment ALWAYS sets requiresPreview + requiresReReview + revokesPriorApproval
  const sample = fixtures[0]
  const res = evaluateClickAlignment({
    plannedClick: sample.plannedClick,
    decision: sample.decision,
    frameContext: {
      frameId: sample.frameId,
      windowId: sample.windowId,
      area: sample.area,
      policyDecision: 'allow',
    },
    mode: 'snap_point',
  })
  assert.equal(res.decision, 'propose_alignment')
  assert.equal(res.requiresPreview, true)
  assert.equal(res.requiresReReview, true)
  assert.equal(res.revokesPriorApproval, true)
  assert.equal(res.autoClickAllowed, false)
  assert.deepEqual(res.alignedPoint, { x: 440, y: 560 })
  assert.equal(res.preview.name, 'mark')

  // Verify normalizeBoundsToViewport 2x pixelRect directly
  const geom = normalizeBoundsToViewport(
    { pixelRect: { x: 1000, y: 800, width: 200, height: 100 } },
    { area: { x: 0, y: 0, width: 1000, height: 800 }, scaleFactor: 2 },
  )
  assert.deepEqual(geom.rawRect, { x: 500, y: 400, width: 100, height: 50 })
  assert.equal(geom.x, 550)
  assert.equal(geom.y, 531)
})
