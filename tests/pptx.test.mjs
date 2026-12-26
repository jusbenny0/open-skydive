import { python, documentTestOptions } from './helpers/document-python.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const options = documentTestOptions('lxml', 'pptx', 'PIL')
const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')
const SLIDES_PY = join(ROOT, 'desktop', 'documents', 'slides.py')
const FIXTURES = join(ROOT, 'tests', 'fixtures', 'pptx')
const TEMPLATE_PPTX = join(FIXTURES, 'template-quotes.pptx')
const LANDSCAPE_PNG = join(FIXTURES, 'quote-comparison.png')
const PORTRAIT_PNG = join(FIXTURES, 'kit-portrait.png')

function sha256(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function callSlidesRun({ operation, inputs = [], output = null, options = {}, env = {} }) {
  const script = `
import importlib.util, json, sys
from pathlib import Path
spec = importlib.util.spec_from_file_location('skydive_doc_slides', sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
payload = json.loads(sys.argv[2])
res = mod.run(
    payload['operation'],
    [Path(p) for p in payload['inputs']],
    Path(payload['output']) if payload['output'] else None,
    payload['options'],
)
print(json.dumps(res, ensure_ascii=False))
`
  const stdout = execFileSync(
    python,
    ['-c', script, SLIDES_PY, JSON.stringify({ operation, inputs, output, options })],
    {
      encoding: 'utf8',
      env: { ...process.env, ...env },
      timeout: 60000,
    },
  )
  return JSON.parse(stdout)
}

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'open-skydive-pptx-test-'))
}

test('slides.py contract: create 3-slide example deck with template theme and selected image', options, (t) => {
  const dir = makeTempDir()
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const tplHash = sha256(TEMPLATE_PPTX)
  const imgHash = sha256(LANDSCAPE_PNG)
  const outPath = join(dir, 'quotes-3-slides.pptx')

  const created = callSlidesRun({
    operation: 'create',
    inputs: [TEMPLATE_PPTX, LANDSCAPE_PNG],
    output: outPath,
    options: { example: true, renderCheck: 'auto' },
  })

  assert.equal(sha256(TEMPLATE_PPTX), tplHash, 'template input must remain read-only')
  assert.equal(sha256(LANDSCAPE_PNG), imgHash, 'image input must remain read-only')
  assert.ok(statSync(outPath).size > 0)

  const { preview, changes, summary } = created
  assert.match(summary, /3 页/)
  assert.equal(preview.slideCount, 3)
  assert.deepEqual(preview.titles, [
    'Field Kit Quotes Overview',
    'Supplier Quote Comparison',
    'Recommendation & Visual Snapshot',
  ])
  assert.equal(preview.theme.name, 'Express Quotes Theme')
  assert.equal(preview.theme.preserved, true)
  assert.equal(preview.images.length, 1)
  assert.equal(preview.images[0].page, 3)
  assert.equal(preview.images[0].aspectRatioPreserved, true)
  assert.equal(preview.mediaRelations.valid, true)
  assert.equal(preview.layoutChecks.overflowCount, 0)
  assert.equal(preview.layoutChecks.overlapCount, 0)
  assert.equal(preview.layoutChecks.outOfBoundsCount, 0)
  assert.ok(Array.isArray(changes) && changes.length >= 4)
  assert.ok(['rendered', 'structural'].includes(preview.verification.mode))
  if (preview.verification.rendererAvailable) {
    assert.equal(preview.verification.mode, 'rendered')
    assert.equal(preview.verification.renderedPages, 3)
  }

  // Reopen via read-only inspect and verify persisted structure
  const inspected = callSlidesRun({
    operation: 'inspect',
    inputs: [outPath],
    output: null,
    options: {},
  })
  assert.equal(inspected.preview.slideCount, 3)
  assert.deepEqual(inspected.preview.titles, preview.titles)
  assert.equal(inspected.preview.images.length, 1)
  assert.equal(inspected.preview.mediaRelations.valid, true)
})

test('slides.py contract: template fill, title/page edits, portrait aspect ratio, and reorder', options, (t) => {
  const dir = makeTempDir()
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const filledPath = join(dir, 'filled.pptx')
  const filled = callSlidesRun({
    operation: 'fill',
    inputs: [TEMPLATE_PPTX, PORTRAIT_PNG],
    output: filledPath,
    options: {
      fields: {
        deck_title: 'Express Quotes Review',
        subtitle: 'Field Kit Selection',
        owner: 'Supply Desk',
        section_title: 'Recommended Vendor',
        winner: 'Oak',
        landed_cost: '$50',
        lead_time: '3 days',
        source_name: 'quotes.html',
      },
      slides: [{ matchTitle: 'Recommended Vendor', imageIndex: 0 }],
      appendSlides: [{ title: 'Action Items', bullets: ['Order sample kit', 'Verify delivery SLA'] }],
      renderCheck: false,
    },
  })

  assert.equal(filled.preview.slideCount, 3)
  assert.equal(filled.preview.theme.preserved, true)
  assert.deepEqual(filled.preview.titles, ['Express Quotes Review', 'Recommended Vendor', 'Action Items'])
  assert.equal(filled.preview.images.length, 1)
  assert.deepEqual(filled.preview.images[0].naturalSize, [420, 700])
  assert.equal(filled.preview.images[0].aspectRatioPreserved, true)
  assert.equal(filled.preview.verification.mode, 'structural')

  const reorderedPath = join(dir, 'reordered.pptx')
  const reordered = callSlidesRun({
    operation: 'reorder',
    inputs: [filledPath],
    output: reorderedPath,
    options: { order: [0, 2, 1], renderCheck: false },
  })
  assert.deepEqual(reordered.preview.titles, ['Express Quotes Review', 'Action Items', 'Recommended Vendor'])
  assert.equal(reordered.preview.images[0].page, 3)
  assert.equal(reordered.preview.mediaRelations.valid, true)
})

test('slides.py CLI entrypoint supports structural fallback via env flag', options, (t) => {
  const dir = makeTempDir()
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const outPath = join(dir, 'cli-deck.pptx')
  const stdout = execFileSync(
    python,
    [
      SLIDES_PY,
      '--operation',
      'create',
      '--input',
      LANDSCAPE_PNG,
      '--output',
      outPath,
      '--options',
      JSON.stringify({ titles: ['Cover', 'Metrics', 'Next'], imageIndices: [null, null, 0] }),
    ],
    {
      encoding: 'utf8',
      env: { ...process.env, SKYDIVE_SLIDES_DISABLE_RENDER: '1' },
      timeout: 30000,
    },
  )
  const parsed = JSON.parse(stdout)
  assert.equal(parsed.preview.slideCount, 3)
  assert.deepEqual(parsed.preview.titles, ['Cover', 'Metrics', 'Next'])
  assert.equal(parsed.preview.images[0].page, 3)
  assert.equal(parsed.preview.verification.mode, 'structural')
  assert.equal(parsed.preview.verification.rendererAvailable, false)
})
