import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, normalize } from 'node:path'
import { build } from 'esbuild'
import { manifest, root, stageApp } from '../tools/stage-app.mjs'
import { DEMO_ALLOWLIST, start as startDemo } from '../tools/demo.mjs'
import { macosInfoPlistStrings } from '../tools/build-installers.mjs'

function walkFiles(dir) {
  const out = []
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    if (entry.name === '__pycache__' || entry.name.endsWith('.pyc')) continue
    const rel = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walkFiles(rel))
    else out.push(normalize(rel))
  }
  return out.sort()
}

test('stageApp includes every runtime file across desktop, src, ui, document-runtime and isolated fixtures with zero omissions', () => {
  const target = process.platform + '-' + process.arch
  const staged = new Set(stageApp(target).map((p) => normalize(p)))

  const requiredDirs = ['desktop', 'src', 'ui', 'tools/document-runtime']
  for (const dir of requiredDirs) {
    for (const rel of walkFiles(dir)) {
      assert.ok(staged.has(rel), `Missing runtime file from stageApp manifest: ${rel}`)
    }
  }

  for (const fixture of ['schedule.html', 'studio.html', 'studio.js', 'quotes.html', 'decision.html', 'decision.js']) {
    const rel = normalize(join('tools/fixtures', fixture))
    assert.ok(staged.has(rel), `Missing runtime fixture from stageApp manifest: ${rel}`)
  }

  // Non-runtime paths must stay excluded from the distributable.
  for (const excluded of ['tests/stage-app.test.mjs', '.env', '.env.example', 'skills/open-skydive/SKILL.md']) {
    assert.equal(staged.has(normalize(excluded)), false, `Unexpected non-runtime file in stageApp: ${excluded}`)
  }
})

test('package.json matches the lockfile; document-runtime pins permissive licenses', () => {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'))

  assert.equal(lock.packages[''].version, pkg.version)
  assert.deepEqual(lock.packages[''].dependencies, pkg.dependencies)

  const docManifest = JSON.parse(readFileSync(join(root, 'tools/document-runtime/manifest.json'), 'utf8'))
  const reqLines = readFileSync(join(root, 'tools/document-runtime/requirements.txt'), 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))

  const allowedLicenses = new Set(['MIT', 'MIT-CMU', 'BSD-2-Clause', 'BSD-3-Clause', 'PSF-2.0', 'Apache-2.0'])
  const pinnedFromReq = new Map()
  for (const line of reqLines) {
    const match = /^([A-Za-z0-9_.-]+)==([A-Za-z0-9._-]+)$/.exec(line)
    assert.ok(match, `Unpinned requirement entry: ${line}`)
    pinnedFromReq.set(match[1], match[2])
  }

  for (const [name, meta] of Object.entries(docManifest.packages)) {
    assert.equal(pinnedFromReq.get(name), meta.version, `Version mismatch between manifest.json and requirements.txt for ${name}`)
    assert.ok(allowedLicenses.has(meta.license), `Unexpected license for optional document package ${name}: ${meta.license}`)
    assert.equal(meta.source, 'pypi')
  }
  assert.equal(pinnedFromReq.size, Object.keys(docManifest.packages).length)
})

test('staged app runs core modules cleanly without optional Python document runtime or optional system tools', () => {
  const target = process.platform + '-' + process.arch
  const temp = mkdtempSync(join(tmpdir(), 'skydive-staged-optional-'))
  try {
    const stagedApp = join(temp, 'app')
    const isolatedHome = join(temp, 'empty-home')
    stageApp(target, stagedApp)

    assert.ok(existsSync(join(stagedApp, 'desktop/documents/runner.py')))
    assert.ok(existsSync(join(stagedApp, 'tools/document-runtime/manifest.json')))
    assert.ok(existsSync(join(stagedApp, 'ui/companion-art/idle.svg')))
    assert.ok(existsSync(join(stagedApp, 'tools/fixtures/quotes.html')))

    const script = `
      import { inspectDocumentRuntime } from './desktop/document-tools.mjs'
      import { createCalendarSession } from './desktop/calendar-tools.mjs'
      import { selectIsolatedBackend } from './desktop/isolated-workflow.mjs'
      import { resolveModelEffort } from './desktop/model-effort.mjs'
      import { Session } from './src/session.mjs'

      const rt = await inspectDocumentRuntime({ home: process.env.SKYDIVE_TEST_DOC_HOME, env: { PATH: '' } })
      if (rt.installed !== false || rt.status !== 'not-installed') {
        throw Error('Expected not-installed document runtime, got: ' + JSON.stringify(rt))
      }
      const cal = createCalendarSession({ platform: 'linux' })
      const calStatus = await cal.request({ action: 'status' })
      if (calStatus.nativeAvailable !== false || calStatus.fallback !== 'ics') {
        throw Error('Expected ICS fallback when native calendar is unavailable: ' + JSON.stringify(calStatus))
      }
      const backend = selectIsolatedBackend(process.platform)
      if (!backend.backend) throw Error('Expected isolated backend selection')
      const effort = resolveModelEffort({ provider: 'openai', model: 'gpt-6.1-terra', requested: 'auto' })
      if (!effort || typeof effort.effective !== 'string') throw Error('Expected model effort resolution')
      const session = new Session({
        observe: async () => ({ width: 800, height: 600 }),
        act: async () => ({ ok: true }),
      })
      if (typeof session.stop !== 'function') throw Error('Expected core Session')
      console.log('STAGED_OPTIONAL_OK')
    `

    const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: stagedApp,
      encoding: 'utf8',
      env: {
        HOME: isolatedHome,
        USERPROFILE: isolatedHome,
        PATH: '',
        SKYDIVE_TEST_DOC_HOME: join(isolatedHome, 'doc-runtime'),
      },
    })
    assert.match(stdout, /STAGED_OPTIONAL_OK/)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

test('macOS Info.plist helper declares Calendar and Reminders usage descriptions alongside mic and screen capture', () => {
  const plist = macosInfoPlistStrings(manifest.version)
  for (const key of [
    'NSMicrophoneUsageDescription',
    'NSScreenCaptureUsageDescription',
    'NSCalendarsUsageDescription',
    'NSCalendarsFullAccessUsageDescription',
    'NSRemindersUsageDescription',
    'NSRemindersFullAccessUsageDescription',
  ]) {
    assert.equal(typeof plist[key], 'string', `Missing Info.plist key: ${key}`)
    assert.ok(plist[key].trim().length >= 16, `Info.plist description too short for ${key}`)
  }
})

test('tools/demo.mjs allowlist serves all browser-safe src/ui/companion-art files and blocks desktop/tools/dotfiles', async () => {
  const server = startDemo(0)
  await once(server, 'listening')
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    const allowedSamples = [
      ['/src/yield-policy.mjs', 'text/javascript'],
      ['/src/follow-up.mjs', 'text/javascript'],
      ['/src/instant-math.mjs', 'text/javascript'],
      ['/src/quick-actions.mjs', 'text/javascript'],
      ['/src/preference-intent.mjs', 'text/javascript'],
      ['/src/calendar-draft.mjs', 'text/javascript'],
      ['/src/screen-events.mjs', 'text/javascript'],
      ['/src/task-progress.mjs', 'text/javascript'],
      ['/ui/app-policy.mjs', 'text/javascript'],
      ['/ui/calendar-preview.mjs', 'text/javascript'],
      ['/ui/capsule.mjs', 'text/javascript'],
      ['/ui/capsule.css', 'text/css'],
      ['/ui/companion.mjs', 'text/javascript'],
      ['/ui/companion.css', 'text/css'],
      ['/ui/companion-art/manifest.json', 'application/json'],
      ['/ui/companion-art/default-skin.mjs', 'text/javascript'],
      ['/ui/companion-art/preview.html', 'text/html'],
      ['/ui/companion-art/preview.mjs', 'text/javascript'],
      ['/ui/companion-art/idle.svg', 'image/svg+xml'],
      ['/ui/document-tools.mjs', 'text/javascript'],
      ['/ui/model-effort.mjs', 'text/javascript'],
      ['/ui/one-shot-guide.mjs', 'text/javascript'],
      ['/ui/preferences.mjs', 'text/javascript'],
      ['/ui/progress-bubble.mjs', 'text/javascript'],
      ['/ui/quick-actions.mjs', 'text/javascript'],
      ['/ui/setup-journey.mjs', 'text/javascript'],
    ]

    for (const [pathname, expectedType] of allowedSamples) {
      assert.ok(DEMO_ALLOWLIST.test(pathname), `Expected DEMO_ALLOWLIST to match ${pathname}`)
      const res = await fetch(base + pathname)
      assert.equal(res.status, 200, `Expected 200 for ${pathname}`)
      assert.ok(res.headers.get('content-type')?.startsWith(expectedType), `Wrong content-type for ${pathname}`)
    }

    for (const blocked of ['/desktop/main.mjs', '/desktop/bridge.mjs', '/tools/stage-app.mjs', '/package.json', '/.env', '/ui/../package.json']) {
      const res = await fetch(base + blocked)
      assert.equal(res.status, 404, `Expected 404 for blocked path ${blocked}`)
    }
  } finally {
    server.closeAllConnections?.()
    server.close()
  }
})

test('all new UI and src browser modules bundle cleanly for browser targets without Node imports', async () => {
  const entryPoints = [
    'ui/app.mjs',
    'ui/app-policy.mjs',
    'ui/calendar-preview.mjs',
    'ui/capsule.mjs',
    'ui/companion.mjs',
    'ui/companion-art/preview.mjs',
    'ui/document-tools.mjs',
    'ui/model-effort.mjs',
    'ui/one-shot-guide.mjs',
    'ui/preferences.mjs',
    'ui/progress-bubble.mjs',
    'ui/quick-actions.mjs',
    'ui/setup-journey.mjs',
    'src/calendar-draft.mjs',
    'src/follow-up.mjs',
    'src/instant-math.mjs',
    'src/preference-intent.mjs',
    'src/quick-actions.mjs',
    'src/screen-events.mjs',
    'src/task-progress.mjs',
    'src/yield-policy.mjs',
  ]

  const result = await build({
    absWorkingDir: root,
    entryPoints,
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    write: false,
    outdir: 'out/check-browser-components',
    define: { 'window.sky': 'undefined' },
  })
  assert.equal(result.errors.length, 0)
  assert.equal(result.outputFiles.length, entryPoints.length)
})
