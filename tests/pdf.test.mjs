import { python, documentTestOptions } from './helpers/document-python.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const options = documentTestOptions('pypdf|PyPDF2')
const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))
const pdfScript = join(repoRoot, 'desktop', 'documents', 'pdf.py')
const reportFixture = join(repoRoot, 'tests', 'fixtures', 'pdf', 'sample-report.json')

function runPdfCli(request, { signal } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(python, [pdfScript], {
      cwd: repoRoot,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8')
    })
    const onAbort = () => {
      child.kill('SIGTERM')
    }
    if (signal) {
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }
    child.on('error', rejectPromise)
    child.on('close', (code, termSignal) => {
      signal?.removeEventListener('abort', onAbort)
      let parsed = null
      try {
        parsed = JSON.parse(stdout.trim())
      } catch {
        parsed = null
      }
      resolvePromise({ code, termSignal, stdout, stderr, parsed })
    })
    child.stdin.end(JSON.stringify(request))
  })
}

test('PDF export -> inspect -> extract -> merge -> split round-trip with Chinese font embedding', options, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'skydive-pdf-node-'))
  try {
    const reportOptions = JSON.parse(readFileSync(reportFixture, 'utf8'))
    const reportPdf = join(dir, 'report.pdf')

    // 1. Export bilingual Chinese/English report
    const exported = await runPdfCli({
      operation: 'export',
      inputs: [],
      output: reportPdf,
      options: reportOptions,
    })
    assert.equal(exported.code, 0, exported.stderr || exported.stdout)
    assert.equal(exported.parsed?.ok, true)
    assert.equal(exported.parsed.result.preview.verification.reopened, true)
    assert.equal(exported.parsed.result.preview.verification.textExtracted, true)
    assert.ok(exported.parsed.result.preview.verification.embeddedFonts.length >= 1)
    assert.equal(exported.parsed.result.preview.font.missingGlyphCount, 0)

    // 2. Create a second bilingual PDF and mark both inputs read-only (0o444)
    const addendumPdf = join(dir, 'addendum.pdf')
    const exp2 = await runPdfCli({
      operation: 'export',
      inputs: [],
      output: addendumPdf,
      options: {
        title: '附录文档 Addendum',
        text: '这是第二份文件的中文内容 SECOND-DOC-MARKER。',
        language: 'zh-CN',
      },
    })
    assert.equal(exp2.code, 0)
    chmodSync(reportPdf, 0o444)
    chmodSync(addendumPdf, 0o444)

    // 3. Merge strictly in input order
    const mergedPdf = join(dir, 'merged.pdf')
    const merged = await runPdfCli({
      operation: 'merge',
      inputs: [reportPdf, addendumPdf],
      output: mergedPdf,
      options: {},
    })
    assert.equal(merged.code, 0, merged.stderr || merged.stdout)
    assert.equal(merged.parsed.result.preview.pageCount, 2)
    assert.deepEqual(merged.parsed.result.preview.inputOrder, ['report.pdf', 'addendum.pdf'])
    assert.equal(merged.parsed.result.preview.verification.orderVerified, true)

    // 4. Split page 2 and page 1 in reversed requested order
    const splitPdf = join(dir, 'split-2-1.pdf')
    const split = await runPdfCli({
      operation: 'split',
      inputs: [mergedPdf],
      output: splitPdf,
      options: { pages: '2,1' },
    })
    assert.equal(split.code, 0, split.stderr || split.stdout)
    assert.equal(split.parsed.result.preview.pageCount, 2)

    // 5. Reopen and extract page range to verify Chinese text and order
    const extracted = await runPdfCli({
      operation: 'extract',
      inputs: [splitPdf],
      output: null,
      options: { pages: '1-2' },
    })
    assert.equal(extracted.code, 0)
    assert.match(extracted.parsed.result.preview.pages[0].text, /SECOND-DOC-MARKER/)
    assert.match(extracted.parsed.result.preview.pages[1].text, /工作室日程与双语总结/)
  } finally {
    for (const name of ['report.pdf', 'addendum.pdf']) {
      const p = join(dir, name)
      if (existsSync(p)) chmodSync(p, 0o644)
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

test('PDF CLI handles corrupt files, missing pages, huge files, existing output, and cancellation cleanly', options, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'skydive-pdf-neg-'))
  try {
    // 1. Corrupt non-PDF
    const bad = join(dir, 'corrupt.pdf')
    writeFileSync(bad, 'not a pdf at all')
    const badRes = await runPdfCli({ operation: 'inspect', inputs: [bad], output: null, options: {} })
    assert.equal(badRes.code, 1)
    assert.equal(badRes.parsed?.ok, false)
    assert.equal(badRes.parsed?.error?.code, 'FILE_CORRUPT')

    // 2. Valid 1-page PDF for missing-page, size-limit, overwrite, and cancel tests
    const valid = join(dir, 'one.pdf')
    const mk = await runPdfCli({
      operation: 'export',
      inputs: [],
      output: valid,
      options: { title: '单页测试', text: '测试页面 One Page' },
    })
    assert.equal(mk.code, 0)

    const missingPage = await runPdfCli({
      operation: 'extract',
      inputs: [valid],
      output: null,
      options: { pages: '1-3' },
    })
    assert.equal(missingPage.code, 1)
    assert.equal(missingPage.parsed?.error?.code, 'PAGE_OUT_OF_RANGE')

    const tooLarge = await runPdfCli({
      operation: 'inspect',
      inputs: [valid],
      output: null,
      options: { maxFileSizeBytes: 128 },
    })
    assert.equal(tooLarge.code, 1)
    assert.equal(tooLarge.parsed?.error?.code, 'FILE_TOO_LARGE')

    const overwrite = await runPdfCli({
      operation: 'split',
      inputs: [valid],
      output: valid,
      options: { pages: '1' },
    })
    assert.equal(overwrite.code, 1)
    assert.equal(overwrite.parsed?.error?.code, 'INVALID_OUTPUT')

    // 3. Cross-process cancellation via cancelFlagFile leaves no output behind
    const cancelFlag = join(dir, 'cancel.flag')
    writeFileSync(cancelFlag, 'stop')
    const cancelledOut = join(dir, 'should-not-exist.pdf')
    const cancelled = await runPdfCli({
      operation: 'split',
      inputs: [valid],
      output: cancelledOut,
      options: { pages: '1', cancelFlagFile: cancelFlag },
    })
    assert.equal(cancelled.code, 1)
    assert.equal(cancelled.parsed?.error?.code, 'CANCELLED')
    assert.equal(existsSync(cancelledOut), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Python unittest suite for desktop/documents/pdf.py passes completely', options, async () => {
  const result = await new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(python, ['-m', 'unittest', 'discover', '-s', 'tests/documents/pdf', '-v'], {
      cwd: repoRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
    })
    let out = ''
    child.stdout.on('data', (c) => {
      out += c.toString('utf8')
    })
    child.stderr.on('data', (c) => {
      out += c.toString('utf8')
    })
    child.on('error', rejectPromise)
    child.on('close', (code) => resolvePromise({ code, out }))
  })
  assert.equal(result.code, 0, result.out)
  assert.match(result.out, /OK/)
})
