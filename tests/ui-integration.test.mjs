import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, readFileSync } from 'node:fs'
import { extname, join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { once } from 'node:events'
import { build } from 'esbuild'

const root = resolve(import.meta.dirname, '..')

function findChromium() {
  const candidates = [
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
  ].filter(Boolean)
  for (const p of candidates) {
    if (existsSync(p)) return p
  }
  return null
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
}

function startStaticUiServer() {
  return createServer((req, res) => {
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname
    if (pathname === '/favicon.ico') return res.writeHead(204).end()
    if (!pathname.startsWith('/ui/') && !pathname.startsWith('/src/')) {
      return res.writeHead(404).end('not found')
    }
    const target = resolve(root, '.' + pathname)
    if (!target.startsWith(root + sep) || !existsSync(target)) {
      return res.writeHead(404).end('not found')
    }
    res.writeHead(200, { 'content-type': MIME[extname(target)] || 'application/octet-stream' })
    res.end(readFileSync(target))
  })
}

test('pure browser build of ui/app.mjs and ui/style.css succeeds with zero node:* imports', async () => {
  const jsRes = await build({
    entryPoints: [join(root, 'ui', 'app.mjs')],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    write: false,
    target: 'es2022',
    define: { 'window.sky': 'undefined' },
  })
  const cssRes = await build({
    entryPoints: [join(root, 'ui', 'style.css')],
    bundle: true,
    write: false,
  })
  assert.ok(jsRes.outputFiles[0].text.length > 10000)
  assert.ok(cssRes.outputFiles[0].text.includes('.skydive-capsule-root'))
  assert.ok(cssRes.outputFiles[0].text.includes('.sd-companion'))
  assert.ok(cssRes.outputFiles[0].text.includes('.settingsTabs'))
})

test('ui/index.html, ui/app.mjs, and ui/language.mjs satisfy interfaces.md wiring contracts', () => {
  const html = readFileSync(join(root, 'ui', 'index.html'), 'utf8')
  const app = readFileSync(join(root, 'ui', 'app.mjs'), 'utf8')
  const langSrc = readFileSync(join(root, 'ui', 'language.mjs'), 'utf8')

  // 4 settings groups
  for (const tab of ['general', 'permissions', 'models', 'extensions']) {
    assert.match(html, new RegExp(`data-settings-tab="${tab}"`))
    assert.match(html, new RegExp(`data-settings-panel="${tab}"`))
  }
  // Key mount containers for 01-27
  for (const id of [
    'yieldNotice',
    'followUpBanner',
    'stallNotice',
    'progressHost',
    'privacyBanner',
    'privacyStatusBox',
    'appPolicyMount',
    'qaCapsuleMount',
    'qaFillCardMount',
    'qaPanelMount',
    'preferencesMount',
    'preferenceProposalHost',
    'capsuleHost',
    'companionRoot',
    'companionPreviewRoot',
    'oneShotGuideSlot',
    'micStatusHost',
    'documentToolsMount',
    'setupJourneyHost',
    'modelEffortMount',
    'macBackgroundBox',
    'isolatedWorkflowBox',
  ]) {
    assert.match(html, new RegExp(`id="${id}"`), `Missing DOM mount #${id}`)
  }

  // interfaces.md contract: mountModelEffort listen(channel, fn) adapter
  assert.match(app, /listen:\s*\(channel,\s*fn\)\s*=>/)
  // interfaces.md contract: mcpBridge IPC transport avoids 127.0.0.1:null
  assert.match(app, /next\.transport === 'ipc'/)
  // All new settings keys wired in configure()
  for (const key of [
    'autoResumeOnYield',
    'effort',
    'stateObserver',
    'observerLocalProvider',
    'observerLocalModel',
    'experimentalAlignmentMode',
  ]) {
    assert.match(app, new RegExp(`\\b${key}:`), `Missing setting key ${key} in configure call`)
  }
  // Trilingual coverage for new grouped settings labels
  assert.match(langSrc, /"常用": "General"/)
  assert.match(langSrc, /"General": "General"/)
  assert.match(langSrc, /"权限": "Permissions"/)
  assert.match(langSrc, /"Permissions": "Permisos"/)
  assert.match(langSrc, /"模型": "Models"/)
  assert.match(langSrc, /"Models": "Modelos"/)
  assert.match(langSrc, /"扩展": "Extensions"/)
  assert.match(langSrc, /"Extensions": "Extensiones"/)
})

const chromiumPath = findChromium()

test(
  'real Chromium offline practice: normal & compact windows, capsule toggle, settings tabs, keyboard, theme, quick actions, memory, privacy policy, Office & Calendar previews, and long strings',
  { skip: !chromiumPath ? 'No local Chromium binary found' : false },
  async () => {
    const { chromium } = await import('playwright-core')
    const standalonePath = join(root, 'out', 'open-skydive.html')
    execFileSync(process.execPath, ['tools/build-demo.mjs'], { cwd: root })
    const standaloneUrl = pathToFileURL(standalonePath).href

    const browser = await chromium.launch({ executablePath: chromiumPath })
    try {
      // 1. Desktop width (1120x820) interactive walkthrough in zh-CN
      const page = await browser.newPage({ viewport: { width: 1120, height: 820 }, locale: 'zh-CN' })
      const errors = []
      page.on('pageerror', (e) => errors.push(e.message))
      page.on('console', (m) => {
        if (m.type() === 'error') errors.push(m.text())
      })

      await page.goto(standaloneUrl + '?lang=zh-CN')
      await page.waitForSelector('body[data-ready=yes]', { timeout: 5000 })
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)

      // Offline practice demo still works
      await page.locator('#runDemo').click()
      await page.waitForFunction(() => document.querySelector('#feedback').dataset.phase === 'done', null, {
        timeout: 4000,
      })
      assert.equal(await page.locator('#title').inputValue(), 'Golden Hour')

      // Toggle full panel <-> capsule
      await page.locator('#studioCapsuleBtn').click()
      assert.equal(await page.evaluate(() => document.body.dataset.shellMode), 'capsule')
      assert.equal(await page.locator('#panel').isHidden(), true)
      assert.equal(await page.locator('.skydive-capsule-root').isVisible(), true)
      // Expand back to panel via capsule expand button
      await page.locator('.skydive-capsule-root .skydive-capsule-expand').click()
      assert.equal(await page.evaluate(() => document.body.dataset.shellMode), 'panel')
      assert.equal(await page.locator('#panel').isVisible(), true)

      // Quick Actions fill-in card (starter action with slot or manager)
      const qaChipCount = await page.locator('#qaCapsuleMount .qaChip').count()
      assert.ok(qaChipCount >= 1, 'Expected pinned quick action chips + manage chip')
      await page.locator('#qaCapsuleMount .qaChip').first().click()
      // Either opens fill card or fills/runs cleanly
      if (await page.locator('#qaFillCardMount .qaCard').isVisible()) {
        await page.keyboard.press('Escape')
        assert.equal(await page.locator('#qaFillCardMount .qaCard').isHidden(), true)
      }

      // Settings 4-tab keyboard navigation + Theme + Reduced motion
      await page.locator('#config').click()
      assert.equal(await page.locator('#settings').isVisible(), true)
      assert.equal(await page.locator('#tabGeneral').getAttribute('aria-selected'), 'true')

      // Theme & reduced motion
      await page.locator('#appearanceBox summary').click()
      await page.locator('#themeSelect').selectOption('dark')
      await page.locator('#reducedMotionToggle').check()
      assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'dark')
      assert.equal(await page.evaluate(() => document.documentElement.dataset.reducedMotion), 'true')

      // Keyboard ArrowRight through tabs: General -> Permissions -> Models -> Extensions
      await page.locator('#tabGeneral').focus()
      await page.keyboard.press('ArrowRight')
      assert.equal(await page.locator('#tabPermissions').getAttribute('aria-selected'), 'true')
      assert.equal(await page.locator('#settingsPanelPermissions').isVisible(), true)

      // Disabled / Excluded app policy interactive test
      assert.equal(await page.locator('#appPolicyMount .app-policy-root').isVisible(), true)
      assert.ok((await page.locator('#appPolicyMount').innerText()).includes('1Password'))
      await page.locator('#appPolicyMount input[data-field="search"]').fill('Notes')
      const addRuleBtn = page.locator('#appPolicyMount button[type="submit"]')
      if (await addRuleBtn.isEnabled()) {
        await addRuleBtn.click()
        await page.waitForFunction(() => document.querySelector('#appPolicyMount').innerText.includes('Notes'))
        await page.locator('#appPolicyMount button[data-action="undo"]').click()
      }

      // Models tab -> Model Effort widget mounted
      await page.locator('#tabPermissions').focus()
      await page.keyboard.press('ArrowRight')
      assert.equal(await page.locator('#tabModels').getAttribute('aria-selected'), 'true')
      assert.equal(await page.locator('#modelEffortMount').isVisible(), true)

      // Extensions tab -> Memory visibility & companion preview & docs
      await page.locator('#tabModels').focus()
      await page.keyboard.press('ArrowRight')
      assert.equal(await page.locator('#tabExtensions').getAttribute('aria-selected'), 'true')
      assert.equal(await page.locator('#preferencesMount .sd-prefs').isVisible(), true)
      await page.locator('#companionDrawer summary').click()
      assert.equal(await page.locator('#companionPreviewRoot').isVisible(), true)

      // Escape closes settings cleanly
      await page.keyboard.press('Escape')
      assert.equal(await page.locator('#settings').isHidden(), true)

      // Office Document Tools preview dialog
      await page.locator('#studioDocsBtn').click()
      await page.waitForSelector('#documentToolsDialog[open]', { timeout: 3000 })
      const runDocBtn = page.locator('#documentToolsDialog button', { hasText: /预览|运行|Run|Preview/ }).first()
      if (await runDocBtn.isVisible()) {
        await runDocBtn.click()
        await page.waitForFunction(() => {
          const dlg = document.querySelector('#documentToolsDialog')
          return dlg && (dlg.innerText.includes('Summary!A1:C3') || dlg.innerText.includes('3,920'))
        })
      }
      await page.locator('#documentToolsDialog button', { hasText: /关闭|Close/ }).first().click()
      await page.locator('#documentToolsDialog').waitFor({ state: 'detached', timeout: 3000 })

      // Calendar draft preview dialog
      await page.locator('#studioCalendarBtn').click()
      await page.waitForSelector('dialog[open]', { timeout: 3000 })
      await page.locator('dialog[open] button[data-action="toggle-ics"]').click()
      await page.waitForFunction(() => document.querySelector('dialog[open]')?.innerText.includes('BEGIN:VCALENDAR'))
      await page.keyboard.press('Escape')
      await page.locator('dialog[open]').waitFor({ state: 'detached', timeout: 3000 })

      // One-shot guide toggle
      await page.locator('#studioGuideBtn').click()
      assert.equal(await page.locator('#oneShotGuideSlot').isVisible(), true)
      await page.keyboard.press('Escape')
      assert.equal(await page.locator('#oneShotGuideSlot').isHidden(), true)

      assert.deepEqual(errors, [], 'Unexpected console/page errors: ' + errors.join('; '))
      await page.close()

      // 2. Compact viewport (390x844) + Spanish long strings (es-419)
      const compact = await browser.newPage({ viewport: { width: 390, height: 844 }, locale: 'es-419' })
      const compactErrors = []
      compact.on('pageerror', (e) => compactErrors.push(e.message))
      compact.on('console', (m) => {
        if (m.type() === 'error') compactErrors.push(m.text())
      })
      await compact.goto(standaloneUrl + '?lang=es-419')
      await compact.waitForSelector('html[lang="es-419"] body[data-ready=yes]', { timeout: 5000 })
      assert.equal(await compact.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
      await compact.locator('#config').click()
      assert.equal(await compact.locator('#tabPermissions').innerText(), 'Permisos')
      assert.equal(await compact.locator('#tabExtensions').innerText(), 'Extensiones')
      assert.equal(await compact.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
      await compact.keyboard.press('Escape')
      await compact.locator('#studioCapsuleBtn').click()
      assert.equal(await compact.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
      assert.deepEqual(compactErrors, [])
      await compact.close()
    } finally {
      await browser.close()
    }
  },
)

test(
  'real Chromium host-IPC simulation: yield countdown, voice follow-up revision, privacy pause, IPC MCP bridge, model effort channel, memory proposal, and isolated workflow evidence',
  { skip: !chromiumPath ? 'No local Chromium binary found' : false },
  async () => {
    const { chromium } = await import('playwright-core')
    const server = startStaticUiServer()
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const origin = `http://127.0.0.1:${server.address().port}`
    const browser = await chromium.launch({ executablePath: chromiumPath })
    try {
      const page = await browser.newPage({ viewport: { width: 1120, height: 820 }, locale: 'zh-CN' })
      const errors = []
      page.on('pageerror', (e) => errors.push(e.message))
      page.on('console', (m) => {
        if (m.type() === 'error') errors.push(m.text())
      })

      await page.addInitScript(() => {
        const listeners = new Set()
        const calls = []
        window.__calls = calls
        window.__emit = (op, data) => {
          for (const fn of [...listeners]) fn(op, data)
        }
        window.sky = {
          call: async (op, data) => {
            calls.push({ op, data })
            if (op === 'boot') {
              return {
                platform: 'darwin',
                voice: true,
                speechPack: 'zh-en',
                speechLanguage: 'zh',
                speechPacks: [{ id: 'zh-en', installed: true, languages: ['zh', 'en'] }],
                connection: { source: 'none', saved: false, provider: 'openai', locked: false },
                settings: { mode: 'local', desktop: false, speed: 'normal', guide: false },
                displays: [{ id: '1', primary: true, bounds: { width: 1440, height: 900 } }],
                mcpBridge: {
                  enabled: true,
                  mode: 'auto',
                  transport: 'ipc',
                  port: null,
                  endpoint: '/tmp/open-skydive.sock',
                  sessionId: 'sess-1',
                },
                privacy: {
                  paused: false,
                  reason: null,
                  revision: 2,
                  scope: { noticeZh: '已排除敏感应用窗口。', noticeEn: 'Excluded sensitive app windows.' },
                },
                appPolicy: {
                  snapshot: { revision: 2, rules: [], corrupted: false, canUndo: false },
                },
                quickActions: [
                  { id: 'qa-1', name: '翻译选区', pinned: true, template: '翻译：{{text}}', autoRun: true },
                ],
                capsule: { mode: 'panel', displayId: '1', edge: 'bottom', popoverDirection: 'up', preferences: { theme: 'auto', size: 'standard', reducedMotion: false } },
                companion: { enabled: false, theme: 'system', size: 'md', clickThrough: false },
                macBackground: { supported: true, verifiedControls: ['AXPress'] },
                isolatedWorkflow: { supported: true },
                modelEffort: {
                  supported: true,
                  options: ['auto', 'low', 'medium', 'high'],
                  requested: 'auto',
                  effective: 'low',
                  complexity: 'simple',
                  local: false,
                  model: 'gpt-5',
                },
                updater: { currentVersion: '0.6.5', phase: 'idle', autoCheck: true },
              }
            }
            if (op === 'appPolicyState') return { snapshot: { revision: 2, rules: [], corrupted: false, canUndo: false } }
            if (op === 'appPolicyApps') return [{ stableKey: 'mac:com.bank', platform: 'darwin', displayName: 'BankApp', bundleId: 'com.bank' }]
            if (op === 'preferences') return { global: ['保持简洁'], apps: {}, activeApp: 'Notes', canUndo: false, skipOnce: false, binding: { app: 'Notes', notes: [], globalNotes: ['保持简洁'], recipient: 'OpenAI' } }
            if (op === 'listUpdateSources') return [{ id: 'github', label: 'GitHub', active: true }]
            if (op === 'getModelEffortState') return { supported: true, options: ['auto', 'low', 'medium', 'high'], requested: 'auto', effective: 'low', complexity: 'simple', model: 'gpt-5' }
            if (op === 'setModelEffort') return { supported: true, options: ['auto', 'low', 'medium', 'high'], requested: data.requested, effective: data.requested, complexity: 'complex', model: 'gpt-5' }
            if (op === 'documentTools') return { runtime: { available: true, enabled: true }, files: [], preview: null }
            if (op === 'diagnosticsRedacted') return { summary: 'redacted-ok-v0.6.5' }
            return { ok: true }
          },
          audio: () => {},
          reply: () => {},
          listen: (fn) => {
            listeners.add(fn)
            return () => listeners.delete(fn)
          },
        }
      })

      await page.goto(origin + '/ui/index.html?lang=zh-CN')
      await page.waitForSelector('body[data-ready=yes]', { timeout: 5000 })

      // Close launch welcome to interact with main dock
      await page.locator('#launchPractice').click()

      // Open the existing isolated runner from the canvas without starting a run.
      await page.locator('#openIsolatedPractice').click()
      const limit = page.locator('#isolatedActionLimit')
      assert.equal(await limit.inputValue(), '3')
      assert.ok(await limit.isVisible())
      await limit.selectOption('4')
      await page.locator('#startIsolatedAgenda').click()
      assert.deepEqual(await page.evaluate(() => window.__calls
        .filter(c => c.op === 'isolatedWorkflow' && c.data?.action === 'start').map(c => c.data)), [
        { action: 'start', workflow: 'agenda', actionLimit: 4 },
      ])

      // 1. Yield countdown (01)
      await page.evaluate(() => {
        window.__emit('yieldState', {
          status: 'countdown',
          yieldId: 'y-42',
          reason: 'pointer-moved',
          remainingMs: 3000,
          canCancel: true,
        })
      })
      assert.equal(await page.locator('#yieldNotice').isVisible(), true)
      await page.locator('#yieldNotice button').first().click()
      assert.ok(
        await page.evaluate(() => window.__calls.some((c) => c.op === 'yieldCancel' && c.data?.yieldId === 'y-42')),
      )

      // 2. Voice follow-up manual revision (02)
      await page.evaluate(() => {
        window.__emit('state', {
          phase: 'paused',
          text: '已暂停，等待确认',
          runningTaskTitle: '发送周报草稿',
          canRevise: true,
        })
        window.__emit('followUpManual', {
          runningTaskTitle: '发送周报草稿',
          canRevise: true,
          reason: 'timeout',
        })
      })
      assert.equal(await page.locator('#feedback').getAttribute('data-running-goal'), '发送周报草稿')
      assert.equal(await page.locator('#followUpBanner').isVisible(), true)
      await page.locator('#revise').click()
      assert.equal(await page.locator('#prompt').inputValue(), '改口：')

      // 3. Privacy pause banner (04) — never leaks excluded title
      await page.evaluate(() => {
        window.__emit('privacyState', {
          paused: true,
          reason: '检测到受保护窗口处于共享区域',
          revision: 3,
          scope: { noticeZh: '已排除敏感应用窗口。' },
        })
      })
      assert.equal(await page.locator('#privacyBanner').isVisible(), true)
      assert.ok((await page.locator('#privacyBanner').innerText()).includes('共享已暂停'))

      // 4. Voice memory proposal confirmation (08)
      await page.evaluate(() => {
        window.__emit('preferenceProposal', {
          id: 'prop-1',
          action: 'remember',
          scope: 'global',
          note: '周报一律用要点列表',
          requiresConfirmation: true,
          message: '是否记住这条偏好？',
        })
      })
      assert.equal(await page.locator('#preferenceProposalHost').isVisible(), true)
      assert.equal(
        await page.locator('#preferenceProposalHost [data-role="proposal-input"]').inputValue(),
        '周报一律用要点列表',
      )

      // 5. Isolated workflow result with outcome=verified & isolation=lost (06)
      await page.evaluate(() => {
        window.__emit('state', {
          phase: 'done',
          kind: 'isolated-workflow',
          text: '隔离工作流结束',
          isolatedResult: {
            outcome: 'verified',
            isolation: 'lost',
            category: 'focus-stolen',
            reason: 'foreground-changed',
          },
        })
      })
      const bgResultText = await page.locator('#backgroundResultCard').innerText()
      assert.ok(bgResultText.includes('verified'))
      assert.ok(bgResultText.includes('lost'))
      assert.ok(bgResultText.includes('失去前台焦点隔离'))

      // 6. MCP bridge IPC transport displays endpoint & never 127.0.0.1:null (25)
      await page.locator('#config').click()
      await page.locator('#tabExtensions').click()
      const mcpText = await page.locator('#mcpBridgeNote').innerText()
      assert.ok(mcpText.includes('/tmp/open-skydive.sock'), 'Expected IPC endpoint in mcpBridgeNote, got: ' + mcpText)
      assert.equal(mcpText.includes('127.0.0.1:null'), false)

      // 7. Model effort channel adapter (27)
      await page.locator('#tabModels').click()
      await page.evaluate(() => {
        window.__emit('modelEffortChanged', {
          supported: true,
          options: ['auto', 'low', 'medium', 'high'],
          requested: 'high',
          effective: 'high',
          complexity: 'complex',
          model: 'gpt-5',
        })
      })
      assert.ok((await page.locator('#modelEffortMount').innerText()).includes('高'))

      // 8. Redacted diagnostics preview (24)
      await page.locator('#tabGeneral').click()
      await page.locator('#previewDiagnosticsBtn').click()
      await page.waitForFunction(() => document.querySelector('#diagnosticsSummary')?.innerText.includes('redacted-ok-v0.6.5'))

      // 9. Voice readiness status (13)
      await page.keyboard.press('Escape')
      await page.evaluate(() => {
        window.__emit('voiceReadiness', {
          state: 'stalled',
          ready: false,
          reason: 'bluetooth-warming',
          label: 'AirPods',
        })
      })
      assert.equal(await page.locator('#micStatusHost').isVisible(), true)
      assert.ok((await page.locator('#micStatusHost').innerText()).includes('AirPods'))

      assert.deepEqual(errors, [], 'Unexpected console/page errors: ' + errors.join('; '))
      await page.close()
    } finally {
      await browser.close()
      server.close()
    }
  },
)
