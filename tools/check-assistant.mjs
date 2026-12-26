#!/usr/bin/env node
/**
 * Cross-feature end-to-end verification CLI for Open Skydive (Tasks 01-31).
 *
 * Runs:
 *   1. Cross-feature 9-scenario & 27-capability integration suite (tests/assistant-integration.test.mjs)
 *   2. Python document runner probe (desktop/documents/runner.py --probe)
 *   3. Diagnostics CLI check (tools/doctor.mjs --json)
 *   4. Packaging manifest check (tests/packaging-manifest.test.mjs)
 *
 * Usage:
 *   node tools/check-assistant.mjs [--json]
 */
import { execFileSync } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const jsonMode = process.argv.includes('--json')

function runStep(name, kind, cmd, args, extraEnv = {}) {
  const start = Date.now()
  try {
    const stdout = execFileSync(cmd, args, {
      cwd: ROOT,
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', ...extraEnv },
      encoding: 'utf8',
      maxBuffer: 10 * 1024 * 1024,
    })
    return {
      name,
      kind,
      ok: true,
      durationMs: Date.now() - start,
      summary: stdout.trim().split('\n').slice(-4).join(' | ').slice(0, 300),
    }
  } catch (err) {
    return {
      name,
      kind,
      ok: false,
      durationMs: Date.now() - start,
      error: (err.stderr || err.stdout || err.message || '').trim().slice(-1400),
    }
  }
}

const checks = [
  runStep('assistant-integration-9-scenarios', 'real+simulated', process.execPath, [
    '--test',
    'tests/assistant-integration.test.mjs',
  ], { SKYDIVE_TEST_DOCUMENTS: '1' }),
  runStep('document-runner-probe', 'real-execution', process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3'), [
    'desktop/documents/runner.py',
    '--probe',
  ]),
  runStep('doctor-cli', 'real-execution', process.execPath, [
    'tools/doctor.mjs',
    '--json',
  ]),
  runStep('packaging-manifest', 'real-execution', process.execPath, [
    '--test',
    'tests/packaging-manifest.test.mjs',
  ]),
]

const demoHtmlPath = join(ROOT, 'out', 'open-skydive.html')
checks.push({
  name: 'offline-demo-html',
  kind: 'static-artifact',
  ok: existsSync(demoHtmlPath) && statSync(demoHtmlPath).size > 100_000,
  durationMs: 0,
  summary: existsSync(demoHtmlPath)
    ? `out/open-skydive.html (${statSync(demoHtmlPath).size} bytes)`
    : 'out/open-skydive.html missing (run npm run build:demo)',
})

const allOk = checks.every((c) => c.ok)
const report = {
  ok: allOk,
  platform: process.platform,
  arch: process.arch,
  node: process.version,
  checks,
}

if (jsonMode) {
  console.log(JSON.stringify(report, null, 2))
} else {
  for (const c of checks) {
    console.log(`${c.ok ? 'PASS' : 'FAIL'} [${c.kind}] ${c.name} (${c.durationMs}ms)${c.ok ? '' : '\n  ' + c.error}`)
  }
  console.log(`\nOverall: ${allOk ? 'PASS' : 'FAIL'} (${checks.filter((c) => c.ok).length}/${checks.length})`)
}

if (!allOk) process.exitCode = 1
