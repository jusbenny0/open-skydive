import { python } from './helpers/document-python.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const SHEET_PY = join(ROOT, 'desktop', 'documents', 'sheet.py')
const PY_TEST = join(ROOT, 'tests', 'documents', 'sheet', 'test_sheet.py')
const QUOTES_EN_CSV = join(ROOT, 'tests', 'fixtures', 'xlsx', 'quotes-en.csv')
const QUOTES_ZH_CSV = join(ROOT, 'tests', 'fixtures', 'xlsx', 'quotes-zh.csv')
const QUOTES_HTML = join(ROOT, 'tools', 'fixtures', 'quotes.html')
const DECISION_JS = join(ROOT, 'tools', 'fixtures', 'decision.js')

const PY_ENV = { ...process.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONIOENCODING: 'utf-8' }

function hasOpenpyxl() {
  try {
    execFileSync(python, ['-c', 'import openpyxl'], { env: PY_ENV, stdio: 'pipe' })
    return true
  } catch {
    return false
  }
}

const HAS_OPENPYXL = hasOpenpyxl()

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function invokeSheet(operation, inputs, output, options = {}) {
  const driver = `
import importlib.util, json, pathlib, sys
spec = importlib.util.spec_from_file_location('skydive_doc_sheet', sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
payload = json.loads(sys.stdin.read())
try:
    res = mod.run(
        payload['operation'],
        [pathlib.Path(p) for p in payload['inputs']],
        pathlib.Path(payload['output']) if payload['output'] else None,
        payload['options'],
    )
    sys.stdout.write(json.dumps({'ok': True, 'result': res}, ensure_ascii=False))
except mod.DocumentToolError as exc:
    sys.stdout.write(json.dumps({'ok': False, 'error': exc.to_dict()}, ensure_ascii=False))
`
  const stdout = execFileSync(python, ['-c', driver, SHEET_PY], {
    env: PY_ENV,
    input: JSON.stringify({ operation, inputs, output, options }),
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
  })
  return JSON.parse(stdout)
}

test('fixtures align with tools/fixtures/quotes.html and tools/fixtures/decision.js contract', () => {
  const quotesHtml = readFileSync(QUOTES_HTML, 'utf8')
  const decisionJs = readFileSync(DECISION_JS, 'utf8')
  const enCsv = readFileSync(QUOTES_EN_CSV, 'utf8')
  const zhCsv = readFileSync(QUOTES_ZH_CSV, 'utf8')

  for (const vendor of ['Oak', 'Juniper', 'Cedar', 'Pine']) {
    assert.ok(quotesHtml.includes(`<td>${vendor}</td>`), `quotes.html missing ${vendor}`)
    assert.ok(enCsv.includes(vendor), `quotes-en.csv missing ${vendor}`)
    assert.ok(zhCsv.includes(vendor), `quotes-zh.csv missing ${vendor}`)
  }
  assert.ok(decisionJs.includes('draft.vendor') && decisionJs.includes('draft.total'))
})

test('sheet.py pure-CSV inspect, summarize, filter, sort, and formula-injection guard work without modifying source', () => {
  const dir = mkdtempSync(join(tmpdir(), 'skydive-xlsx-csv-'))
  try {
    const staged = join(dir, 'quotes-zh.csv')
    copyFileSync(QUOTES_ZH_CSV, staged)
    if (process.platform !== 'win32') chmodSync(staged, 0o444)
    const origHash = sha256File(staged)

    // 1. Inspect Chinese + Unicode headers
    const insp = invokeSheet('inspect', [staged], null, {})
    assert.equal(insp.ok, true)
    assert.equal(insp.result.preview.totalRows, 4)
    assert.deepEqual(insp.result.preview.headers, ['供应商', '单价', '运费', '交货时限', '备注 · Café'])

    // 2. Read-only summarize + 8-kit quote selection -> Cedar 387
    const sum = invokeSheet('summarize', [staged], null, {
      quote: { quantity: 8, maxLeadTime: 2, budget: 400 },
    })
    assert.equal(sum.ok, true)
    assert.equal(sum.result.preview.quoteEvaluation.winner.vendor, 'Cedar')
    assert.equal(sum.result.preview.quoteEvaluation.winner.total, 387)

    // 3. Sort CSV by 单价 asc and verify row linkage
    const sortedCsv = join(dir, 'sorted.csv')
    const sorted = invokeSheet('sort', [staged], sortedCsv, { column: '单价', order: 'asc' })
    assert.equal(sorted.ok, true)
    assert.equal(sorted.result.preview.firstRows[0][0], 'Oak')
    assert.equal(sorted.result.preview.firstRows[2][0], 'Cedar')
    assert.equal(sorted.result.preview.firstRows[2][2], '27')

    // 4. Write CSV with external formula-like text -> neutralized with leading single quote
    const safeCsv = join(dir, 'safe.csv')
    const wrote = invokeSheet('write', [], safeCsv, {
      headers: ['名称', '数值'],
      rows: [
        ['=CMD|\' /C calc\'!A0', -42.5],
        ['+1+1', 10],
      ],
    })
    assert.equal(wrote.ok, true)
    assert.ok(wrote.result.warnings.some((w) => w.includes('单引号')))
    const text = readFileSync(safeCsv, 'utf8')
    assert.ok(text.includes("'=CMD"))
    assert.ok(text.includes("'+1+1"))
    assert.ok(text.includes('-42.5'))

    assert.equal(sha256File(staged), origHash, 'Read-only input CSV must stay unchanged')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sheet.py satisfies 17 manifest operations (inspect/sort/summarize/fill/highlight) and 8-kit Cedar 387 worksheet', { skip: !HAS_OPENPYXL }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'skydive-xlsx-17-'))
  try {
    // 1. Create a sample workbook matching 17's UI default option examples
    const sampleXlsx = join(dir, 'sample.xlsx')
    const created = invokeSheet('write', [], sampleXlsx, {
      sheet: 'Sheet1',
      headers: ['Vendor', 'Unit price', 'Quantity', 'Amount', 'Total', 'Status'],
      rows: [
        ['Oak', 38, 8, 304, null, 'ok'],
        ['Cedar', 45, 8, 360, null, 'overdue'],
        ['Pine', 48, 8, 384, null, 'ok'],
      ],
    })
    assert.equal(created.ok, true)
    if (process.platform !== 'win32') chmodSync(sampleXlsx, 0o444)

    // Exact 17 UI default payloads:
    assert.equal(invokeSheet('inspect', [sampleXlsx], null, {}).ok, true)
    assert.equal(invokeSheet('summarize', [sampleXlsx], null, { sheet: 'Sheet1', range: 'A1:D4' }).ok, true)

    const outSort = join(dir, 'sorted.xlsx')
    const rSort = invokeSheet('sort', [sampleXlsx], outSort, { sheet: 'Sheet1', column: 'Amount', order: 'asc' })
    assert.equal(rSort.ok, true)
    assert.equal(invokeSheet('inspect', [outSort], null, {}).ok, true)

    const outFill = join(dir, 'filled.xlsx')
    const rFill = invokeSheet('fill', [outSort], outFill, { sheet: 'Sheet1', range: 'E2:E4', rule: 'total' })
    assert.equal(rFill.ok, true)
    assert.equal(rFill.result.preview.filledFormulas, 3)

    const outHl = join(dir, 'highlighted.xlsx')
    const rHl = invokeSheet('highlight', [outFill], outHl, { sheet: 'Sheet1', column: 'Status', rule: 'overdue' })
    assert.equal(rHl.ok, true)
    assert.equal(rHl.result.preview.highlightedRows, 1)

    // 2. 8-kit quote evaluation from quotes-en.csv -> Cedar 387 worksheet + reopen inspect
    const outQuotes = join(dir, 'quotes-eval.xlsx')
    const rQuotes = invokeSheet('quotes', [QUOTES_EN_CSV], outQuotes, {
      quantity: 8,
      maxLeadTime: 2,
      budget: 400,
      targetSheet: '报价评估',
    })
    assert.equal(rQuotes.ok, true)
    assert.equal(rQuotes.result.preview.winner.vendor, 'Cedar')
    assert.equal(rQuotes.result.preview.winner.total, 387)
    const reopened = invokeSheet('inspect', [outQuotes], null, { sheet: '报价评估' })
    assert.equal(reopened.ok, true)
    assert.equal(reopened.result.preview.rows[0][0], 'Cedar')
    assert.equal(reopened.result.preview.rows[0][4], '=B2*C2+D2')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Python 500-row, formula-safety, macro-block, and external-text acceptance suite passes', { skip: !HAS_OPENPYXL }, () => {
  const out = execFileSync(python, [PY_TEST, '-v'], {
    env: PY_ENV,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  assert.ok(existsSync(PY_TEST))
  assert.equal(typeof out, 'string')
})
