import { python } from './helpers/document-python.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..')
const WORD_SCRIPT = join(ROOT, 'desktop', 'documents', 'word.py')
const FIXTURE = join(ROOT, 'tests', 'fixtures', 'docx', 'sample-cn.docx')
const PYTHON = python

function sha256(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function runWordCli(payload) {
  const stdout = execFileSync(PYTHON, [WORD_SCRIPT, '--stdin-json'], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
  })
  return JSON.parse(stdout)
}

function runWordCliExpectError(payload) {
  try {
    execFileSync(PYTHON, [WORD_SCRIPT, '--stdin-json'], {
      input: JSON.stringify(payload),
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    assert.fail('Expected word.py CLI to exit non-zero')
  } catch (err) {
    return {
      status: err.status,
      error: JSON.parse((err.stderr || '{}').trim()),
    }
  }
}

test('word.py inspect reads Chinese headings, paragraphs, tables, links, images, headers/footers, and non-fidelity objects', () => {
  const beforeHash = sha256(FIXTURE)
  const res = runWordCli({
    operation: 'inspect',
    inputs: [FIXTURE],
    output: null,
    options: {},
  })

  assert.equal(sha256(FIXTURE), beforeHash)
  assert.deepEqual(res.changes, [])
  assert.equal(res.preview.stats.headings, 3)
  assert.equal(res.preview.stats.tables, 1)
  assert.equal(res.preview.stats.images, 1)
  assert.equal(res.preview.stats.hyperlinks, 1)
  assert.equal(res.preview.stats.headers, 1)
  assert.equal(res.preview.stats.footers, 1)
  assert.deepEqual(res.preview.stats.footerFields, ['NUMPAGES', 'PAGE'])
  assert.equal(res.preview.headings[0].text, '色彩实战工作坊排期说明')
  assert.equal(res.preview.tables[0].previewRows[1][2], '北翼二号教室')

  const nfTypes = new Set(res.preview.nonFidelityObjects.map((x) => x.type))
  assert.ok(nfTypes.has('hyperlink'))
  assert.ok(nfTypes.has('image'))
  assert.ok(nfTypes.has('field'))
  assert.ok(nfTypes.has('revision'))
  assert.ok(res.warnings.length > 0)
})

test('word.py replace performs cross-run replacement, reports paragraph/table counts, preserves links/images/styles, and refuses unmatched lies', () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'open-skydive-docx-'))
  const beforeHash = sha256(FIXTURE)
  try {
    const outPath = join(tempDir, 'replaced.docx')
    const res = runWordCli({
      operation: 'replace',
      inputs: [FIXTURE],
      output: outPath,
      options: {
        find: '色彩实战工作坊',
        replacement: '实用色彩工坊',
      },
    })

    assert.ok(existsSync(outPath))
    assert.equal(res.preview.verified, true)
    assert.equal(res.preview.impact.totalReplacements, 3)
    assert.equal(res.preview.impact.changedParagraphCount, 2)
    assert.deepEqual(res.preview.impact.changedParagraphIndices, [0, 1])
    assert.equal(res.preview.impact.changedTableCount, 1)
    assert.deepEqual(res.preview.impact.changedTableIndices, [0])
    assert.equal(res.preview.impact.changedTableCellCount, 1)
    assert.equal(res.preview.impact.skippedParagraphCount, 3)
    assert.match(res.summary, /正文 2 段/)
    assert.match(res.summary, /1 个表格/)

    // Re-open the staging copy via inspect and verify replaced + preserved content.
    const reopened = runWordCli({
      operation: 'inspect',
      inputs: [outPath],
      output: null,
      options: {},
    })
    assert.equal(reopened.preview.paragraphs[1].text, '本周四安排：实用色彩工坊，共两间教室可选。')
    assert.equal(reopened.preview.paragraphs[4].text, '报名详情见 色彩实战工作坊在线排期（含外链，不应静默改动）。')
    assert.equal(reopened.preview.paragraphs[9].text, '未选中保留段落：此段落样式与文字均应原样保留。')
    assert.equal(reopened.preview.tables[0].previewRows[1][3], '实用色彩工坊（12座）')
    assert.equal(reopened.preview.tables[0].previewRows[2][3], '保留样式单元格（30座）')
    assert.equal(reopened.preview.images.length, 1)
    assert.equal(reopened.preview.hyperlinks.length, 1)
    assert.equal(reopened.preview.hyperlinks[0].target, 'https://example.com/studio-schedule')

    // Unmatched pattern MUST fail (exit code 2) and MUST NOT create an output file.
    const unmatchedOut = join(tempDir, 'unmatched.docx')
    const fail = runWordCliExpectError({
      operation: 'replace',
      inputs: [FIXTURE],
      output: unmatchedOut,
      options: {
        find: '不存在的占位词',
        replacement: '新内容',
      },
    })
    assert.equal(fail.status, 2)
    assert.equal(fail.error.code, 'NO_MATCH')
    assert.equal(existsSync(unmatchedOut), false)

    // Original fixture untouched.
    assert.equal(sha256(FIXTURE), beforeHash)
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
})

test('word.py report generates a weekly report and insert adds sections, tables, and numbered lists cleanly', () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'open-skydive-docx-report-'))
  try {
    const reportPath = join(tempDir, 'weekly.docx')
    const reportRes = runWordCli({
      operation: 'report',
      inputs: [],
      output: reportPath,
      options: {
        title: '每周研发进展',
        period: '2026-W52',
        author: 'Open Skydive 团队',
        headerText: 'Open Skydive 周报',
        footerText: '内部资料',
        pageNumbers: true,
        sections: [
          {
            heading: '本周交付',
            level: 1,
            numbered: ['完成 Word 文档直编', '完成跨 run 带格式替换'],
          },
          {
            heading: '验证结果',
            level: 1,
            table: {
              headers: ['项目', '结果'],
              rows: [
                ['中英文与表格', '通过'],
                ['外链/图片/页眉页脚保真', '通过'],
              ],
            },
          },
        ],
      },
    })

    assert.ok(existsSync(reportPath))
    assert.equal(reportRes.preview.verified, true)
    assert.equal(reportRes.preview.impact.insertedHeadingCount, 2)
    assert.equal(reportRes.preview.impact.insertedTableCount, 1)
    assert.equal(reportRes.preview.impact.insertedListItemCount, 2)

    const insertedPath = join(tempDir, 'weekly-inserted.docx')
    const insertRes = runWordCli({
      operation: 'insert',
      inputs: [reportPath],
      output: insertedPath,
      options: {
        afterHeading: '验证结果',
        sections: [
          {
            sectionBreak: 'continuous',
            heading: '下周行动项',
            level: 1,
            numbered: ['接入文件选择器与权限层', '补充更多边界夹具'],
            table: {
              headers: ['行动', '负责人'],
              rows: [['联调集成', '主入口组']],
            },
          },
        ],
      },
    })

    assert.ok(existsSync(insertedPath))
    assert.equal(insertRes.preview.verified, true)
    const finalInspect = runWordCli({
      operation: 'inspect',
      inputs: [insertedPath],
      output: null,
      options: {},
    })
    assert.equal(finalInspect.preview.stats.headings, 3)
    assert.equal(finalInspect.preview.stats.tables, 2)
    assert.equal(finalInspect.preview.stats.sections, 2)
    assert.equal(finalInspect.preview.stats.listParagraphs, 4)
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
})

test('word.py Python unittest suite passes via unittest discovery', () => {
  const out = execFileSync(
    PYTHON,
    ['-m', 'unittest', 'discover', '-s', join(ROOT, 'tests', 'documents', 'word'), '-v'],
    { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] },
  )
  assert.ok(typeof out === 'string')
})
