import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { GuidedWalkthrough } from '../desktop/walkthrough.mjs'
import assert from 'node:assert/strict'
import { MAC_SETTINGS_URLS, runDoctor } from '../desktop/doctor.mjs'
import { SPEECH_PACKS } from '../desktop/speech-packs.mjs'
import { openPractice } from './launch-practice.mjs'

// Exercise the renderer through the same IPC events as Electron. Stub media
// before navigation so this check never asks for a microphone or screen.
export async function checkIncrementalUI(browser, origin, lang) {
  const doctorReport = await runDoctor({
    platform: 'darwin',
    nodeVersion: '22.14.0',
    env: { PATH: '/usr/bin' },
    config: null,
    systemPreferences: {
      isTrustedAccessibilityClient: () => false,
      getMediaAccessStatus: (kind) => (kind === 'screen' ? 'granted' : 'denied'),
    },
    exec: async () => ({ stdout: 'List of available languages:\neng\n' }),
    checkVoice: () => false,
  })
  const page = await browser.newPage()
  page.setDefaultTimeout(5000)
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.route('**/ui/media.mjs', (route) =>
    route.fulfill({
      contentType: 'text/javascript',
      body: `
        export async function listMicrophones() {
          const devices = (await navigator.mediaDevices?.enumerateDevices?.()) || []
          const seen = new Set()
          const out = []
          for (const d of devices) {
            if (!d || d.kind !== 'audioinput') continue
            const id = typeof d.deviceId === 'string' ? d.deviceId.trim() : ''
            if (!id || id === 'default' || seen.has(id)) continue
            seen.add(id)
            out.push({ deviceId: id, label: typeof d.label === 'string' ? d.label.trim() : '' })
          }
          return out
        }
        let mockMicRun = 0
        export async function openMic(rate, options = {}) {
          const run = ++mockMicRun
          if (options.onSamples) {
            if (window.denyMic) throw new DOMException('Denied', 'NotAllowedError')
            options.onSamples(window.silentMic ? [0, 0] : [0, -0.25])
            return true
          }
          window.micOpens ??= []
          const deviceId = typeof options?.deviceId === 'string' ? options.deviceId : ''
          window.micOpens.push({ rate, deviceId })
          if (window.mockMicFallback && deviceId) {
            options.onFallback?.(deviceId, Object.assign(new Error('gone'), { name: 'OverconstrainedError' }))
          }
          if (window.mockOpenMicGate) {
            await window.mockOpenMicGate
            if (run !== mockMicRun) return
          }
          return true
        }
        export function endMic() { mockMicRun++; window.micStops = (window.micStops || 0) + 1 }
        export function watchMicrophones(onChange) {
          const handler = () => void listMicrophones().then((list) => onChange?.(list))
          navigator.mediaDevices?.addEventListener?.('devicechange', handler)
          return () => navigator.mediaDevices?.removeEventListener?.('devicechange', handler)
        }
        export function mountMicStatus(root) {
          return { update() {}, dispose() { if (root) root.textContent = '' } }
        }
      `,
    }),
  )
  const speechPacks = Object.values(SPEECH_PACKS).map(({ id, languages }) => ({ id, languages }))
  await page.addInitScript(({ doctorReport, speechPacks }) => {
    const fresh = new URLSearchParams(location.search).has('fresh')
    const deviceChangeListeners = []
    window.mockMediaDevices = [
      { kind: 'audioinput', deviceId: 'default', label: 'Default - Built-in Mic' },
      { kind: 'audioinput', deviceId: 'usb-1', label: 'USB Studio Microphone (Very Long Hardware Descriptor 0x1234)' },
      { kind: 'audioinput', deviceId: 'mic-2', label: '' },
      { kind: 'audioinput', deviceId: 'xss-mic', label: '<img src=x onerror=alert(1)>' },
      { kind: 'audiooutput', deviceId: 'spk-1', label: 'Speakers' },
      { kind: 'videoinput', deviceId: 'cam-1', label: 'Camera' },
    ]
    window.dispatchDeviceChange = () => {
      for (const fn of deviceChangeListeners) fn()
    }
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        enumerateDevices: async () => window.mockMediaDevices,
        addEventListener(type, fn) {
          if (type === 'devicechange') deviceChangeListeners.push(fn)
        },
        removeEventListener(type, fn) {
          const idx = deviceChangeListeners.indexOf(fn)
          if (idx >= 0) deviceChangeListeners.splice(idx, 1)
        },
      },
    })
    const empty = {
      platform: 'darwin',
      macOnboarding: location.search.includes('mac-start'),
      settings: { mode: 'local', desktop: false, speed: 'normal' },
      connection: { source: 'default', canPersist: true },
      canInstallVoice: true,
      speechPacks,
      defaultVisionSlot: null,
    }
    const routes = {
      deepseek: { model: 'deepseek-flash', endpoint: 'https://vision.invalid' },
      chat: { model: 'local-vision', endpoint: 'http://127.0.0.1:8080', local: true },
    }
    window.calls = []
    window.openedSettings = []
    let doctorLoads = 0
    const installedPacks = { 'zh-en': !fresh, multilingual: false, qwen3: false }
    let speechPack = 'zh-en'
    let speechLanguage = location.search.includes('lang=en') ? 'en' : 'zh'
    const speechSnapshot = () => {
      const pack = speechPacks.find(({ id }) => id === speechPack)
      const effectivePack = pack.languages.includes(speechLanguage) ? speechPack : 'multilingual'
      return {
        voice: installedPacks[effectivePack],
        speechPack: effectivePack,
        speechLanguage,
        speechPacks: speechPacks.map((item) => ({ ...item, installed: installedPacks[item.id] })),
      }
    }
    window.sky = {
      audio(samples, id) {
        window.testAudioId = id
      },
      listen(callback) {
        window.receive = callback
      },
      reply(id, value) {
        window.lastReply = { id, value }
      },
      async call(op, data) {
        window.calls.push(op)
        if (op === 'boot' && fresh) return { ...empty, ...speechSnapshot() }
        if (op === 'exit') return window.receive('configured', empty.settings)
        if (op === 'importVoice') {
          if (window.importError) return { error: window.importError }
          if (!window.importResult) return { canceled: true }
          installedPacks[data.pack] = true
          return { ...window.importResult, ...speechSnapshot() }
        }
        if (op === 'installVoice') {
          if (!window.holdDownload) {
            installedPacks[data.pack] = true
            return speechSnapshot()
          }
          window.downloadMode = data.mode
          return new Promise((resolve) => { window.finishDownload = resolve })
        }
        if (op === 'testMic') return (window.testingMic = data)
        if (op === 'voiceTest') {
          if (!data.stop && window.micBusy) return false
          window.phraseId = data.stop ? null : data.id
          return true
        }
        if (op === 'permissions') return window.macPermissions ?? { accessibility: false, screen: true, canRevealApp: true, canReauthorize: true }
        if (op === 'macRequestPermission' || op === 'macReauthorize') {
          window.macRequests ??= []
          window.macRequests.push([op, data.kind])
          return op === 'macRequestPermission'
        }
        if (op === 'doctor') {
          doctorLoads++
          if (doctorLoads > 1) {
            return {
              ok: false,
              platform: 'darwin',
              checks: [
                { id: 'blank', label: 'Unsupported', status: 'warn', detail: 'n/a', fix: '   ' },
                {
                  id: 'escaped',
                  label: 'Safety Check',
                  status: 'missing',
                  detail: 'missing',
                  fix: '<img src=x onerror=alert(1)>',
                },
              ],
            }
          }
          return doctorReport
        }
        if (op === 'openSettings') {
          window.openedSettings.push(data)
          return true
        }
        if (op === 'workflowList') {
          window.mockWorkflows ??= []
          return window.mockWorkflows.slice()
        }
        if (op === 'workflowLastDraft') {
          return window.mockWorkflowDraft ?? null
        }
        if (op === 'workflowSave') {
          window.mockWorkflows ??= []
          if (JSON.stringify(data).includes('sk-')) return { error: '检测到凭据、令牌或原始截图数据，已拒绝保存或导出' }
          const saved = { ...data, id: data.id || 'wf-1', updatedAt: new Date().toISOString() }
          const idx = window.mockWorkflows.findIndex((w) => w.id === saved.id)
          if (idx >= 0) window.mockWorkflows[idx] = saved
          else window.mockWorkflows.unshift(saved)
          window.receive('workflowsChanged', window.mockWorkflows.slice())
          return saved
        }
        if (op === 'workflowDelete') {
          window.mockWorkflows = (window.mockWorkflows ?? []).filter((w) => w.id !== data)
          window.receive('workflowsChanged', window.mockWorkflows.slice())
          return { removed: true, workflows: window.mockWorkflows.slice() }
        }
        if (op === 'workflowExport') {
          return JSON.stringify({ format: 'open-skydive-workflows', version: 1, workflows: window.mockWorkflows ?? [] }, null, 2)
        }
        if (op === 'workflowImport') {
          const raw = typeof data === 'string' ? data : data?.json || ''
          if (raw.includes('__proto__') || raw.includes('sk-')) {
            return { error: '检测到非法字段名或敏感凭据，已拒绝导入' }
          }
          const parsed = JSON.parse(raw)
          window.mockWorkflows = parsed.workflows || []
          window.receive('workflowsChanged', window.mockWorkflows.slice())
          return { imported: window.mockWorkflows, workflows: window.mockWorkflows.slice() }
        }
        if (op === 'workflowRun') {
          window.workflowRuns ??= []
          window.workflowRuns.push(data)
          return { status: 'started', workflow: (window.mockWorkflows ?? [])[0] || { id: data.id }, voice: data.voice === true }
        }
        if (op === 'workflowDisambiguate') {
          window.workflowDisambigs ??= []
          window.workflowDisambigs.push(data)
          return { ok: true }
        }
        if (op === 'workflowCancelPending') {
          return { ok: true }
        }
        if (op === 'boot' && location.search.includes('qwen-lock'))
          return { ...empty, qwenConnection: { source: 'locked', canPersist: true } }
        if (op === 'boot' && location.search.includes('locked'))
          return { ...empty, standby: true, connection: { source: 'locked' } }
        if (op === 'unlockConnection')
          return { ...empty, chat: routes.chat, defaultVisionSlot: 'chat', connection: { source: 'saved' } }
        if (op === 'boot')
          return {
            ...empty,
            voice: true,
            vision: true,
            defaultVisionSlot: 'deepseek',
            endpoint: 'https://planner.invalid',
            model: 'deepseek-v4.1-flash',
            textOnly: true,
            alternate: { model: 'deepseek-reasoner', textOnly: true },
            ...routes,
            goalVerifier: { name: 'Valen', endpoint: 'https://verifier.invalid' },
            standby: location.search.includes('standby'),
            axTree: { supported: true, disabledByEnv: false, trusted: false },
            platform: location.search.includes('wayland') ? 'linux' : 'darwin',
            hotkey: location.search.includes('wayland') ? 'Control+Shift+Space' : 'Control+Space',
            linuxSession: location.search.includes('wayland')
              ? { wayland: true, emergencyStop: false, portalDisabled: false }
              : null,
            globalPtt: location.search.includes('wayland')
              ? {
                  supported: false,
                  degraded: true,
                  backend: 'wayland-degraded',
                  reason: 'wayland-no-key-state',
                  enabled: false,
                  accelerator: 'CommandOrControl+Shift+Space',
                  active: false,
                  state: 'idle',
                  fallbackModes: ['ptt', 'toggle'],
                }
              : {
                  supported: true,
                  degraded: false,
                  backend: 'macos-hid',
                  reason: 'ready',
                  enabled: false,
                  accelerator: 'CommandOrControl+Shift+Space',
                  active: false,
                  state: 'idle',
                  fallbackModes: ['ptt', 'toggle'],
                },
            shortcuts: {
              globalPttEnabled: false,
              values: {
                globalPtt: 'CommandOrControl+Shift+Space',
                voiceToggle: 'Alt+Space',
                emergencyStop: 'Alt+Shift+X',
                controlNumbers: 'CommandOrControl+Shift+G',
              },
              defaults: {
                globalPtt: 'CommandOrControl+Shift+Space',
                voiceToggle: 'Alt+Space',
                emergencyStop: 'Alt+Shift+X',
                controlNumbers: 'CommandOrControl+Shift+G',
              },
              registered: {
                globalPtt: '',
                voiceToggle: 'Alt+Space',
                emergencyStop: 'Alt+Shift+X',
                controlNumbers: '',
              },
              conflicts: { globalPtt: false, voiceToggle: false, emergencyStop: false, controlNumbers: false },
              visibleSlots: ['globalPtt', 'voiceToggle', 'emergencyStop'],
              controlNumbersSupported: false,
              globalPttSupported: !location.search.includes('wayland'),
              globalPttDegraded: location.search.includes('wayland'),
              globalPttReason: location.search.includes('wayland') ? 'wayland-no-key-state' : 'ready',
            },
            controlNumbers: false,
            shortcutConflicts: location.search.includes('shortcut-conflict')
              ? { toggle: true, voice: false, globalPtt: false, emergencyStop: false }
              : { toggle: false, voice: false, globalPtt: false, emergencyStop: false },
            tray: {
              trayEnabled: false,
              openAtLogin: false,
              listenOnReveal: false,
              openAtLoginSupported: !location.search.includes('no-login-item'),
              hidden: false,
              startedHidden: false,
              trayActive: false,
            },
            geminiLive: {
              configured: true,
              model: 'gemini-live-1',
              endpoint: 'https://generativelanguage.googleapis.com',
            },
            ...(location.search.includes('qwen-mic')
              ? { qwenLive: { configured: true, inputMode: 'microphone', modes: ['microphone'], model: 'qwen', endpoint: 'mock' } }
              : {}),
            ...(location.search.includes('no-openai-realtime')
              ? {}
              : {
                  openaiRealtime: {
                    configured: true,
                    model: 'gpt-realtime',
                    voice: 'alloy',
                    endpoint: 'https://api.openai.com',
                  },
                }),
          }
        if (op === 'setTrayPreferences') {
          window.trayPrefs ??= []
          window.trayPrefs.push(data)
          const supported = !location.search.includes('no-login-item')
          const current = (window.lastTrayState = {
            trayEnabled: false,
            openAtLogin: false,
            listenOnReveal: false,
            openAtLoginSupported: supported,
            hidden: false,
            startedHidden: false,
            trayActive: false,
            ...(window.lastTrayState || {}),
            ...data,
          })
          if (!supported) current.openAtLogin = false
          if (current.openAtLogin) current.trayEnabled = true
          if (!current.trayEnabled) current.openAtLogin = false
          current.trayActive = current.trayEnabled
          return current
        }
        if (op === 'setShortcuts' || op === 'resetShortcuts') {
          window.shortcutCalls ??= []
          window.shortcutCalls.push({ op, data })
          const wayland = location.search.includes('wayland')
          const defaults = {
            globalPtt: 'CommandOrControl+Shift+Space',
            voiceToggle: 'Alt+Space',
            emergencyStop: 'Alt+Shift+X',
            controlNumbers: 'CommandOrControl+Shift+G',
          }
          const prev = (window.lastShortcutsState ??= {
            globalPttEnabled: false,
            values: { ...defaults },
            defaults: { ...defaults },
            registered: {
              globalPtt: '',
              voiceToggle: defaults.voiceToggle,
              emergencyStop: defaults.emergencyStop,
              controlNumbers: '',
            },
            conflicts: { globalPtt: false, voiceToggle: false, emergencyStop: false, controlNumbers: false },
            visibleSlots: ['globalPtt', 'voiceToggle', 'emergencyStop'],
            controlNumbersSupported: false,
            globalPttSupported: !wayland,
            globalPttDegraded: wayland,
            globalPttReason: wayland ? 'wayland-no-key-state' : 'ready',
          })
          if (op === 'resetShortcuts') {
            prev.globalPttEnabled = false
            prev.values = { ...defaults }
          } else {
            if (typeof data?.globalPttEnabled === 'boolean') prev.globalPttEnabled = !wayland && data.globalPttEnabled
            if (data?.shortcuts && typeof data.shortcuts === 'object') {
              prev.values = { ...prev.values, ...data.shortcuts }
            }
          }
          prev.registered = {
            globalPtt: prev.globalPttEnabled ? prev.values.globalPtt : '',
            voiceToggle: prev.values.voiceToggle,
            emergencyStop: prev.values.emergencyStop,
            controlNumbers: '',
          }
          return {
            ok: true,
            status: { ...prev, values: { ...prev.values }, registered: { ...prev.registered } },
            globalPtt: {
              supported: !wayland,
              degraded: wayland,
              backend: wayland ? 'wayland-degraded' : 'macos-hid',
              reason: wayland ? 'wayland-no-key-state' : 'ready',
              enabled: prev.globalPttEnabled,
              accelerator: prev.values.globalPtt,
              active: false,
              state: 'idle',
              fallbackModes: ['ptt', 'toggle'],
            },
            hotkey: wayland ? 'Control+Shift+Space' : 'Control+Space',
            voiceHotkey: prev.registered.voiceToggle,
            shortcutConflicts: { toggle: false, voice: false, globalPtt: false, emergencyStop: false },
          }
        }
        if (op === 'setShortcutRecording') {
          window.shortcutRecordingCalls ??= []
          window.shortcutRecordingCalls.push(data)
          return Boolean(data)
        }
        if (op === 'globalPttEvent') {
          window.globalPttEvents ??= []
          window.globalPttEvents.push(data)
          return true
        }
          if (op === 'discoverLocalModels') {
            return {
              services: [
                { provider: 'ollama', endpoint: 'http://127.0.0.1:11434', baseUrl: 'http://127.0.0.1:11434/v1', status: 'unavailable', models: [] },
                { provider: 'lmstudio', endpoint: 'http://127.0.0.1:1234', baseUrl: 'http://127.0.0.1:1234/v1', status: 'unavailable', models: [] },
              ],
            }
          }
          if (op === 'codexStatus') {
            window.codexStatusCalls = (window.codexStatusCalls || 0) + 1
            return window.mockCodexStatus || {
              ok: false,
              code: 'codexMissing',
              installed: false,
              cliVersion: '',
              isolated: false,
              loggedIn: false,
              models: [],
              defaultModel: '',
              asset: {
                target: 'darwin-arm64',
                source: 'https://github.com/openai/codex/releases',
                tag: 'rust-v0.179.0',
                file: 'codex-aarch64-apple-darwin.tar.gz',
                bytes: 119935290,
                sha256: '284f2bc9c57035c21502ccbec64ffee0f3b10f869f84c639b2cfaf636c9bfb60',
                archiveType: 'tar.gz',
                binaryName: 'codex',
              },
            }
          }
          if (op === 'codexPrepare') {
            window.codexSources ??= []
            window.codexSources.push(data)
            window.receive('codexProgress', { phase: 'downloading', received: 60000000, total: 119935290, percent: 50, source: 'GitHub' })
            if (window.mockCodexPrepareOutcome) return window.mockCodexPrepareOutcome
            return { ok: true, version: '0.179.0', source: 'GitHub', tag: 'rust-v0.179.0' }
          }
          if (op === 'codexCancelPrepare') {
            window.codexCancelPrepares = (window.codexCancelPrepares || 0) + 1
            return true
          }
          if (op === 'codexLogin') {
            return window.mockCodexLoginOutcome || { ok: true, code: 'ready', loggedIn: true, accountType: 'chatgpt', planType: 'plus' }
          }
          if (op === 'codexCancelLogin') {
            window.codexCancelLogins = (window.codexCancelLogins || 0) + 1
            return true
          }
          if (op === 'testQwenConnection') return 'ok'
          if (op === 'testConnection') {
            window.testedConnections = window.testedConnections || []
            window.testedConnections.push(data)
            return 'vision'
          }
          if (op === 'saveConnection') {
          window.saved = { provider: data.provider, persist: data.persist }
          return {
            ...empty,
            ...(data.provider === 'openai'
              ? { vision: true, model: data.model, endpoint: 'https://api.openai.com', defaultVisionSlot: 'primary' }
              : { [data.provider]: routes[data.provider], defaultVisionSlot: data.provider }),
            connection: { source: data.persist ? 'saved' : 'session' },
          }
        }
        if (op === 'configure') {
          if (location.search.includes('setup-error')) throw Error('Setup failed')
          if (window.mockConfigureDelayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, window.mockConfigureDelayMs))
          }
          if (window.mockTrialPermDeny && data?.desktop && !data?.dryRun) {
            throw Error('请在“隐私与安全性 → 辅助功能”中授权当前应用，然后重试')
          }
          window.applied = data
          window.configuredHistory ??= []
          window.configuredHistory.push(data)
          window.receive('configured', data)
        }
        if (op === 'submit') {
          window.submittedCommands ??= []
          window.submittedCommands.push(data)
          if (window.trialSession) {
            window.trialSession.submit(data)
            return
          }
          if (window.applied?.dryRun) {
            window.receive('state', {
              phase: 'done',
              dryRun: true,
              executed: false,
              text: '预演完成（未执行真实输入）：' + data,
            })
          }
        }
        if (op === 'trialRunScroll') {
          window.trialScrolls ??= []
          window.trialScrolls.push(data)
          if (window.mockTrialScrollMode === 'outside') {
            throw Error('目标窗口已移动到其他显示器或共享区域外，已退出桌面控制，请重新选择屏幕')
          }
          if (window.mockTrialScrollMode === 'no_change') {
            return {
              ok: false,
              executed: true,
              dryRun: false,
              observedChange: false,
              reason: 'no_visible_change',
              message: '未观察到目标窗口发生可见滚动，请确认所选窗口处于可滚动位置后重试',
            }
          }
          if (window.mockTrialScrollMode === 'slow') await new Promise((resolve) => setTimeout(resolve, 180))
          const scroll = data.undo ? window.trialScrolls.at(-2) : data
          const dy = scroll.direction === 'up' ? -scroll.distance : scroll.distance
          return {
            ok: true,
            executed: true,
            dryRun: false,
            observedChange: true,
            targetName: 'Browser',
            dy: data.undo ? -dy : dy,
          }
        }
        if (op === 'layout') {
          window.layouts ??= []
          window.layouts.push(data)
        }
        if (op === 'review') {
          window.reviewed ??= []
          window.reviewed.push(data)
          window.trialSession?.review(data.id, data.accept)
        }
        if (op === 'mic' && data && typeof data === 'object') {
          window.pttCalls ??= []
          window.pttCalls.push(data)
          if (data.ptt === true) return 16000
          if (data.action === 'commit') {
            window.receive('endMic')
            if (window.mockPttDiscardHint) {
              window.receive('transcript', {
                text: '语音指令不完整，未执行，请按住重新说完整指令',
                final: true,
                hint: true,
                ptt: true,
              })
              return { committed: false, reason: 'incomplete' }
            }
            return { committed: true, text: 'use sunset' }
          }
          if (data.action === 'cancel') {
            window.receive('endMic')
            return { cancelled: true }
          }
        }
        if (op === 'mic' && data) return 16000
        if (op === 'mic') window.receive('endMic')
        if (op === 'liveStart') {
          window.liveStarts ??= []
          window.liveStarts.push(data)
          const provider = data?.provider === 'openai' ? 'openai' : 'gemini'
          const st = {
            provider,
            state: 'ready',
            ready: true,
            sessionId: provider === 'openai' ? 'rt-ui-1' : 'live-ui-1',
            turnId: 't1',
            screenSharing: false,
            speaking: false,
            micActive: true,
          }
          window.receive('liveState', st)
          return { sampleRate: 16000, ...st }
        }
        if (op === 'liveScreenShare') {
          window.liveShares ??= []
          window.liveShares.push(data)
          const lastStart = window.liveStarts?.at(-1)
          const provider = lastStart?.provider === 'openai' ? 'openai' : 'gemini'
          const st = {
            provider,
            state: 'ready',
            ready: true,
            sessionId: provider === 'openai' ? 'rt-ui-1' : 'live-ui-1',
            turnId: 't1',
            screenSharing: Boolean(data?.enabled),
            speaking: false,
            micActive: true,
          }
          window.receive('liveState', st)
          return st
        }
        if (op === 'liveStop') {
          window.liveStops = (window.liveStops || 0) + 1
          const st = { provider: null, state: 'disconnected', ready: false, screenSharing: false, speaking: false, micActive: false, paused: null }
          window.receive('liveState', st)
          return st
        }
        if (op === 'liveInterrupt') {
          window.liveInterrupts = (window.liveInterrupts || 0) + 1
          return { state: 'ready', ready: true, sessionId: 'live-ui-1', turnId: 't2', screenSharing: false, speaking: false, micActive: true }
        }
        if (op === 'liveContinue' || op === 'liveDismissPaused') {
          window.liveChoices ??= []
          window.liveChoices.push({ op, data })
          const st = {
            provider: data.sessionId === 'rt-ui-1' ? 'openai' : 'gemini',
            state: 'ready',
            ready: true,
            sessionId: data.sessionId,
            turnId: 'after-' + data.turnId,
            screenSharing: true,
            speaking: false,
            micActive: true,
            paused: null,
          }
          window.receive('liveState', st)
          return st
        }
        if (op === 'livePlaybackEnded') {
          window.livePlaybackEnded = (window.livePlaybackEnded || 0) + 1
          return true
        }
        if (op === 'stopTts') {
          window.ttsStops = (window.ttsStops || 0) + 1
          window.receive('ttsState', { speaking: false })
          return true
        }
        if (op === 'setSpeechPrefs') {
          window.speechPrefs = data
          if (data?.speechPack) speechPack = data.speechPack
          if (data?.speechLanguage) speechLanguage = data.speechLanguage
          return {
            speechWarmup: data.speechWarmup !== false,
            ...speechSnapshot(),
            tts: {
              available: true,
              enabled: Boolean(data.ttsEnabled),
              headphones: Boolean(data.ttsHeadphones),
              speaking: false,
              engine: 'say',
              voices: 2,
            },
          }
        }
        if (op === 'selectRegion') return { width: 640, height: 480 }
      },
    }
  }, { doctorReport, speechPacks })
  async function revealSettingsTabFor(id) {
    const tab = await page.evaluate((elId) => {
      const settings = document.getElementById('settings')
      if (!settings || settings.hidden) return null
      const el = document.getElementById(elId)
      const panel = el?.closest?.('.settingsGroup[data-settings-panel]')
      if (!panel || !panel.hidden) return null
      return panel.dataset.settingsPanel || null
    }, id)
    if (tab) {
      const tabBtn = page.locator(`#settingsTabs [data-settings-tab="${tab}"]`)
      if (await tabBtn.isVisible()) await tabBtn.click()
    }
  }
  const TAB_TRIGGER_OPS = new Set([
    'click', 'check', 'uncheck', 'selectOption', 'fill', 'isVisible', 'isHidden',
    'innerText', 'textContent', 'waitFor', 'press', 'focus',
  ])
  const wrapLocator = (id, loc) =>
    new Proxy(loc, {
      get(target, prop) {
        if (prop === 'locator') {
          return (...args) => wrapLocator(id, target.locator(...args))
        }
        const value = Reflect.get(target, prop, target)
        if (typeof value !== 'function') return value
        if (TAB_TRIGGER_OPS.has(prop)) {
          return async (...args) => {
            await revealSettingsTabFor(id)
            return value.apply(target, args)
          }
        }
        return value.bind(target)
      },
    })
  const $ = (id) => wrapLocator(id, page.locator('#' + id))
  const emit = (op, data) => page.evaluate(([op, data]) => window.receive(op, data), [op, data])
  const url = origin + '/ui/index.html?lang=' + lang
  async function desktopOptions() {
    if (await $('welcomeDesktop').isVisible()) await $('welcomeDesktop').click()
    if (!(await $('launchOptions').evaluate((el) => el.open))) await $('launchOptions').locator('summary').click()
  }
  const screenshot = async (name) => {
    if (process.env.SKYDIVE_SCREENSHOTS)
      await page.screenshot({ path: process.env.SKYDIVE_SCREENSHOTS + '/' + name + '-' + lang + '.png' })
  }
  await page.setViewportSize({ width: 506, height: 540 })
  await page.goto(url + '&fresh&mac-start')
  await $('macIntro').waitFor()
  await screenshot('mac-welcome')
  await $('macNext').click()
  await $('macAccess').waitFor()
  await page.evaluate(() => { window.macPermissions = { accessibility: false, screen: false, canReauthorize: true } })
  await $('macCheck').click()
  assert(await $('macRepairScreen').isHidden())
  assert(await $('macRepairControl').isHidden())
  assert.equal(await page.evaluate(() => window.macRequests), undefined)
  await screenshot('mac-access')
  assert(await $('macNext').isDisabled())
  await $('macScreen').click()
  await $('macRepairScreen').waitFor()
  assert.deepEqual(await page.evaluate(() => window.openedSettings), [])
  assert(await $('macRepairControl').isHidden())
  await $('macScreen').click()
  assert.deepEqual(await page.evaluate(() => window.openedSettings), ['screen'])
  await $('macRepairScreen').click()
  await $('macAccessibility').click()
  await $('macRepairControl').waitFor()
  assert.deepEqual(await page.evaluate(() => window.macRequests), [
    ['macRequestPermission', 'screen'], ['macReauthorize', 'screen'], ['macRequestPermission', 'accessibility'],
  ])
  assert(await $('macNext').isDisabled())
  await screenshot('mac-repair')
  assert(await $('macNext').evaluate((el) => el.getBoundingClientRect().bottom <= innerHeight))
  assert(await $('macScreen').evaluate((el) => el.getBoundingClientRect().right <= innerWidth))
  assert(await $('macAccessibility').evaluate((el) => el.getBoundingClientRect().right <= innerWidth))
  await $('macMore').click()
  await $('macTools').waitFor()
  await $('launchBack').click()
  await $('macAccess').waitFor()
  await page.reload()
  await $('macAccess').waitFor()
  await page.evaluate(() => { window.macPermissions = { accessibility: true, screen: true } })
  await $('macCheck').click()
  await $('macNext').click()
  await screenshot('mac-mic')
  await $('macNext').click()
  await $('macKeys').waitFor()
  await $('macNext').click()
  await screenshot('mac-ready')
  await $('macNext').click()
  assert(await page.evaluate(() => window.calls.includes('macHide') &&
    !window.calls.some((op) => ['configure', 'mic', 'macRequestPermission', 'macReauthorize'].includes(op))))
  // Replacing an ad-hoc build can invalidate access after setup was completed.
  await page.reload()
  await $('macAccess').waitFor()
  assert.equal(await page.evaluate(() => window.macRequests), undefined)
  await page.evaluate(() => {
    window.macPermissions = { accessibility: true, screen: true }
    window.dispatchEvent(new Event('focus'))
  })
  await $('macNext').click()
  await page.setViewportSize({ width: 510, height: 96 })
  await $('macText').waitFor()
  await screenshot('mac-bar')
  await emit('voiceToggle', { fromTray: true })
  assert(await page.evaluate(() => !window.calls.some((op) => ['configure', 'mic'].includes(op))))
  await $('macText').fill('把页面往上翻')
  await $('macText').press('Enter')
  assert.equal(await page.evaluate(() => window.applied.mode), 'local')
  assert.deepEqual(await page.evaluate(() => window.submittedCommands), ['把页面往上翻'])
  await emit('configured', { mode: 'local', desktop: false })
  assert(await $('macBar').isVisible())
  assert(await $('welcome').isHidden())
  await page.setViewportSize({ width: 620, height: 820 })
  await $('macModels').click()
  assert(await $('launchKey').isHidden())
  await screenshot('mac-connect')
  await $('launchApiKey').click()
  await $('launchGemini').click()
  await screenshot('mac-gemini')
  await $('launchPresets').getByText('gemini-4-carbon').click()
  await $('launchKey').fill('AIzaLocalTestKey')
  await $('launchTest').click()
  assert.equal(await page.evaluate(() => window.testedConnections.at(-1).model), 'gemini-4-carbon')
  await $('launchOpenAI').click()
  assert.equal(await $('launchKey').inputValue(), '')
  await $('launchModelId').fill('custom-vision')
  await $('launchKey').fill('local-openai-test')
  assert(await $('launchStart').isHidden())
  await $('launchSaveApiKey').click()
  await $('launchStart').waitFor()
  assert.match(await $('launchModel').innerText(), /custom-vision/)
  assert.equal(await page.evaluate(() => window.configuredHistory.length), 1)
  await $('launchBack').click()
  await $('macMenu').click()
  await page.setViewportSize({ width: 506, height: 390 })
  await screenshot('mac-tools')
  assert(await $('macPractice').isVisible())
  assert(await $('welcome').isHidden())
  await page.evaluate(() => localStorage.removeItem('macSetupV4'))
  await page.setViewportSize({ width: 1120, height: 820 })
  await page.goto(url + '&fresh&setup-error')
  await page.waitForSelector('body[data-ready=yes]')
  for (const id of ['welcome', 'launchAudio']) {
    if (id === 'launchAudio') await $('welcomeVoice').click()
    assert(await $('launchError').isHidden())
    await $('launchSettings').click()
    await $('apply').click()
    await $('launchError').waitFor()
    assert.equal(await $('launchError').innerText(), 'Setup failed')
    assert(await $(id).isVisible())
  }
  await page.goto(url + '&fresh')
  await page.waitForSelector('body[data-ready=yes]')
  await $('welcomeVoice').click()
  await $('launchImportVoice').click()
  assert(await $('launchVoice').isEnabled())
  assert(await $('launchVoiceState').isHidden())
  await page.evaluate(() => { window.importError = '离线语音归档校验失败，请确认文件完整且为官方中英语音包' })
  await $('launchImportVoice').click()
  assert.match(await $('launchVoiceState').innerText(), lang === 'en' ? /SHA-256/ : /校验失败/)
  assert(await $('launchMirrorRetry').isHidden())
  await $('launchSettings').click()
  assert.match(await $('voiceNote').innerText(), lang === 'en' ? /SHA-256/ : /校验失败/)
  await page.evaluate(() => {
    delete window.importError
    window.importResult = { voice: true, voiceSource: 'cache' }
  })
  await $('importVoice').click()
  assert(await $('downloadVoice').isHidden())
  assert(await $('importVoice').isHidden())
  await $('closeSettings').click()
  assert(await $('checkPhrase').isEnabled())
  assert.equal(await page.evaluate(() => window.calls.includes('installVoice')), false)

  await page.goto(url + '&fresh')
  await page.waitForSelector('body[data-ready=yes]')
  await $('welcomeVoice').click()
  await page.evaluate(() => { window.holdDownload = true })
  await $('launchVoice').click()
  await emit('voiceProgress', '35.2 MB 27%')
  await $('launchSettings').click()
  const noteInView = () => $('voiceNote').evaluate((note) => {
    const box = document.querySelector('#settings').getBoundingClientRect()
    const rect = note.getBoundingClientRect()
    return rect.height > 0 && rect.top >= box.top && rect.bottom <= box.bottom
  })
  assert(await noteInView(), 'Opening settings should show the current download')
  assert(await $('downloadVoice').isDisabled())
  assert(await $('importVoice').isDisabled())
  assert.match(await $('voiceNote').innerText(), /35\.2 MB 27%/)
  await emit('voiceProgress', '70.4 MB 55%')
  await emit('displays', [])
  await $('closeSettings').click()
  assert.match(await $('launchVoiceState').innerText(), /70\.4 MB 55%/)
  assert.equal(await page.evaluate(() => window.calls.filter((op) => op === 'installVoice').length), 1)
  await page.evaluate(() => window.finishDownload({ voice: false, offerMirrors: true }))
  await $('launchMirrorRetry').waitFor()
  assert(await $('launchVoice').isEnabled())
  await $('launchSettings').click()
  assert(await noteInView())
  await $('mirrorRetry').click()
  assert.equal(await page.evaluate(() => window.downloadMode), 'mirrors')
  assert(await $('mirrorRetry').isHidden())
  assert.doesNotMatch(await $('voiceNote').innerText(), /55%/)
  await page.evaluate(() => window.finishDownload({ voice: true }))
  await $('downloadVoice').waitFor({ state: 'hidden' })
  await $('closeSettings').click()
  assert(await $('checkPhrase').isEnabled())
  assert(await $('launchMirrorRetry').isHidden())
  await page.goto(url + '&fresh')
  await page.waitForSelector('body[data-ready=yes]')
  assert(await $('launchDemo').isVisible())
  assert(await $('launchKey').isHidden())
  assert(await $('launchStart').isDisabled())
  assert.equal(await $('brainSingle').getAttribute('aria-pressed'), 'true')
  await screenshot('launch')
  await page.setViewportSize({ width: 390, height: 844 })
  assert(await $('launch').evaluate((el) => el.scrollWidth <= el.clientWidth))
  await screenshot('launch-narrow')
  await page.setViewportSize({ width: 1120, height: 820 })
  await $('welcomeVoice').click()
  await screenshot('voice')
  assert(await $('checkPhrase').isDisabled())
  assert.match(await $('phraseResult').innerText(), lang === 'en' ? /Install the offline/ : /安装离线语音包/)
  await page.evaluate(() => { window.denyMic = true })
  await $('checkMic').click()
  await $('micPermission').click()
  assert.deepEqual(await page.evaluate(() => window.openedSettings), ['microphone'])
  await page.evaluate(() => { window.denyMic = false })
  await $('checkMic').click()
  await page.waitForFunction(() => document.querySelector('#micLevel').value > 0)
  await $('launchVoice').click()
  await page.waitForSelector('#launchVoiceState[data-ready=true]')
  assert(await $('checkPhrase').isEnabled())
  const phrase = lang === 'en' ? 'open the browser' : '打开浏览器'
  assert((await $('phraseResult').innerText()).includes(phrase))
  const startPhrase = async () => {
    await $('checkPhrase').click()
    const id = await page.evaluate(() => window.phraseId)
    assert(Number.isInteger(id))
    await emit('voiceTest', { id, ready: true })
    assert.equal(await page.evaluate(() => window.testAudioId), id)
    return id
  }
  const first = await startPhrase()
  assert.equal(await page.evaluate(() => window.testingMic), false)
  await emit('voiceTest', { id: first, text: phrase, final: false })
  assert.equal(await $('phraseResult').innerText(), '… ' + phrase)
  await emit('voiceTest', { id: first, text: phrase, final: true })
  assert.match(await $('phraseResult').innerText(), lang === 'en' ? /Recognized correctly/ : /识别正确/)
  assert.equal(await page.evaluate(() => window.phraseId), null)
  const stops = await page.evaluate(() => {
    window.micBusy = true
    return window.micStops
  })
  await $('checkPhrase').click()
  assert.match(await $('phraseResult').innerText(), /Stop listening|请先停止/)
  assert.equal(await page.evaluate(() => window.micStops), stops)
  await page.evaluate(() => { window.micBusy = false })
  const second = await startPhrase()
  await emit('voiceTest', { id: first, text: phrase, final: true })
  assert.equal(await page.evaluate(() => window.phraseId), second)
  await emit('voiceTest', { id: second, text: 'wrong', final: true })
  assert.match(await $('phraseResult').innerText(), /wrong.*(Did not hear|没有听到)/)
  await page.evaluate(() => { window.silentMic = true })
  await emit('voiceTest', { id: await startPhrase(), timeout: true })
  assert.match(await $('phraseResult').innerText(), /No sound detected|未检测到声音/)
  await page.evaluate(() => { window.silentMic = false })
  await startPhrase()
  await $('checkMic').click()
  assert.equal(await page.evaluate(() => window.phraseId), null)
  assert.equal(await page.evaluate(() => window.testingMic), true)
  await startPhrase()
  await page.evaluate(() => window.dispatchEvent(new Event('blur')))
  assert.equal(await page.evaluate(() => window.phraseId), null)
  // An explicit Qwen3 choice survives supported languages. Bengali needs Whisper.
  await $('launchSpeechPack').selectOption('qwen3')
  await $('launchSpeechLang').selectOption('hi')
  assert.equal(await $('launchSpeechPack').inputValue(), 'qwen3')
  assert(await $('launchSpeechHotwordsBox').isVisible())
  // Multilingual pack selection, failed offline SHA-256 import rollback, native bn/hi/auto phrase test,
  // and shared language sync between #launchAudio and Settings.
  await $('launchSpeechLang').selectOption('bn')
  assert.equal(await $('launchSpeechPack').inputValue(), 'multilingual')
  assert(await $('launchSpeechHotwordsBox').isHidden())
  assert(await $('checkPhrase').isDisabled())
  assert.match(await $('launchVoice').innerText(), /198 MB/)
  assert(await $('launchImportVoice').isVisible())
  await page.evaluate(() => { window.importError = '离线语音归档校验失败，请确认文件完整且为官方语音包' })
  await $('launchImportVoice').click()
  assert.equal(await $('launchVoiceState').getAttribute('data-ready'), 'false')
  assert.match(await $('launchVoiceState').innerText(), lang === 'en' ? /SHA-256/ : /校验失败/)
  // Switching back to zh/en keeps the already-installed default zh-en pack ready!
  await $('launchSpeechLang').selectOption(lang === 'en' ? 'en' : 'zh')
  assert.equal(await $('launchSpeechPack').inputValue(), 'zh-en')
  await page.waitForSelector('#launchVoiceState[data-ready=true]')
  assert(await $('checkPhrase').isEnabled())
  // Import multilingual archive cleanly and verify native Bengali, Hindi and auto phrase tests have zero side effects.
  await $('launchSpeechLang').selectOption('bn')
  await page.evaluate(() => { delete window.importError; window.importResult = { voice: true, voiceSource: 'cache' } })
  await $('launchImportVoice').click()
  await page.waitForSelector('#launchVoiceState[data-ready=true]')
  assert(await $('checkPhrase').isEnabled())
  assert((await $('phraseResult').innerText()).includes('নিচে স্ক্রোল করুন'))
  const bnId = await startPhrase()
  await emit('voiceTest', { id: bnId, text: 'নিচে স্ক্রোল করুন', final: true })
  assert.match(await $('phraseResult').innerText(), /নিচে স্ক্রোল করুন/)
  assert.match(await $('phraseResult').innerText(), lang === 'en' ? /Recognized correctly/ : /识别正确/)
  await $('launchSpeechLang').selectOption('hi')
  assert((await $('phraseResult').innerText()).includes('नीचे स्क्रॉल करें'))
  const hiId = await startPhrase()
  await emit('voiceTest', { id: hiId, text: 'नीचे स्क्रॉल करें', final: true })
  assert.match(await $('phraseResult').innerText(), /नीचे स्क्रॉल करें/)
  assert.match(await $('phraseResult').innerText(), lang === 'en' ? /Recognized correctly/ : /识别正确/)
  await $('launchSpeechLang').selectOption('auto')
  const autoId = await startPhrase()
  await emit('voiceTest', { id: autoId, text: 'বাংলা 테스트', final: true })
  assert.match(await $('phraseResult').innerText(), /বাংলা/)
  assert.match(await $('phraseResult').innerText(), lang === 'en' ? /No command was run/ : /未触发任何操作/)
  // Settings shares the exact same language & pack state with #launchAudio.
  await $('launchSettings').click()
  await $('advanced').locator('summary').click()
  assert.equal(await $('speechLanguage').inputValue(), 'auto')
  assert.equal(await $('speechPack').inputValue(), 'multilingual')
  await $('speechLanguage').selectOption(lang === 'en' ? 'en' : 'zh')
  assert.equal(await $('speechPack').inputValue(), 'zh-en')
  await $('closeSettings').click()
  assert.equal(await $('launchSpeechLang').inputValue(), lang === 'en' ? 'en' : 'zh')
  assert.equal(await $('launchSpeechPack').inputValue(), 'zh-en')
  await startPhrase()
  await $('voiceDesktop').click()
  assert.equal(await page.evaluate(() => window.phraseId), null)
  assert.equal(await page.evaluate(() => window.testingMic), false)
  assert.equal(await $('micLevel').evaluate((meter) => meter.value), 0)
  assert.equal(await $('launchOpenAI').getAttribute('aria-pressed'), 'true')
  assert(await $('launchKey').isVisible())
  await $('launchPermissions').getByRole('button', { name: /Accessibility|辅助功能/ }).click()
  assert.deepEqual(await page.evaluate(() => window.openedSettings), ['microphone', 'accessibility'])
  await screenshot('connect')
  await desktopOptions()
  await $('launchKey').fill('dummy-local-fixture')
  assert(await $('launchTest').isEnabled())
  assert(await $('launchStart').isEnabled())
  await $('launchReselectIntent').click()
  assert.equal(await $('launchKey').inputValue(), '')
  assert(await $('launchTest').isDisabled())
  assert(await $('launchStart').isDisabled())
  await $('launchCustom').click()
  await $('launchCustomBaseUrl').fill('http://127.0.0.2:8080/v1')
  await $('launchCustomModel').fill('example-model')
  assert(await $('launchCustomApply').isDisabled())
  await $('launchCustomProtocol').selectOption('chat')
  assert(await $('launchCustomTest').isEnabled())
  assert(await $('launchCustomApply').isEnabled())
  await $('launchCustomBaseUrl').fill('https://example.invalid/v1')
  assert(await $('launchCustomApply').isDisabled())
  await $('launchCustomProtocol').selectOption('responses')
  await $('launchCustomKey').fill('dummy-local-fixture')
  assert(await $('launchCustomApply').isEnabled())
  await $('launchReselectIntent').click()
  assert.equal(await $('launchCustomKey').inputValue(), '')
  assert(await $('launchCustomApply').isDisabled())
  assert(await $('launchCustomTest').isDisabled())
  assert(await $('launchStart').isDisabled())
  await $('launchApiKey').click()
  await $('launchDeepSeek').click()
  await $('launchKey').fill('dummy-local-fixture')
  await $('launchPersist').check()
  await $('brainDual').click()
  assert.equal(await $('brainDual').getAttribute('aria-pressed'), 'true')
  assert.match(await $('brainHint').innerText(), /独立|independently/)
  assert.match(await $('launchDisclosure').innerText(), lang === 'en' ? /Microphone audio stays local/ : /麦克风音频留在本机/)
  assert(!(await $('launchPrelocate').isChecked()))
  await emit('voiceToggle')
  assert(
    await page.evaluate(() => window.calls.every((op) =>
      [
        'boot', 'anchors', 'pause', 'installVoice', 'importVoice', 'setSpeechPrefs', 'testMic', 'voiceTest', 'permissions', 'openSettings',
        'appPolicyState', 'appPolicyApps', 'listUpdateSources', 'preferences', 'getModelEffortState', 'documentTools', 'quickActionList', 'companionState', 'companionClickThrough', 'capsuleStatus', 'privacyStatus',
      ].includes(op))),
  )
  await $('launchStart').click()
  await page.waitForSelector('body.desktop')
  assert.deepEqual(await page.evaluate(() => window.saved), { provider: 'deepseek', persist: true })
  assert.equal(await $('launchKey').inputValue(), '')
  assert(!(await page.evaluate(() => JSON.stringify(localStorage).includes('dummy-local-fixture'))))
  const applied = await page.evaluate(() => window.applied)
  assert(
    applied.incremental && applied.desktop && applied.continuous && !applied.countdown,
  )
  assert.equal(applied.guide, false)
  assert.equal(applied.prelocate, false)
  assert.equal(applied.brain, 'dual')
  assert.equal(applied.askPolicy, 'smart')
  assert.equal(applied.modelSlot, 'deepseek')
  assert.equal(applied.mode, 'vision')
  assert.equal(applied.speed, 'fast')
  assert.equal(await $('mic').getAttribute('aria-pressed'), 'false')
  assert(await $('panelPolicy').isVisible())
  assert.equal(await $('panelPolicy').inputValue(), 'smart')
  assert.equal(await $('panelPolicy').locator('[value=turbo]').isDisabled(), true)
  // One-click fallback from floating bar back to always!
  await $('panelPolicy').selectOption('always')
  assert.equal(await page.evaluate(() => window.applied.askPolicy), 'always')
  assert.equal(await page.evaluate(() => localStorage.getItem('askPolicy')), 'always')
  await $('panelPolicy').selectOption('smart')
  assert.equal(await page.evaluate(() => window.applied.askPolicy), 'smart')
  await page.setViewportSize({ width: 510, height: 720 })
  await emit('state', { phase: 'running', text: 'Tab', approvedApp: 'Firefox' })
  assert(await $('approvedApp').isVisible())
  assert.equal(await $('approvedApp').textContent(), (lang === 'en' ? 'Typing allowed' : '已允许连续输入') + ' · Firefox')
  await screenshot('typing')
  await emit('state', { phase: 'thinking', text: 'Test', approvedApp: '<b>Notes</b>'.repeat(30) })
  assert.equal(await $('approvedApp').locator('b').count(), 0)
  assert(await $('feedback').evaluate((el) => el.scrollWidth <= el.clientWidth))
  await emit('state', { phase: 'running', text: 'Tab' })
  assert(await $('approvedApp').isHidden())
  assert.equal(await $('approvedApp').textContent(), '')
  await emit('state', { phase: 'idle' })
  await $('panelBrain').click()
  assert.equal(await $('brain').inputValue(), 'dual')
  await $('brain').selectOption('single')
  assert.equal(await $('askPolicy').inputValue(), 'smart')
  await $('apply').click()
  assert.equal(await page.evaluate(() => window.applied.brain), 'single')
  // Standby launch: askPolicy selector (smart default, turbo session-only and never persisted).
  await page.evaluate(() => localStorage.removeItem('askPolicy'))
  await page.goto(url + '&standby')
  await page.waitForSelector('body.standby #quickCommand')
  assert(await $('launchAskPolicyRow').isVisible())
  assert.equal(await $('launchAskPolicy').inputValue(), 'smart')
  await $('launchAskPolicy').selectOption('turbo')
  assert.match(
    await $('launchPolicyHint').innerText(),
    lang === 'en' ? /this session only.*typed requests.*send ordinary single-line messages.*offline voice command can send once.*password fields/i
      : /仅本次会话生效.*文字指令.*自动发送普通单行消息.*离线语音.*自动发送一次.*密码字段/,
  )
  await $('launchAskPolicy').selectOption('always')
  assert.equal(await $('launchAskPolicy').inputValue(), 'always')
  await $('quickCommand').fill('Tab')
  assert(await page.evaluate(() => window.calls.every((op) => [
    'boot', 'anchors', 'layout', 'companionClickThrough', 'documentTools', 'listUpdateSources',
    'quickActionList', 'appPolicyState', 'appPolicyApps', 'preferences', 'getModelEffortState',
  ].includes(op))))
  await $('launchStart').click()
  await page.waitForFunction(() => window.calls.includes('submit'))
  assert.equal(await page.evaluate(() => window.applied.modelSlot), 'deepseek')
  assert.equal(await page.evaluate(() => window.applied.askPolicy), 'always')
  assert.equal(await page.evaluate(() => localStorage.getItem('askPolicy')), 'always')
  // Selecting Turbo never persists to localStorage and clears on restart/reload.
  assert.match(await $('panelPolicy').locator('[value=turbo]').textContent(), lang === 'en' ? /auto-send/i : /自动发送/)
  await $('panelPolicy').selectOption('turbo')
  assert.equal(await page.evaluate(() => window.applied.askPolicy), 'turbo')
  assert.equal(await page.evaluate(() => localStorage.getItem('askPolicy')), 'always')
  await page.evaluate(() => localStorage.removeItem('askPolicy'))
  await page.setViewportSize({ width: 1120, height: 820 })
  await page.goto(url + '&locked')
  await page.waitForSelector('body.standby')
  assert(await $('launchGuideRow').isHidden())
  // Leaving standby to full desktop setup while locked: clicking an intent card must open its panel cleanly,
  // and post-test hint in switching mode must point to the visible "Use connection" (#launchSaveApiKey) button.
  await $('launchBack').click()
  await $('welcomeDesktop').click()
  assert(await $('launchUnlock').isVisible())
  assert(await $('launchSwitchConnection').isVisible())
  await $('launchApiKey').click()
  assert(await $('launchCredentials').isVisible())
  assert(await $('launchSaveApiKey').isVisible())
  assert(await $('launchStart').isHidden())
  assert(await $('launchCancelSwitch').isVisible())
  await $('launchKey').fill('local-switch-test-key')
  await $('launchTest').click()
  await $('launchTestResult').waitFor()
  assert.match(await $('launchTestResult').innerText(), lang === 'en' ? /Use connection/i : /应用连接/)
  await $('launchCancelSwitch').click()
  assert(await $('launchCredentials').isHidden())
  assert(await $('launchUnlock').isVisible())
  await $('launchUnlock').click()
  assert(await $('launchGuideRow').isVisible())
  assert(await $('launchKey').isHidden())
  assert(await $('launchPrelocate').isHidden())
  assert.match(await $('launchDisclosure').innerText(), /127\.0\.0\.1:8080/)
  assert(await page.evaluate(() => !window.applied && !window.calls.includes('mic')))
  await $('launchStart').click()
  assert.equal(await page.evaluate(() => window.applied.modelSlot), 'chat')
  await page.goto(url)
  await page.waitForSelector('body[data-ready=yes]')
  await desktopOptions()
  assert(await $('launchKey').isHidden())
  await $('brainDual').click()
  await screenshot('launch-ready')
  await $('launchPrelocate').check()
  await $('launchSettings').click()
  assert.equal(await $('mode').inputValue(), 'deepseek')
  assert.equal(await $('brain').inputValue(), 'dual')
  assert.equal(await $('advanced').evaluate((node) => node.open), false)
  await screenshot('launch-settings')
  assert(!(await $('prelocate').isChecked()))
  await $('closeSettings').click()
  assert(!(await $('launchPrelocate').isChecked()))
  await $('launchPrelocate').check()
  await $('launchStart').click()
  assert(await page.evaluate(() => window.applied.prelocate))
  await page.setViewportSize({ width: 510, height: 145 })
  await screenshot('desktop')
  await $('leave').click()
  await page.setViewportSize({ width: 1120, height: 820 })
  assert(await $('launchStart').isVisible())
  assert(!(await $('launchPrelocate').isChecked()))
  await openPractice(page)
  await $('computer').click()
  await $('apply').click()
  await $('leave').click()
  assert(await $('computer').isVisible())
  await $('home').click()
  assert(await $('launch').isVisible())
  await page.goto(url)
  await openPractice(page)
  await $('config').click()
  assert(await $('incremental').isHidden())
  assert(await $('continuous').isHidden())
  assert(await $('fastVoice').isHidden())
  await $('mode').selectOption('deepseek')
  assert(await $('incremental').isChecked())
  assert(await $('continuous').isChecked())
  assert.equal(await $('speed').inputValue(), 'fast')
  const continuousNote = await $('continuousNote').innerText()
  assert.match(
    continuousNote,
    lang === 'en' ? /Desktop clicks still need your approval/ : /桌面点击仍需你确认/,
  )
  assert.match(continuousNote, lang === 'en' ? /not undone automatically/ : /不会自动撤销/)
  assert.match(continuousNote, /then/)
  await $('continuous').check()
  await $('instructions').fill('Local test only')
  assert(await $('continuous').isHidden())
  await $('instructions').fill('')
  assert.equal(await $('continuous').isChecked(), false)
  await $('continuous').check()
  await $('incremental').uncheck()
  assert(await $('continuous').isHidden())
  await $('incremental').check()
  assert.equal(await $('continuous').isChecked(), false)
  await $('continuous').check()
  await $('speed').selectOption('normal')
  assert(await $('incremental').isChecked())
  assert(await $('continuous').isHidden())
  assert.equal(await $('continuous').isChecked(), false)
  assert(await $('fastVoice').isVisible())
  await $('fastVoice').click()
  assert(await $('incremental').isChecked())
  assert.equal(await $('continuous').isChecked(), false)
  await $('mode').selectOption('local')
  assert(await $('incremental').isHidden())
  assert(await $('fastVoice').isHidden())
  for (const mode of ['vision', 'alternate', 'deepseek', 'chat', 'vision']) {
    await $('mode').selectOption(mode)
    const native = ['deepseek', 'chat'].includes(mode)
    assert(await $('incremental').isVisible())
    assert(await $('fastVoice').isHidden())
    assert.equal(await $('incremental').isChecked(), native)
    assert.equal(await $('continuous').isChecked(), native)
    assert.equal(await $('brain').isVisible(), native)
    const note = await $('incrementalNote').innerText()
    if (!native) assert.match(note, lang === 'en' ? /approval/ : /审批/)
    assert.match(note, /charges|额外计费/)
    assert.match(note, native ? /screenshot|截图/ : /canvas|画布/)
    await $('incremental').check()
  }
  await $('speed').selectOption('fast')
  assert(await $('continuous').isHidden())
  await $('verifyGoal').check()
  assert(await $('incremental').isHidden())
  await $('verifyGoal').uncheck()
  assert.equal(await $('incremental').isChecked(), false)
  await $('incremental').check()
  await $('target').selectOption('desktop')
  assert.equal(await $('incremental').isChecked(), false)
  assert.match(await $('incrementalNote').innerText(), /OCR/)
  await $('incremental').check()
  await $('crop').click()
  assert.equal(await $('incremental').isChecked(), false)
  await $('target').selectOption('lab')
  await $('incremental').check()
  await $('apply').click()
  assert(await page.evaluate(() => window.applied.incremental && !window.applied.verifyGoal))

  const mark = { name: 'mark', x: 300, y: 400, width: 100, height: 40, shape: 'circle', color: 'blue' }
  const hint = { ...mark, preview: true }
  const previews = page.locator('#ink .preview')
  const annotations = page.locator('#ink .annotation:not(.preview)')
  await emit('request', { op: 'perform', id: 1, value: { action: mark } })
  await emit('voicePreview', hint)
  assert.equal(await previews.count(), 0)
  await $('mic').click()
  await page.waitForSelector('#mic[aria-pressed="true"]')
  // The mic opens before the recognizer finishes loading. Stay busy until it reports ready.
  assert.equal(await $('mic').getAttribute('aria-busy'), 'true')
  const staticPlaceholder = lang === 'en' ? 'Talk or type a request…' : '说出或输入你想做的事…'
  assert.equal(await $('prompt').getAttribute('placeholder'), staticPlaceholder)
  assert.equal(await $('prompt').getAttribute('data-status'), 'preparing')
  assert.equal(await $('voiceTranscript').innerText(), lang === 'en' ? 'Preparing speech…' : '正在准备语音…')
  assert.equal(await $('voiceTranscript').getAttribute('data-kind'), 'status')
  await emit('voiceReady')
  assert.equal(await $('mic').getAttribute('aria-busy'), 'false')
  assert.equal(await $('prompt').getAttribute('placeholder'), staticPlaceholder)
  assert.equal(await $('prompt').getAttribute('data-status'), 'listening')
  assert.equal(await $('voiceTranscript').innerText(), lang === 'en' ? 'Listening…' : '正在聆听…')
  await emit('transcript', { text: 'click Save', final: false })
  const stages = {
    following: lang === 'en' ? 'Listening for the next step' : '等待后半句',
    revising: lang === 'en' ? 'Instruction updated' : '已更新指令',
    checking: lang === 'en' ? 'Checking results' : '核对结果',
  }
  for (const step of ['preparing', 'planning', 'located', ...Object.keys(stages)]) {
    await emit('voiceStage', step)
    assert(await $('voiceStage').isVisible())
    if (stages[step]) assert.equal(await $('voiceStage').innerText(), stages[step])
    assert.equal(await $('voiceTranscript').innerText(), 'click Save')
    assert.equal(await $('voiceTranscript').getAttribute('data-kind'), 'partial')
    assert.equal(await $('prompt').getAttribute('placeholder'), staticPlaceholder)
  }
  await emit('voiceStage', '')
  assert(await $('voiceStage').isHidden())
  const listening = lang === 'en' ? 'Listening…' : '正在聆听…'
  const retryHint = lang === 'en' ? 'Say that again, or type the full command.' : '请再说一遍，或输入完整指令'
  await emit('transcript', { text: '', final: true })
  assert.equal(await $('voiceTranscript').innerText(), listening)
  assert.equal(await $('prompt').getAttribute('placeholder'), staticPlaceholder)
  await emit('transcript', { text: 'click Save', final: false })
  await emit('voiceStage', 'planning')
  await emit('voicePreview', hint)
  assert.equal(await $('voiceTranscript').innerText(), 'click Save')
  assert.equal(await $('prompt').getAttribute('placeholder'), staticPlaceholder)
  await emit('transcript', { text: 'click Save', final: true })
  assert(await $('voiceStage').isHidden())
  assert.equal(await previews.count(), 0)
  assert.equal(await $('voiceTranscript').innerText(), listening)
  await emit('voiceStage', 'planning')
  await emit('voicePreview', hint)
  await emit('transcript', { text: '请再说一遍，或输入完整指令', final: true, hint: true })
  assert(await $('voiceStage').isHidden())
  assert.equal(await previews.count(), 0)
  assert.equal(await $('voiceTranscript').innerText(), retryHint)
  assert.equal(await $('voiceTranscript').getAttribute('data-kind'), 'hint')
  assert.equal(await $('prompt').getAttribute('placeholder'), staticPlaceholder)
  await emit('transcript', { text: '', final: true, hint: true })
  assert.equal(await $('voiceTranscript').innerText(), listening)
  await emit('transcript', { text: '请再说一遍，或输入完整指令', final: true, hint: true })
  await emit('state', { phase: 'paused', text: 'Paused' })
  assert.equal(await $('voiceTranscript').innerText(), retryHint)
  assert.equal(await $('prompt').getAttribute('placeholder'), lang === 'en' ? 'Type to steer…' : '输入新的指令以调整…')
  await emit('state', { phase: 'paused', text: 'Paused', canRevise: true })
  assert.equal(await $('voiceTranscript').innerText(), retryHint)
  assert.equal(
    await $('prompt').getAttribute('placeholder'),
    lang === 'en' ? 'Ask about progress or decisions…' : '询问进度或原因…',
  )
  await emit('state', { phase: 'idle' })
  await emit('transcript', { text: 'click Sunset', final: false })
  assert.equal(await $('voiceTranscript').innerText(), 'click Sunset')
  assert.equal(await $('prompt').getAttribute('placeholder'), staticPlaceholder)
  await emit('transcript', { text: '', final: true })
  assert.equal(await $('voiceTranscript').innerText(), listening)
  await emit('voicePreview', { name: 'clear' })
  await emit('voicePreview', mark)
  await emit('voicePreview', hint)
  await emit('voicePreview', { ...hint, x: 360 })
  assert.equal(await previews.count(), 1)
  await emit('voicePreview', { name: 'clearPreview' })
  assert.equal(await previews.count(), 0)
  assert.equal(await annotations.count(), 1)
  await $('prompt').fill('draft')
  assert.equal(await $('prompt').getAttribute('data-has-draft'), 'true')
  await emit('transcript', { text: 'click Sunset', final: false })
  await emit('voiceStage', 'planning')
  assert(await $('voiceStage').isHidden())
  assert.equal(await $('prompt').inputValue(), 'draft')
  assert.equal(await $('voiceTranscript').innerText(), 'click Sunset')
  await emit('transcript', { text: '', final: true })
  assert.equal(await $('prompt').inputValue(), 'draft')
  await $('prompt').fill('')
  assert.equal(await $('prompt').getAttribute('data-has-draft'), 'false')
  await emit('voicePreview', hint)
  await emit('state', { phase: 'review', id: 5, text: 'Check action', review: 'Confirm?' })
  await emit('voiceStage', 'located')
  await emit('voicePreview', hint)
  assert(await $('voiceStage').isHidden())
  assert(await $('review').isVisible())
  assert.equal(await $('why').textContent(), 'Confirm?')
  assert.equal(await previews.count(), 0)
  await emit('state', { phase: 'idle' })
  await emit('voicePreview', hint)
  await emit('endMic')
  assert.equal(await previews.count(), 0)
  assert.equal(await annotations.count(), 1)
  const config = await page.evaluate(() => window.applied)
  await page.setViewportSize({ width: 510, height: 720 })
  for (const override of [{ desktop: true, modelSlot: 'deepseek' }, { incremental: false }]) {
    await emit('configured', { ...config, ...override })
    await $('mic').click()
    await page.waitForSelector('#mic[aria-pressed="true"]')
    await emit('voicePreview', hint)
    assert.equal(await previews.count(), 0)
    if (override.desktop) {
      const height = () => $('dock').evaluate((node) => node.offsetHeight)
      const idle = await height()
      const text = ['Hello', '', '<em>literal</em>', 'X'.repeat(350), ...Array(15).fill('line')].join('\n')
      const send = { phase: 'review', text: '确认发送消息', messageReview: { recipient: 'Alex', text } }
      await emit('state', { ...send, id: 60 })
      assert.equal(await $('why').textContent(), text)
      assert(await $('why').evaluate((el) => {
        el.scrollTop = el.scrollHeight
        return getComputedStyle(el).whiteSpace === 'pre-wrap' && el.scrollTop > 0 && el.scrollWidth <= el.clientWidth
      }))
      assert.equal(await $('messageRecipient').innerText(), (lang === 'en' ? 'Recipient' : '收件人') + ' · Alex')
      assert.equal(await $('allow').innerText(), lang === 'en' ? 'Send message' : '确认发送')
      await emit('state', { ...send, id: 61 })
      assert.equal(await $('why').evaluate((el) => el.scrollTop), 0)
      await emit('state', { phase: 'review', id: 62, text: 'Check action', review: 'Confirm?' })
      assert(await $('messageRecipient').isHidden())
      assert.equal(await $('why').innerText(), 'Confirm?')
      await emit('state', { phase: 'running', text: 'test' })
      await $('pause').click()
      assert(await page.evaluate(() => window.calls.includes('pause')))
      await emit('state', { phase: 'paused', text: 'test' })
      assert(await $('resume').isVisible())
      await emit('state', { phase: 'idle' })
      for (const stage of ['preparing', 'planning', 'located', ...Object.keys(stages), '']) {
        await emit('voiceStage', stage)
        assert.equal(await height(), idle)
      }
      const compact = { phase: 'thinking', text: 'Click Sunset. '.repeat(12), compactVoice: true }
      for (const phase of ['running', 'review', 'done']) {
        await emit('state', { phase: 'idle' })
        await emit('state', compact)
        await emit('voiceStage', 'checking')
        assert.equal(await $('voiceStage').innerText(), stages.checking)
        await emit('voiceStage', '')
        assert.equal(await height(), idle)
        assert.equal(await $('feedback').getAttribute('data-phase'), 'thinking')
        assert(await $('feedback').isHidden())
        assert(await $('stop').isVisible())
        assert(await $('voiceStage').isVisible())
        assert.match(await $('voiceStage').innerText(), /Planning|正在规划/)
        await emit('state', { phase, text: 'Next', compactVoice: true })
        assert(await $('voiceStage').isHidden())
        assert(await $('feedback').isVisible())
        assert.equal(await $('review').isVisible(), phase === 'review')
      }
      // An earlier result can still occupy part of the captured screen.
      const previous = await height()
      assert(previous > idle)
      await emit('state', compact)
      assert.equal(await height(), previous)
      await $('stop').click()
      assert(await page.evaluate(() => window.calls.includes('stop')))
      await emit('cancel')
      assert(await $('voiceStage').isHidden())
      assert.equal(await height(), idle)
      await emit('state', { phase: 'thinking', text: 'Regular request' })
      assert(await $('feedback').isVisible())
      assert(await $('voiceStage').isHidden())
    }
    await emit('endMic')
  }
  for (const text of [
    '视觉核验未完成，已取消点击',
    '两次定位不一致，已取消点击',
    '正在核对点击位置…',
    '未知的执行模式',
    '所选模型不支持原生视觉',
    '屏幕帧已过期，请重新下令',
    '指令已更改，请核对已执行的步骤',
    '未能确认目标变化，请检查屏幕',
    '目标已变化，请重新下令',
    '无法确认后续步骤，请重新下令',
  ]) {
    await emit('state', { phase: 'error', text })
    const shown = await $('status').innerText()
    if (lang === 'en') assert.match(shown, /^[A-Za-z][^\p{Script=Han}]+$/u)
    else assert.equal(shown, text)
  }

  // A long answer must leave the paused controls visible within the fixed AX dock.
  await page.setViewportSize({ width: 360, height: 720 })
  await emit('configured', { ...config, desktop: true, modelSlot: 'deepseek', axTree: true })
  await page.evaluate(() => { window.calls.length = 0 })
  const answer = '<b>“resume”</b> '.repeat(40)
  await emit('state', { phase: 'paused', canRevise: true, followUp: true, text: answer })
  assert.equal(await $('status').textContent(), answer)
  assert.equal(await $('pausedLabel').innerText(), lang === 'en' ? 'Paused' : '已暂停')
  assert.equal(await $('revise').innerText(), lang === 'en' ? 'Revise' : '修改任务')
  assert.equal(await $('stopLabel').innerText(), lang === 'en' ? 'Stop' : '停止')
  assert(await $('resumeLabel').isVisible())
  assert(await $('feedback').evaluate((el) => el.scrollHeight <= el.clientHeight && el.scrollWidth <= el.clientWidth))
  assert(await $('status').evaluate((el) => {
    el.scrollTop = el.scrollHeight
    return el.scrollTop > 0 && el.scrollWidth <= el.clientWidth
  }))
  await emit('state', { phase: 'paused', canRevise: true, followUp: true, text: answer + '?' })
  assert.equal(await $('status').evaluate((el) => el.scrollTop), 0)
  await $('prompt').press('Enter')
  await $('revise').click()
  assert(await $('submit').isDisabled())
  await $('prompt').press('Enter')
  await $('prompt').fill('Active')
  await $('revise').click()
  assert.deepEqual(await page.evaluate(() => window.calls.filter((op) => op !== 'layout')), [])
  await $('prompt').press('Enter')
  assert.equal(await page.evaluate(() => window.submittedCommands.at(-1)), lang === 'en' ? 'Revise: Active' : '改口：Active')
  await emit('state', { phase: 'paused', followUp: true, text: answer })
  assert(await $('pausedLabel').isVisible())
  assert(await $('revise').isHidden())
  await $('prompt').press('Enter')
  await $('resume').press('Enter')
  await $('resume').press('Space')
  assert.deepEqual(await page.evaluate(() => window.calls.filter((op) => op !== 'layout')), ['submit', 'resume', 'resume'])
  await emit('state', { phase: 'idle' })
  assert.equal(await $('status').textContent(), '')
  assert(await $('revise').isHidden())
  await page.setViewportSize({ width: 510, height: 720 })

  // Exercise the offline canvas through its own submit path, without the IPC stub.
  const demo = await browser.newPage({ viewport: { width: 390, height: 844 } })
  try {
    await demo.goto(url)
    await demo.evaluate(() => {
      const workflow = { id: 'w', name: 'Test', scope: 'canvas', steps: [{ name: 'type', text: '{{title}}' }] }
      localStorage.setItem('skydive_workflows_v1', JSON.stringify({ version: 1, workflows: [workflow] }))
    })
    const prompt = demo.locator('#prompt')
    await prompt.fill('wait 1200; use forest')
    await prompt.press('Enter')
    await demo.waitForSelector('#feedback[data-phase="running"]')
    const question = lang === 'en' ? 'Can you run workflow Test?' : '能不能运行工作流 Test？'
    await prompt.fill(question)
    await prompt.press('Enter')
    await prompt.press('Enter')
    assert(await demo.locator('#workflowsPanel').isHidden())
    assert(await demo.locator('#pausedLabel').isVisible())
    assert(await demo.locator('#resumeLabel').isVisible())
    await demo.locator('#stop').press('Enter')
    await prompt.fill('run workflow Test')
    await prompt.press('Enter')
    assert(await demo.locator('#wfParamFields input').isVisible())
  } finally {
    await demo.close()
  }

  // The fast visual preset enables spoken steps. Prelocating screen
  // controls before speech always requires its own explicit consent.
  await page.goto(url)
  await openPractice(page)
  await $('config').click()
  await $('mode').selectOption('chat')
  assert(await $('continuous').isChecked())
  await $('mode').selectOption('deepseek')
  assert(await $('continuous').isChecked())
  assert(await $('prelocate').isHidden())
  await $('target').selectOption('desktop')
  assert(await $('continuous').isChecked())
  assert(await $('prelocate').isVisible())
  const prelocateNote = await $('prelocateNote').innerText()
  assert.match(prelocateNote, lang === 'en' ? /microphone sends one screenshot/ : /打开麦克风.*一张截图/)
  assert.match(
    prelocateNote,
    lang === 'en' ? /same model.*charges.*30 seconds.*approval/ : /同一模型.*费用.*30 秒.*确认/,
  )
  assert.equal(await $('prelocate').isChecked(), false)
  await $('prelocate').check()
  await $('quick').uncheck()
  assert.equal(await $('prelocate').isChecked(), false)
  await $('prelocate').check()
  await $('crop').click()
  assert.equal(await $('prelocate').isChecked(), false)
  assert(await $('continuous').isChecked())
  await $('prelocate').check()
  await $('continuous').uncheck()
  await $('fullScreen').click()
  assert.equal(await $('prelocate').isChecked(), false)
  assert(!(await $('continuous').isChecked()))
  await $('continuous').check()
  await $('guide').check()
  await $('continuous').check()
  assert(await $('prelocate').isHidden())
  await $('guide').uncheck()
  assert.equal(await $('continuous').isChecked(), false)
  await $('continuous').check()
  await $('prelocate').check()
  await $('mode').selectOption('chat')
  assert(await $('prelocate').isHidden())
  assert.equal(await $('prelocate').isChecked(), false)
  await $('mode').selectOption('deepseek')
  await $('continuous').uncheck()
  await $('brain').selectOption('dual')
  assert(await $('askPolicyBox').isVisible())
  assert.equal(await $('askPolicy').locator('[value=turbo]').isDisabled(), true)
  await $('askPolicy').selectOption('always')
  await $('brain').selectOption('single')
  assert.equal(await $('askPolicy').inputValue(), 'always')
  assert.equal(await $('askPolicy').locator('[value=turbo]').isDisabled(), false)
  await $('askPolicy').selectOption('turbo')
  // Changing scope clears Turbo back to saved preference.
  await $('crop').click()
  assert.notEqual(await $('askPolicy').inputValue(), 'turbo')
  await $('fullScreen').click()
  await $('continuous').check()
  await $('prelocate').check()
  await $('continuous').uncheck()
  assert(await $('prelocate').isHidden())
  await $('continuous').check()
  assert.equal(await $('prelocate').isChecked(), false)
  await $('askPolicy').selectOption('smart')
  await $('prelocate').check()
  await $('apply').click()
  const consent = await page.evaluate(() => window.applied)
  assert(consent.continuous && consent.incremental && consent.desktop && consent.askPolicy === 'smart')
  assert(consent.prelocate && !consent.localOcr)
  assert.equal(consent.countdown, false)
  assert.equal(consent.modelSlot, 'deepseek')
  assert.equal(consent.speed, 'fast')
  await $('config').click()
  await $('advanced').locator('summary').click()
  assert(await $('continuous').isChecked())
  assert.equal(await $('askPolicy').inputValue(), 'smart')
  assert.equal(await $('prelocate').isChecked(), false)
  await $('askPolicy').selectOption('always')
  await $('continuous').uncheck()
  await $('apply').click()
  assert.equal(await page.evaluate(() => window.applied.askPolicy), 'always')
  assert(
    await page.evaluate(
      () => !window.applied.prelocate && !window.applied.continuous && window.applied.incremental,
    ),
  )
  await page.evaluate(() => localStorage.removeItem('askPolicy'))
  await $('config').click()
  await $('doctorBox').locator('summary').click()
  const doctorItem = (id) => page.locator('#doctorList .doctorItem[data-check="' + id + '"]')
  await doctorItem('speech').waitFor()
  assert.equal(await page.locator('#doctorList .doctorItem').count(), doctorReport.checks.length)
  const speechFix = doctorReport.checks.find((c) => c.id === 'speech').fix
  assert.equal(await doctorItem('speech').locator('.doctorFix').textContent(), speechFix)
  assert.equal(await doctorItem('speech').locator('button').count(), 0)
  const accessFix = doctorReport.checks.find((c) => c.id === 'accessibility').fix
  assert.equal(await doctorItem('accessibility').locator('.doctorFix').textContent(), accessFix)
  const accessBtn = doctorItem('accessibility').locator('button')
  assert.equal(await accessBtn.textContent(), lang === 'en' ? 'Open Settings' : '打开系统设置')
  await accessBtn.click()
  const micFix = doctorReport.checks.find((c) => c.id === 'microphone').fix
  assert.equal(await doctorItem('microphone').locator('.doctorFix').textContent(), micFix)
  await doctorItem('microphone').locator('button').click()
  assert.deepEqual(await page.evaluate(() => window.openedSettings), [
    MAC_SETTINGS_URLS.accessibility,
    MAC_SETTINGS_URLS.microphone,
  ])
  assert.equal(await doctorItem('screen').locator('.doctorFix').count(), 0)
  assert.equal(await doctorItem('screen').locator('button').count(), 0)
  assert.equal(await doctorItem('tesseract').locator('.doctorFix').count(), 0)
  assert.equal(await doctorItem('node').locator('.doctorFix').count(), 0)
  const modelsFix = doctorReport.checks.find((c) => c.id === 'models').fix
  assert.equal(await doctorItem('models').locator('.doctorFix').textContent(), modelsFix)
  assert.equal(await $('settings').evaluate((el) => el.scrollWidth <= el.clientWidth), true)
  await $('refreshDoctor').click()
  await doctorItem('escaped').waitFor()
  assert.equal(await page.locator('#doctorList .doctorItem').count(), 2)
  assert.equal(await doctorItem('blank').locator('.doctorFix').count(), 0)
  assert.equal(
    await doctorItem('escaped').locator('.doctorFix').textContent(),
    '<img src=x onerror=alert(1)>',
  )
  assert.equal(await doctorItem('escaped').locator('.doctorFix img').count(), 0)

  // Losing a selected display must never silently widen a crop to the primary screen.
  const displays = [
    { id: 1, primary: true, bounds: { x: 0, y: 0, width: 1440, height: 900 }, scaleFactor: 2 },
    { id: 2, primary: false, label: 'Side', bounds: { x: -1440, y: 0, width: 1440, height: 900 }, scaleFactor: 1 },
  ]
  async function verifyDisplayScope(display, crop, clear, ax, policy, start) {
    await $(display).selectOption('2')
    const grant = async () => {
      await $(ax).check()
      await $(policy).selectOption('turbo')
    }
    const revoked = async () => {
      assert.equal(await $(ax).isChecked(), false)
      assert.notEqual(await $(policy).inputValue(), 'turbo')
    }
    await grant()
    await $(crop).click()
    await revoked()
    await grant()
    await $(clear).click()
    await revoked()
    await grant()
    await $(display).selectOption('1')
    await revoked()
    await $(display).selectOption('2')
    await $(crop).click()
    await grant()
    await emit('displays', [displays[0]])
    await revoked()
    assert.equal(await $(display).inputValue(), '')
    assert(await $(start).isDisabled())
    await emit('displays', displays)
    assert(await $(start).isDisabled())
    await $(display).selectOption('2')
    await revoked()
    assert(await $(clear).isHidden())
    assert(await $(start).isEnabled())
  }

  // 3B + 3A-3: AX opt-in consent, streaming AX coexistence (only prelocate disabled), dual+AX disabled with reason, scope revocation, and stable approval dock height.
  await page.goto(url)
  await page.waitForSelector('body[data-ready=yes]')
  await desktopOptions()
  assert(await $('launchAx').isVisible())
  assert.equal(await $('launchAx').isChecked(), false)
  // Switching to dual keeps AX visible but disabled with an explanation.
  await $('brainDual').click()
  assert(await $('launchAx').isDisabled())
  assert(await $('launchAxNote').isVisible())
  assert.match(await $('launchAxNote').innerText(), lang === 'en' ? /single-brain only/i : /仅支持单脑/)
  await $('brainSingle').click()
  assert(!(await $('launchAx').isDisabled()))
  assert(await $('launchAxNote').isHidden())
  await emit('displays', displays)
  await verifyDisplayScope('launchDisplay', 'launchCrop', 'launchFullScreen', 'launchAx', 'launchAskPolicy', 'launchStart')
  assert.match(await $('launchDisclosure').innerText(), /Side/)
  await $('launchAx').check()
  assert(await $('launchPrelocate').isHidden())
  assert.match(await $('launchDisclosure').innerText(), /DeepSeek/)
  assert.match(await $('launchDisclosure').innerText(), lang === 'en' ? /control names/ : /名称、父级上下文/)
  assert.match(await $('launchDisclosure').innerText(), lang === 'en' ? /Accessibility permission/ : /辅助功能权限/)
  // Returning from macOS Settings updates both the badge and the existing AX consent text.
  await page.evaluate(() => { window.mockTrialPermDeny = true })
  await $('launchStart').click()
  await $('launchError').waitFor()
  assert.match(await $('launchError').innerText(), /Accessibility|辅助功能/)
  await $('launchPermissions').getByRole('button', { name: /Finder|访达/ }).click()
  assert.equal(await page.evaluate(() => window.calls.at(-1)), 'revealMacApp')
  const attempts = () => page.evaluate(() => window.calls.filter(op => op === 'configure').length)
  const deniedAttempts = await attempts()
  await page.evaluate(() => {
    // An older denial must not replace a newer grant.
    window.macPermissions = new Promise(resolve => { window.finishOldCheck = resolve })
    window.dispatchEvent(new Event('focus'))
    window.macPermissions = { accessibility: true, screen: false }
    window.dispatchEvent(new Event('focus'))
  })
  await page.evaluate(() => window.finishOldCheck({ accessibility: false, screen: true }))
  assert.match(await $('launchPermissions').innerText(), /✓ (Accessibility|辅助功能)/)
  assert.match(await $('launchPermissions').innerText(), /(Screen Recording|屏幕录制) ↗/)
  assert(await $('launchError').isHidden(), 'The old Accessibility denial must disappear once granted')
  assert.doesNotMatch(await $('launchDisclosure').innerText(), /Accessibility permission|辅助功能权限/)
  assert(await $('launchAx').isChecked())
  assert.equal(await attempts(), deniedAttempts)
  const recheck = $('launchPermissions').getByRole('button', { name: /Re-check|重新检查/ })
  await page.evaluate(() => {
    window.macPermissions = { accessibility: false, screen: true }
  })
  await recheck.click()
  assert.match(await $('launchDisclosure').innerText(), /Accessibility permission|辅助功能权限/)
  await page.evaluate(() => {
    window.mockTrialPermDeny = false
    window.macPermissions = { accessibility: true, screen: true }
  })
  await recheck.click()
  assert.equal(await $('launchPermissions').locator('button').count(), 0)
  assert.equal(await attempts(), deniedAttempts)
  await $('launchStart').click()
  await page.waitForSelector('body.desktop.ax-stable')
  const launchAxApplied = await page.evaluate(() => window.applied)
  assert.equal(launchAxApplied.displayId, 2)
  assert.equal(launchAxApplied.region, null)
  assert.notEqual(launchAxApplied.askPolicy, 'turbo')
  assert.equal(launchAxApplied.axTree, true)
  assert.equal(launchAxApplied.incremental, true)
  assert.equal(launchAxApplied.continuous, true)
  assert.equal(launchAxApplied.prelocate, false)
  assert.match(await $('scope').innerText(), /AX/)
  // Never persisted in localStorage.
  assert(!(await page.evaluate(() => JSON.stringify(localStorage).includes('axTree'))))

  // 3A-3: Simulate bottom-edge panel placement, long prompt & review text, mouse & keyboard confirmation.
  await page.setViewportSize({ width: 510, height: 720 })
  await emit('configured', { ...launchAxApplied, region: { width: 640, height: 480 } })
  const dockHeight = () => $('dock').evaluate((el) => Math.ceil(el.getBoundingClientRect().height))
  const reserved = await dockHeight()
  assert(reserved > 0)
  // Simulate workArea bottom-edge clamping using reported layout heights.
  const workAreaBottom = 900
  const startY = workAreaBottom - reserved
  const clampY = (h) => Math.min(startY, workAreaBottom - h)
  await page.evaluate(() => {
    window.layouts = []
    window.reviewed = []
  })
  const longText =
    lang === 'en'
      ? 'Click the Save button inside the Profile row of Window A even when this status banner wraps across multiple lines. '.repeat(4)
      : '点击窗口 A 个人资料行里的保存按钮，即使状态栏和确认文案非常长并且换行显示也不能改变面板高度。'.repeat(4)

  // Cycle 1: mouse confirmation.
  await emit('state', { phase: 'thinking', text: longText })
  assert.equal(await dockHeight(), reserved)
  assert.equal(clampY(await dockHeight()), startY)
  await emit('state', { phase: 'review', id: 41, text: longText, review: longText, countdownMs: 0 })
  assert.equal(await dockHeight(), reserved)
  assert.equal(clampY(await dockHeight()), startY)
  await $('allow').click()
  assert.deepEqual(await page.evaluate(() => window.reviewed.at(-1)), { id: 41, accept: true, verifyInput: false })
  await emit('state', { phase: 'thinking', text: '正在核对目标…', checkingTarget: true })
  assert.equal(await dockHeight(), reserved)
  await emit('state', { phase: 'running', text: '点击 (340, 225)' })
  assert.equal(await dockHeight(), reserved)
  await emit('state', { phase: 'done', text: '已完成' })
  assert.equal(await dockHeight(), reserved)

  // Cycle 2: keyboard Enter confirmation from prompt bar.
  await emit('state', { phase: 'review', id: 42, text: '点击 (340, 225)', review: longText, countdownMs: 0 })
  assert.equal(await dockHeight(), reserved)
  await page.evaluate(() => document.activeElement.blur())
  await page.keyboard.press('Enter')
  assert.equal(await page.evaluate(() => window.reviewed.length), 1)
  await $('prompt').focus()
  await page.keyboard.press('Enter')
  assert.deepEqual(await page.evaluate(() => window.reviewed.at(-1)), { id: 42, accept: true, verifyInput: false })
  assert.equal(await dockHeight(), reserved)

  // Windows text verification is explicit and belongs to one approval only.
  await emit('state', { phase: 'review', id: 43, text: '输入文字', verifyInputAvailable: true })
  assert(await $('verifyInputOption').isVisible())
  assert.equal(await $('verifyInput').isChecked(), false)
  await $('verifyInput').check()
  await $('allow').click()
  assert.deepEqual(await page.evaluate(() => window.reviewed.at(-1)), { id: 43, accept: true, verifyInput: true })
  await emit('state', { phase: 'review', id: 44, text: '输入文字', verifyInputAvailable: true })
  assert.equal(await $('verifyInput').isChecked(), false)

  // Settings scope/model/region changes revoke AX opt-in so consent is never inherited; streaming AX keeps incremental/continuous while disabling prelocate.
  await page.evaluate(() => { window.macPermissions = { accessibility: false, screen: true } })
  await $('config').click()
  assert(await $('localAx').isVisible())
  assert.match(await $('localAxNote').innerText(), /Accessibility permission|辅助功能权限/)
  await page.evaluate(() => {
    window.macPermissions = { accessibility: true, screen: true }
    window.dispatchEvent(new Event('focus'))
  })
  assert.doesNotMatch(await $('localAxNote').innerText(), /Accessibility permission|辅助功能权限/)
  assert.equal(await $('localAx').isChecked(), false)
  assert(await $('axTree').isVisible())
  assert.equal(await $('axTree').isChecked(), true)
  await $('advanced').locator('summary').click()
  await verifyDisplayScope('display', 'crop', 'fullScreen', 'axTree', 'askPolicy', 'apply')
  await $('localAx').check()
  assert.equal(await $('axTree').isChecked(), false)
  await $('axTree').check()
  await $('crop').click()
  assert.equal(await $('axTree').isChecked(), false)
  assert.equal(await $('localAx').isChecked(), false)
  await $('axTree').check()
  assert.equal(await $('incremental').isChecked(), true)
  assert.equal(await $('continuous').isChecked(), true)
  assert(await $('prelocateBox').isHidden())
  await $('fullScreen').click()
  assert.equal(await $('axTree').isChecked(), false)
  assert.equal(await $('localAx').isChecked(), false)
  await $('axTree').check()
  await $('brain').selectOption('dual')
  assert(await $('axTree').isDisabled())
  assert.equal(await $('axTree').isChecked(), false)
  assert.match(await $('axNote').innerText(), lang === 'en' ? /single-brain only/i : /仅支持单脑/)
  await $('brain').selectOption('single')
  await $('localAx').check()
  // Enabling localAx never auto-enables axTree, and localAx works in local (keyless) mode too.
  assert.equal(await $('axTree').isChecked(), false)
  await $('mode').selectOption('local')
  assert(await $('localAx').isVisible())
  assert.equal(await $('localAx').isChecked(), true)
  assert(await $('axBox').isHidden())
  await $('mode').selectOption('chat')
  assert.equal(await $('axTree').isChecked(), false)
  await $('axTree').check()
  assert.match(await $('axNote').innerText(), /127\.0\.0\.1:8080/)
  await $('apply').click()
  const chatAxApplied = await page.evaluate(() => window.applied)
  assert.equal(chatAxApplied.displayId, 2)
  assert.equal(chatAxApplied.region, null)
  assert.notEqual(chatAxApplied.askPolicy, 'turbo')
  assert.equal(chatAxApplied.localAx, true)
  assert.equal(chatAxApplied.axTree, true)
  assert.equal(chatAxApplied.modelSlot, 'chat')
  assert.equal(chatAxApplied.incremental, true)
  assert.equal(chatAxApplied.continuous, true)
  assert.equal(chatAxApplied.prelocate, false)
  assert(!(await page.evaluate(() => JSON.stringify(localStorage).includes('localAx'))))

  // F6: Launch screen Guide only toggle, askPolicy row visibility, legacy migration, bilingual copy and configure payload.
  await page.evaluate(() => {
    localStorage.removeItem('askPolicy')
    localStorage.removeItem('autoOrdinary')
  })
  await page.setViewportSize({ width: 1120, height: 820 })
  await page.goto(url)
  await page.waitForSelector('body[data-ready=yes]')
  await desktopOptions()
  assert(await $('launchGuideRow').isVisible())
  assert.equal((await $('launchGuideRow').innerText()).trim(), lang === 'en' ? 'Guide only' : '只标注，不操作')
  assert.equal(await $('launchGuide').isChecked(), false)
  assert(await $('launchAskPolicyRow').isVisible())
  assert.equal(await $('launchAskPolicy').inputValue(), 'smart')
  assert(await $('launchPrelocateRow').isVisible())
  const normalDisclosure = await $('launchDisclosure').innerText()
  const normalStart = await $('launchStart').innerText()
  assert.equal(
    normalStart.trim(),
    lang === 'en' ? 'Allow screenshots and desktop control' : '允许截图并开启桌面控制',
  )
  assert.equal(await page.locator('#launchStart svg').count(), 1)
  await $('launchPrelocate').check()
  await $('launchGuide').check()
  assert(await $('launchAskPolicyRow').isHidden())
  assert(await $('launchPrelocateRow').isHidden())
  assert.equal(await $('launchPrelocate').isChecked(), false)
  const guideDisclosure = await $('launchDisclosure').innerText()
  assert.match(guideDisclosure, /DeepSeek/)
  assert.match(
    guideDisclosure,
    lang === 'en' ? /only draw annotations.*without clicking or typing/i : /只会.*绘制标注.*不会点击或输入/,
  )
  const guideStart = await $('launchStart').innerText()
  assert.match(
    guideStart,
    lang === 'en' ? /annotations only.*no clicking or typing/i : /仅绘制标注.*不点击或输入/,
  )
  assert.equal(await page.locator('#launchStart svg').count(), 1)
  await $('launchGuide').uncheck()
  assert(await $('launchAskPolicyRow').isVisible())
  assert.equal(await $('launchAskPolicy').inputValue(), 'smart')
  assert(await $('launchPrelocateRow').isVisible())
  assert.equal(await $('launchPrelocate').isChecked(), false)
  assert.equal(await $('launchDisclosure').innerText(), normalDisclosure)
  assert.equal(await $('launchStart').innerText(), normalStart)
  await $('brainDual').click()
  assert(await $('launchAskPolicyRow').isVisible())
  assert.equal(await $('launchAskPolicy').locator('[value=turbo]').isDisabled(), true)
  assert(await $('launchPrelocateRow').isVisible())
  await $('launchGuide').check()
  assert(await $('launchAskPolicyRow').isHidden())
  assert(await $('launchPrelocateRow').isHidden())
  await $('launchGuide').uncheck()
  assert(await $('launchAskPolicyRow').isVisible())
  assert(await $('launchPrelocateRow').isVisible())
  await $('brainSingle').click()
  await $('launchGuide').check()
  await $('launchStart').click()
  await page.waitForSelector('body.desktop')
  const guideApplied = await page.evaluate(() => window.applied)
  assert.equal(guideApplied.guide, true)
  assert.equal(guideApplied.prelocate, false)
  assert.equal(guideApplied.askPolicy, 'always')
  assert.match(await $('scope').innerText(), lang === 'en' ? /Guide only/ : /仅标注/)
  await $('leave').click()
  await page.setViewportSize({ width: 1120, height: 820 })
  assert(await $('launch').isVisible())
  await desktopOptions()
  assert.equal(await $('launchGuide').isChecked(), false)
  assert(await $('launchAskPolicyRow').isVisible())
  assert(await $('launchPrelocateRow').isVisible())
  assert.equal(await $('launchStart').innerText(), normalStart)
  await $('launchStart').click()
  await page.waitForSelector('body.desktop')
  assert.equal(await page.evaluate(() => window.applied.guide), false)

  // Legacy autoOrdinary='off' migrates to always (preserving user intent), and Guide-only must not clobber saved preference.
  await page.evaluate(() => {
    localStorage.removeItem('askPolicy')
    localStorage.setItem('autoOrdinary', 'off')
  })
  await page.goto(url + '&fresh')
  await page.waitForSelector('body[data-ready=yes]')
  await desktopOptions()
  assert.equal(await $('launchAskPolicy').inputValue(), 'always')
  assert.match(await $('launchPolicyHint').innerText(), lang === 'en' ? /Migrated/i : /已按原有确认习惯迁移/)
  await $('launchGuide').check()
  assert(await $('launchAskPolicyRow').isHidden())
  await $('launchKey').fill('dummy-local-fixture')
  await $('launchStart').click()
  await page.waitForSelector('body.desktop')
  assert.equal(await page.evaluate(() => window.applied.guide), true)
  assert.equal(await page.evaluate(() => window.applied.askPolicy), 'always')
  assert.equal(await page.evaluate(() => window.applied.modelSlot), 'primary')
  assert.equal(await page.evaluate(() => window.saved.provider), 'openai')
  assert.equal(await page.evaluate(() => localStorage.getItem('autoOrdinary')), 'off')
  assert.equal(await page.evaluate(() => localStorage.getItem('askPolicy')), null)
  await page.evaluate(() => {
    localStorage.removeItem('autoOrdinary')
    localStorage.removeItem('askPolicy')
  })

  // F7: Microphone device picker inside #advanced (enumeration, localization, persistence, devicechange, fallback).
  await page.goto(url)
  await openPractice(page)
  await $('config').click()
  assert(await $('micDeviceBox').isVisible())
  assert.equal(
    await page.locator('label[for="micDevice"]').textContent(),
    lang === 'en' ? 'Microphone' : '麦克风',
  )
  await page.waitForFunction(() => document.querySelectorAll('#micDevice option').length === 4)
  const micOptions = await $('micDevice').evaluate((el) =>
    [...el.options].map((opt) => ({ value: opt.value, text: opt.textContent })),
  )
  assert.deepEqual(micOptions, [
    { value: '', text: lang === 'en' ? 'System default' : '系统默认' },
    { value: 'usb-1', text: 'USB Studio Microphone (Very Long Hardware Descriptor 0x1234)' },
    { value: 'mic-2', text: lang === 'en' ? 'Microphone 2' : '麦克风 2' },
    { value: 'xss-mic', text: '<img src=x onerror=alert(1)>' },
  ])
  assert.equal(await page.locator('#micDevice img').count(), 0)
  assert.equal(await $('settings').evaluate((el) => el.scrollWidth <= el.clientWidth), true)
  await $('micDevice').selectOption('usb-1')
  assert.equal(await page.evaluate(() => localStorage.getItem('micDeviceId')), 'usb-1')
  await $('closeSettings').click()
  await $('mic').click()
  await page.waitForSelector('#mic[aria-pressed="true"]')
  assert.deepEqual(await page.evaluate(() => window.micOpens.at(-1)), { rate: 16000, deviceId: 'usb-1' })
  await emit('endMic')

  // Reloading preserves the chosen microphone and devicechange updates options live.
  await page.goto(url)
  await openPractice(page)
  await $('config').click()
  await page.waitForFunction(() => document.querySelector('#micDevice').value === 'usb-1')
  await page.evaluate(() => {
    window.mockMediaDevices = [
      { kind: 'audioinput', deviceId: 'usb-1', label: 'USB Studio Microphone (Very Long Hardware Descriptor 0x1234)' },
      { kind: 'audioinput', deviceId: 'bt-headset', label: 'Bluetooth Headset' },
    ]
    window.dispatchDeviceChange()
  })
  await page.waitForFunction(() =>
    [...document.querySelector('#micDevice').options].some((o) => o.value === 'bt-headset'),
  )
  assert.equal(await $('micDevice').inputValue(), 'usb-1')
  await $('closeSettings').click()

  // Unavailable saved device triggers fallback to default audio and clears saved micDeviceId.
  await page.evaluate(() => {
    window.mockMicFallback = true
  })
  await $('mic').click()
  await page.waitForSelector('#mic[aria-pressed="true"]')
  assert.deepEqual(await page.evaluate(() => window.micOpens.at(-1)), { rate: 16000, deviceId: 'usb-1' })
  assert.equal(await page.evaluate(() => localStorage.getItem('micDeviceId')), null)
  assert.equal(await $('micDevice').inputValue(), '')
  await emit('endMic')
  await page.evaluate(() => {
    window.mockMicFallback = false
  })
  await $('mic').click()
  await page.waitForSelector('#mic[aria-pressed="true"]')
  assert.deepEqual(await page.evaluate(() => window.micOpens.at(-1)), { rate: 16000, deviceId: '' })
  await emit('endMic')

  // F8: Offline speech warmup & opt-in local TTS toggles + instant barge-in stop button & Escape.
  await $('config').click()
  assert(await $('speechWarmupBox').isVisible())
  assert.equal(await $('speechWarmup').isChecked(), true)
  assert(await $('ttsSection').isVisible())
  assert.equal(await $('ttsEnabled').isChecked(), false)
  assert(await $('ttsHeadphonesBox').isHidden())
  await $('ttsEnabled').check()
  assert(await $('ttsHeadphonesBox').isVisible())
  assert.equal(await $('ttsHeadphones').isChecked(), false)
  assert.equal(await page.evaluate(() => window.speechPrefs?.ttsEnabled), true)
  await $('ttsHeadphones').check()
  assert.equal(await page.evaluate(() => window.speechPrefs?.ttsHeadphones), true)
  await $('speechWarmup').uncheck()
  assert.equal(await page.evaluate(() => window.speechPrefs?.speechWarmup), false)
  await $('closeSettings').click()

  assert(await $('stopTts').isHidden())
  await emit('ttsState', { available: true, enabled: true, headphones: true, speaking: true })
  assert(await $('stopTts').isVisible())
  await $('stopTts').click()
  assert(await $('stopTts').isHidden())
  assert.equal(await page.evaluate(() => window.ttsStops), 1)

  await emit('ttsState', { available: true, enabled: true, headphones: true, speaking: true })
  assert(await $('stopTts').isVisible())
  await page.keyboard.press('Escape')
  assert(await $('stopTts').isHidden())
  assert.equal(await page.evaluate(() => window.ttsStops), 2)

  // Entering Moon Beat Studio or clicking Home while TTS is speaking immediately stops playback.
  await emit('ttsState', { available: true, enabled: true, headphones: true, speaking: true })
  assert(await $('stopTts').isVisible())
  await $('openStudio').click()
  assert(await $('stopTts').isHidden())
  assert.equal(await page.evaluate(() => window.ttsStops), 3)
  await $('studioPrompt').press('Escape')
  await $('moonStudio').waitFor({ state: 'hidden', timeout: 2000 })

  await emit('ttsState', { available: true, enabled: true, headphones: true, speaking: true })
  assert(await $('stopTts').isVisible())
  await $('home').click()
  assert(await $('stopTts').isHidden())
  assert.equal(await page.evaluate(() => window.ttsStops), 4)
  await openPractice(page)

  // Reset speech preferences so localStorage stays clean.
  await page.evaluate(() => {
    localStorage.removeItem('speechWarmup')
    localStorage.removeItem('ttsEnabled')
    localStorage.removeItem('ttsHeadphones')
  })

  // Gemini Live UI: off by default, explicit disclosure, separate voice & screen share controls.
  await $('config').click()
  assert(await $('liveBox').isVisible())
  await $('liveBox').locator('summary').click()
  // The setup entry must work before Qwen is configured, without starting Live.
  await $('liveProvider').selectOption('qwen')
  assert(await $('qwenForm').isVisible())
  assert.equal(await $('qwenKey').getAttribute('type'), 'password')
  await $('qwenKey').fill('sk-test-only')
  await $('qwenWorkspace').fill('ws-test')
  const beforeTest = await page.evaluate(() => window.calls.length)
  await $('testQwen').click()
  assert.match(await $('qwenResult').innerText(), /test passed|测试通过/)
  const calls = await page.evaluate((i) => window.calls.slice(i), beforeTest)
  assert.deepEqual(calls.filter((op) => op !== 'layout'), ['testQwenConnection'])
  assert(await $('liveVoiceToggle').isDisabled())
  assert(await $('liveScreenToggle').isDisabled())
  await $('liveProvider').selectOption('gemini')
  assert.equal(await $('qwenKey').inputValue(), '')
  const disclosure = await $('liveDisclosure').textContent()
  assert.match(disclosure, /Google Gemini/i)
  assert.match(disclosure, /16\s*kHz/i)
  assert.match(disclosure, lang === 'en' ? /charges|fee/i : /费用/)
  assert.match(disclosure, lang === 'en' ? /screen sharing/i : /画面/)
  assert.equal(await $('liveScreenToggle').isDisabled(), true)
  assert.equal(await $('liveScreenToggle').isChecked(), false)
  // Start voice first (without desktop control -> screen share remains disabled).
  await $('liveVoiceToggle').click()
  await page.waitForFunction(() => (window.liveStarts?.length ?? 0) === 1)
  assert.equal(await page.evaluate(() => window.liveStarts[0].consent), true)
  assert.equal(await $('liveScreenToggle').isDisabled(), true)
  // Enter desktop control in local mode first -> cloud Live screen share MUST stay disabled!
  await $('target').selectOption('desktop')
  await $('apply').click()
  await page.waitForSelector('body.desktop')
  await $('config').click()
  await $('liveBox').locator('summary').click()
  assert.equal(await $('liveScreenToggle').isDisabled(), true)
  // Switch to vision mode -> cloud Live screen share is now allowed separately.
  await emit('displays', displays)
  await $('display').selectOption('2')
  await $('mode').selectOption('deepseek')
  await $('apply').click()
  await $('config').click()
  await $('liveBox').locator('summary').click()
  assert.match(await $('liveDisclosure').innerText(), /Side/)
  assert.doesNotMatch(await $('liveDisclosure').innerText(), /主屏|primary screen/i)
  await emit('displays', [displays[0]])
  assert.equal(await $('liveScreenToggle').isDisabled(), true)
  assert.match(await $('liveDisclosure').innerText(), /屏幕不可用|display unavailable/i)
  await emit('displays', displays)
  assert.equal(await $('liveScreenToggle').isDisabled(), false)
  await $('liveScreenToggle').check()
  await page.waitForFunction(() => (window.liveShares?.length ?? 0) === 1)
  assert.deepEqual(await page.evaluate(() => window.liveShares[0]), { enabled: true, consent: true })
  assert.equal(await $('liveScreenToggle').isChecked(), true)
  assert.equal(await $('panelLive').isVisible(), true)
  // Stale-turn audio chunk after liveAudioStop must not throw or re-trigger playback.
  await emit('liveAudioStop', { reason: 'barge_in' })
  await emit('liveAudioChunk', { sessionId: 'live-ui-1', turnId: 't1', sampleRate: 24000, data: 'AAAA' })
  await emit('liveAudioChunk', { sessionId: 'live-ui-old', turnId: 't0', sampleRate: 24000, data: 'AAAA' })
  // Paused-state UI in floating bar: interrupted while speaking, redacted detail, transcript guard, uncertain warning, unclear intent choices.
  await $('closeSettings').click()
  await emit('liveState', {
    provider: 'gemini',
    state: 'ready',
    ready: true,
    sessionId: 'live-ui-1',
    turnId: 't2',
    screenSharing: true,
    speaking: false,
    micActive: true,
    paused: {
      active: true,
      reason: 'barge_in',
      wasSpeaking: true,
      goal: 'Choose Completed token=sk-secretvalue1234',
      pendingAction: 'Click Completed',
      uncertain: false,
      unclearIntent: false,
    },
  })
  assert(await $('feedback').isVisible())
  assert(await $('livePaused').isVisible())
  assert.equal(await $('feedback').getAttribute('data-live-paused'), 'true')
  assert.equal(await $('panelLive').getAttribute('data-paused'), 'true')
  assert(await $('livePausedBadge').isVisible())
  assert.match(await $('livePausedBadge').innerText(), lang === 'en' ? /interrupted while speaking/i : /播报已打断/)
  const pausedDetailText = await $('livePausedDetail').innerText()
  assert.match(pausedDetailText, /Choose Completed/)
  assert.match(pausedDetailText, /\[redacted\]/)
  assert.doesNotMatch(pausedDetailText, /sk-secretvalue1234/)
  assert(await $('livePausedWarning').isHidden())
  assert(await $('livePausedChoiceHint').isHidden())
  assert.equal(await $('feedback').evaluate((el) => el.scrollWidth <= el.clientWidth), true)
  // Late liveTranscript must NOT overwrite the active paused banner.
  await emit('liveTranscript', { provider: 'gemini', role: 'model', text: 'Late transcript chunk' })
  assert(await $('livePaused').isVisible())
  assert.equal(await $('livePausedDetail').innerText(), pausedDetailText)
  assert.doesNotMatch(await $('status').innerText(), /Late transcript chunk/)
  // Uncertain effect warning when paused.uncertain is true.
  await emit('liveState', {
    provider: 'gemini',
    state: 'ready',
    ready: true,
    sessionId: 'live-ui-1',
    turnId: 't2',
    screenSharing: true,
    speaking: false,
    micActive: true,
    paused: {
      active: true,
      reason: 'interrupted_in_flight',
      wasSpeaking: false,
      goal: 'Choose Completed',
      pendingAction: 'Click Completed',
      uncertain: true,
      unclearIntent: false,
    },
  })
  assert(await $('livePausedWarning').isVisible())
  assert(await $('liveContinue').isDisabled())
  assert(await $('liveRevise').isDisabled())
  assert.match(await $('livePausedWarning').innerText(), lang === 'en' ? /already taken effect/i : /部分生效/)
  // Unclear intent shows explicit choice prompt, Enter does NOT auto-resume, buttons dispatch without toggling mic/screen/provider.
  await emit('liveState', {
    provider: 'gemini',
    state: 'ready',
    ready: true,
    sessionId: 'live-ui-1',
    turnId: 't2',
    screenSharing: true,
    speaking: false,
    micActive: true,
    paused: {
      active: true,
      reason: 'unclear_intent',
      wasSpeaking: false,
      goal: 'Choose Completed',
      pendingAction: 'Click Completed',
      uncertain: false,
      unclearIntent: true,
    },
  })
  assert(await $('livePausedChoiceHint').isVisible())
  assert.equal(await $('livePaused').getAttribute('data-unclear'), 'true')
  assert(await $('liveContinue').isVisible())
  assert(await $('liveRevise').isVisible())
  assert(await $('liveStopPaused').isVisible())
  const beforeChoice = await page.evaluate(() => ({
    micOpens: window.micOpens?.length ?? 0,
    liveShares: window.liveShares?.length ?? 0,
    liveStarts: window.liveStarts?.length ?? 0,
  }))
  const choices = () => page.evaluate(() => window.liveChoices || [])
  const otherSubmissions = () => page.evaluate(() => window.calls.filter((op) => ['resume', 'submit', 'liveSubmit'].includes(op)))
  const baseline = await otherSubmissions()
  const prefix = lang === 'en' ? 'Revise: ' : '改口：'
  const pauseTurn = (provider, sessionId, turnId) => emit('liveState', {
    provider, sessionId, turnId, state: 'ready', ready: true, screenSharing: true, speaking: false, micActive: true,
    paused: { active: true, goal: 'Choose Completed', pendingAction: 'click' },
  })
  await $('prompt').fill('')
  await $('prompt').focus()
  await $('prompt').press('Enter')
  assert.deepEqual(await choices(), [])

  // A revision reaches only this Live turn. Neither the raw pause nor
  // a translated control prefix may become part of the request.
  await $('liveRevise').click()
  assert.equal(await $('prompt').inputValue(), prefix)
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'prompt')
  assert(await $('submit').isDisabled())
  await $('prompt').fill(prefix + '  Choose Active  ')
  await $('prompt').press('Enter')
  await $('livePaused').waitFor({ state: 'hidden' })
  assert.deepEqual(await choices(), [
    { op: 'liveContinue', data: { sessionId: 'live-ui-1', turnId: 't2', revision: 'Choose Active' } },
  ])
  assert.equal(await $('prompt').inputValue(), '')
  assert.equal(await $('livePausedDetail').textContent(), '')
  assert.equal(await $('livePausedDetail').getAttribute('title'), '')

  // Late turn changes retire the editor and its pending draft.
  await pauseTurn('gemini', 'live-ui-1', 't3')
  await $('liveRevise').click()
  await $('prompt').fill(prefix + 'Click Save')
  await pauseTurn('gemini', 'live-ui-1', 't4')
  assert.equal(await $('prompt').inputValue(), '')
  await $('prompt').press('Enter')
  assert.equal((await choices()).length, 1)
  await $('liveContinue').click()
  await $('livePaused').waitFor({ state: 'hidden' })
  assert.deepEqual((await choices()).at(-1), {
    op: 'liveContinue', data: { sessionId: 'live-ui-1', turnId: 't4' },
  })
  await pauseTurn('gemini', 'live-ui-1', 't5')
  await $('liveRevise').click()
  await $('prompt').fill(prefix + 'Click Cancel')
  await $('liveStopPaused').click()
  await $('livePaused').waitFor({ state: 'hidden' })
  assert.deepEqual((await choices()).at(-1), {
    op: 'liveDismissPaused', data: { sessionId: 'live-ui-1', turnId: 't5' },
  })
  assert.equal(await $('prompt').inputValue(), '')
  assert.equal((await choices()).length, 3)
  assert.deepEqual(await otherSubmissions(), baseline)
  const afterChoice = await page.evaluate(() => ({
    micOpens: window.micOpens?.length ?? 0,
    liveShares: window.liveShares?.length ?? 0,
    liveStarts: window.liveStarts?.length ?? 0,
  }))
  assert.deepEqual(afterChoice, {
    micOpens: beforeChoice.micOpens,
    liveShares: beforeChoice.liveShares,
    liveStarts: beforeChoice.liveStarts,
  })
  await $('config').click()
  await $('liveBox').locator('summary').click()
  // Stop live voice resets status & hides panel badge.
  await $('liveVoiceToggle').click()
  await page.waitForFunction(() => (window.liveStops ?? 0) >= 1)
  assert.equal(await $('liveScreenToggle').isChecked(), false)
  assert.equal(await $('liveScreenToggle').isDisabled(), true)
  assert.equal(await $('panelLive').isHidden(), true)

  // Switch live engine to OpenAI Realtime: shows 24 kHz OpenAI disclosure, voice picker, key readiness, and starts/stops cleanly.
  await $('liveProvider').selectOption('openai')
  assert(await $('liveVoiceRow').isVisible())
  assert.equal(await $('liveKeyStatus').getAttribute('data-ready'), 'yes')
  const openaiDisclosure = await $('liveDisclosure').textContent()
  assert.match(openaiDisclosure, /OpenAI/i)
  assert.match(openaiDisclosure, /24\s*kHz/i)
  assert.match(openaiDisclosure, lang === 'en' ? /charges|fee/i : /费用/)
  assert.match(openaiDisclosure, lang === 'en' ? /official OpenAI/i : /官方 OpenAI/)
  await $('liveVoice').selectOption('marin')
  await $('liveVoiceToggle').click()
  await page.waitForFunction(() => (window.liveStarts?.length ?? 0) === 2)
  assert.deepEqual(
    await page.evaluate(() => window.liveStarts[1]),
    { provider: 'openai', consent: true, voice: 'marin' },
  )
  assert.equal(await $('liveScreenToggle').isDisabled(), false)
  assert.equal(await $('liveScreenToggle').isChecked(), false)
  // Automatic interrupts request the renderer's position before stopping playback.
  const playback = { sessionId: 'rt-ui-1', turnId: 't1', itemId: 'audio-1' }
  await emit('liveAudioChunk', { ...playback, sampleRate: 24000, data: 'A'.repeat(64000) })
  await emit('request', { id: 161, op: 'stopLiveAudio', value: playback })
  const reply = await page.evaluate(() => window.lastReply)
  assert.equal(reply.id, 161)
  assert(Number.isInteger(reply.value) && reply.value >= 0 && reply.value <= 1000)
  await $('closeSettings').click()
  await pauseTurn('openai', 'rt-ui-1', 't2')
  await $('liveRevise').click()
  await $('prompt').fill('Click Save')
  await $('submit').click()
  await $('livePaused').waitFor({ state: 'hidden' })
  assert.deepEqual((await choices()).at(-1), {
    op: 'liveContinue', data: { sessionId: 'rt-ui-1', turnId: 't2', revision: 'Click Save' },
  })
  assert.deepEqual(await otherSubmissions(), baseline)
  await $('config').click()
  await $('liveBox').locator('summary').click()
  // Switching engine while active MUST immediately stop the running session to prevent dual capture.
  const stopsBeforeSwitch = await page.evaluate(() => window.liveStops ?? 0)
  await $('liveProvider').selectOption('gemini')
  await page.waitForFunction((n) => (window.liveStops ?? 0) > n, stopsBeforeSwitch)
  assert(await $('liveVoiceRow').isHidden())
  assert.equal(await $('panelLive').isHidden(), true)
  assert.equal(await $('settings').evaluate((el) => el.scrollWidth <= el.clientWidth), true)

  // A locked pair cannot be tested until unlocked, but a new draft can.
  await page.goto(url + '&qwen-lock')
  await page.waitForSelector('body[data-ready=yes]')
  await openPractice(page)
  await $('config').click()
  await $('liveBox').locator('summary').click()
  await $('liveProvider').selectOption('qwen')
  assert(await $('unlockQwen').isVisible())
  assert(await $('testQwen').isDisabled())
  await $('qwenKey').fill('sk-new-test')
  await $('qwenWorkspace').fill('ws-new')
  await $('testQwen').click()
  assert.match(await $('qwenResult').innerText(), /test passed|测试通过/)
  assert(await $('unlockQwen').isVisible())

  // A microphone-only Qwen session cannot consume typed Live instructions.
  await page.goto(url + '&qwen-mic')
  await page.waitForSelector('body[data-ready=yes]')
  await openPractice(page)
  await emit('liveState', {
    provider: 'qwen', inputMode: 'microphone', sessionId: 'qwen-1', turnId: 't1',
    state: 'ready', ready: true, screenSharing: true, micActive: true,
    paused: { active: true, goal: 'Click Save' },
  })
  assert(await $('liveContinue').isHidden())
  assert(await $('liveRevise').isHidden())
  assert(await $('liveStopPaused').isVisible())
  assert.match(await $('livePausedChoiceHint').innerText(), lang === 'en' ? /by voice/i : /请说/)
  assert.deepEqual(await choices(), [])

  // Without an explicit official OpenAI API key, OpenAI Realtime toggle stays disabled with clear notice.
  await page.goto(url + '&no-openai-realtime')
  await page.waitForSelector('body[data-ready=yes]')
  await openPractice(page)
  await $('config').click()
  await $('liveBox').locator('summary').click()
  await $('liveProvider').selectOption('openai')
  assert.equal(await $('liveKeyStatus').getAttribute('data-ready'), 'no')
  assert.equal(await $('liveVoiceToggle').isDisabled(), true)
  assert.match(await $('liveNote').innerText(), lang === 'en' ? /official OpenAI/i : /官方 OpenAI/)

  // Launch local model entry, tray preferences, shortcut conflict notice,
  // live control-bar policy & audio indicators, and reliable in-panel PTT.
  await page.goto(url + '&shortcut-conflict&no-login-item')
  await page.waitForSelector('body[data-ready=yes]')
  await $('welcomeDesktop').click()
  assert(await $('launchCodex').isVisible())
  assert(await $('launchApiKey').isVisible())
  assert(await $('launchLocal').isVisible())
  assert(await $('launchCustom').isVisible())
  assert.match((await $('launchLocal').innerText()).trim(), lang === 'en' ? /Connect local service/i : /连接已有本机服务/)
  assert(await $('launchSummary').isVisible())
  assert.match(await $('launchSummary').innerText(), lang === 'en' ? /shortcut conflict/i : /快捷键.*冲突/)
  // Keyless / API Key default view never queried Codex status
  assert.equal(await page.evaluate(() => window.codexStatusCalls || 0), 0)
  // ChatGPT account intent: missing component displays pinned source/tag/filename/size, then existing login requires explicit reuse confirmation
  await $('launchCodex').click()
  assert(await $('launchCodexPanel').isVisible())
  await $('launchCodexPrepBox').waitFor()
  assert.match(await $('launchCodexAssetMeta').innerText(), /github\.com\/openai\/codex\/releases/)
  assert.match(await $('launchCodexAssetMeta').innerText(), /rust-v0\.179\.0/)
  assert.match(await $('launchCodexAssetMeta').innerText(), /codex-aarch64-apple-darwin\.tar\.gz/)
  assert(await $('launchCodexMirrorOption').isHidden())
  await page.evaluate(() => {
    window.mockCodexPrepareOutcome = { ok: false, code: 'downloadFailed', offerMirrors: true }
  })
  await $('launchCodexPrepare').click()
  await $('launchCodexMirrorOption').waitFor()
  assert.match(await $('launchCodexMirrorOption').innerText(), lang === 'en' ? /IP address/ : /IP 地址/)
  await $('launchCodexPrepare').click()
  assert.deepEqual(await page.evaluate(() => window.codexSources), ['direct', 'direct'])
  await page.evaluate(() => {
    delete window.mockCodexPrepareOutcome
    window.mockCodexStatus = {
      ok: true,
      code: 'ready',
      installed: true,
      cliVersion: '0.179.0',
      isolated: true,
      loggedIn: true,
      accountType: 'chatgpt',
      planType: 'plus',
      models: [{ id: 'gpt-6.3-astra', isDefault: true, supportsImage: true }],
      defaultModel: 'gpt-6.3-astra',
    }
  })
  await $('launchCodexMirrorRetry').click()
  await $('launchCodexReuseBox').waitFor()
  assert.deepEqual(await page.evaluate(() => window.codexSources), ['direct', 'direct', 'mirrors'])
  assert(await $('launchCodexMirrorOption').isHidden())
  assert.match(
    await $('launchCodexReuseText').innerText(),
    lang === 'en' ? /Existing ChatGPT sign-in detected/i : /检测到本机已有 ChatGPT 登录状态/,
  )
  assert(await $('launchCodexTestBox').isHidden())
  assert(await $('launchCodexApplyBox').isHidden())
  async function respondToLogin(button, accept) {
    const [message] = await Promise.all([
      page.waitForEvent('dialog').then(async (dialog) => {
        await (accept ? dialog.accept() : dialog.dismiss())
        return dialog.message()
      }),
      $(button).click(),
    ])
    assert.match(message, lang === 'en' ? /shared Codex account.*This session only/ : /共享账号.*仅本次/)
  }
  const loginCount = () => page.evaluate(() => window.calls.filter((op) => op === 'codexLogin').length)
  await respondToLogin('launchCodexRelogin', false)
  assert.equal(await loginCount(), 0)
  await page.evaluate(() => { window.mockCodexLoginOutcome = { ok: false, code: 'timeout' } })
  await respondToLogin('launchCodexRelogin', true)
  assert.equal(await loginCount(), 1)
  assert.match(await $('launchCodexStatus').innerText(), lang === 'en' ? /timed out/ : /超时/)
  assert.equal(await $('launchCodexStatus').getAttribute('data-error'), 'yes')
  assert(await $('launchCodexApplyBox').isHidden())
  await page.evaluate(() => { window.mockCodexLoginOutcome = { ok: false, code: 'cancelled' } })
  await respondToLogin('launchCodexRelogin', true)
  assert.match(await $('launchCodexStatus').innerText(), lang === 'en' ? /cancelled/ : /已取消/)
  assert.equal(await $('launchCodexStatus').getAttribute('data-error'), 'no')
  await $('launchCodexReuseConfirm').click()
  assert.equal(await loginCount(), 2)
  assert.doesNotMatch(await $('launchCodexStatus').innerText(), /cancelled|已取消/)
  assert(await $('launchCodexTestBox').isVisible())
  assert(await $('launchCodexApplyBox').isVisible())
  assert.match(
    await $('launchCodexTestNote').innerText(),
    lang === 'en' ? /only means the model handled the test request/i : /兼容性测试通过只表示能处理测试请求/,
  )
  await $('launchCodexTest').click()
  await $('launchCodexTestResult').waitFor()
  assert.match(
    await $('launchCodexTestResult').innerText(),
    lang === 'en' ? /Compatibility test passed/i : /兼容性测试通过/,
  )
  // Local service empty state shows fallback trial & reselect without downloading/starting services
  await $('launchLocal').click()
  if (await $('launchLocalPanel').isVisible()) {
    assert(await $('launchFallbackTrial').isVisible())
    assert(await $('launchReselectIntent').isVisible())
    await $('launchLocalManual').click()
  }
  assert.equal(await $('provider').inputValue(), 'ollama')
  await page.evaluate(() => {
    window.readyCodexStatus = window.mockCodexStatus
    delete window.mockCodexStatus
    window.mockCodexPrepareOutcome = { ok: false, code: 'downloadFailed', offerMirrors: true }
  })
  await $('provider').selectOption('codex')
  await $('codexPrepare').click()
  await $('codexMirrorOption').waitFor()
  assert.match(await $('codexMirrorOption').innerText(), lang === 'en' ? /IP address/ : /IP 地址/)
  await page.evaluate(() => {
    window.mockCodexStatus = window.readyCodexStatus
    window.mockCodexStatus.models = [
      { id: 'gpt-6.2-sol', isDefault: true, supportsImage: true, efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], defaultEffort: 'low' },
      { id: 'gpt-5.5', supportsImage: true, efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'medium' },
      { id: 'text-only', supportsImage: false },
    ]
    window.mockCodexStatus.defaultModel = 'gpt-6.2-sol'
    delete window.mockCodexPrepareOutcome
  })
  await $('codexMirrorRetry').click()
  await $('codexReuseBox').waitFor()
  const options = (id) => $(id).evaluate((list) => Array.from(list.options, (o) => o.value))
  assert.deepEqual(await options('codexModels'), ['gpt-6.2-sol', 'gpt-5.5'])
  assert.deepEqual(await options('codexEffort'), ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'])
  await $('codexEffort').selectOption('max')
  await $('modelId').fill('gpt-5.5')
  assert.equal(await $('codexEffort').inputValue(), 'medium')
  assert(!(await options('codexEffort')).includes('max'))
  await $('modelId').fill('')
  assert.equal(await $('codexEffort').inputValue(), 'max')
  assert.deepEqual(await page.evaluate(() => window.codexSources.slice(-2)), ['direct', 'mirrors'])
  await respondToLogin('codexRelogin', false)
  assert.equal(await loginCount(), 2)
  await respondToLogin('codexRelogin', true)
  assert.match(await $('codexStatusText').innerText(), lang === 'en' ? /cancelled/ : /已取消/)
  assert(await $('codexReuseConfirm').isVisible())
  assert(await $('saveConnection').isDisabled())
  await $('codexReuseConfirm').click()
  await $('testConnection').click()
  await page.waitForFunction(() => window.testedConnections?.at(-1)?.effort === 'max')
  await $('provider').selectOption('proxy')
  assert(await $('codexEffort').isHidden())
  await $('baseUrl').fill('http://127.0.0.2:8080/v1')
  await $('modelId').fill('example-model')
  const validForm = () => $('providerForm').evaluate((form) => form.checkValidity())
  assert(!(await validForm()))
  await $('apiProtocol').selectOption('chat')
  assert(await validForm())
  await $('baseUrl').fill('https://127.0.0.2.example.org/v1')
  assert(!(await validForm()))
  await $('provider').selectOption('ollama')
  assert(await $('residentBox').isVisible())
  await $('residentBox').locator('summary').click()
  assert.equal(await $('trayEnabled').isChecked(), false)
  assert.equal(await $('listenOnReveal').isChecked(), false)
  assert(await $('openAtLoginRow').isHidden())
  assert(await $('hotkeyStatus').isVisible())
  await $('trayEnabled').check()
  await page.waitForFunction(() => (window.trayPrefs?.length || 0) >= 1)
  assert.equal(await $('trayEnabled').isChecked(), true)
  assert.equal(await $('traySummary').innerText(), lang === 'en' ? 'Tray on' : '托盘常驻')
  await $('trayEnabled').uncheck()
  await page.waitForFunction(() => (window.trayPrefs?.length || 0) >= 2)
  assert.equal(await $('trayEnabled').isChecked(), false)
  assert.equal(await $('traySummary').innerText(), lang === 'en' ? 'Quit on close' : '关窗即退出')
  await $('closeSettings').click()

  // Switch to in-panel PTT mode, verify control bar policy & audio pills + single commit + blur/Esc cancel.
  await page.goto(url)
  await openPractice(page)
  await $('config').click()
  await $('voiceTriggerMode').selectOption('ptt')
  assert(await $('pttNote').isVisible())
  await $('closeSettings').click()
  assert.equal(await $('mic').getAttribute('data-voice-mode'), 'ptt')

  // Moon Beat has its own toggle microphone inside the modal dialog.
  await $('openStudio').click()
  await $('studioMic').click()
  await page.waitForSelector('#studioMic[aria-pressed="true"]')
  await $('studioMic').click()
  await page.waitForSelector('#studioMic[aria-pressed="false"]')
  assert.deepEqual(await page.evaluate(() => window.pttCalls ?? []), [])
  await $('studioPrompt').press('Escape')
  await $('moonStudio').waitFor({ state: 'hidden' })

  await emit('configured', {
    ...config,
    desktop: true,
    mode: 'vision',
    modelSlot: 'primary',
    askPolicy: 'smart',
    guide: false,
    autoOrdinary: true,
    turbo: false,
    region: { width: 640, height: 480 },
  })
  assert(await $('panelPolicyBadge').isVisible())
  assert.equal(await $('panelPolicyBadge').getAttribute('data-policy'), 'smart')
  assert.equal(await $('panelPolicyBadge').innerText(), lang === 'en' ? 'Smart' : '智能审批')
  assert(await $('panelAudioState').isHidden())

  // TTS speaking indicator updates live.
  await emit('ttsState', { speaking: true })
  assert(await $('panelAudioState').isVisible())
  assert.equal(await $('panelAudioState').innerText(), lang === 'en' ? 'Speaking' : '播报中')
  await emit('ttsState', { speaking: false })
  assert(await $('panelAudioState').isHidden())

  // Paired pointerdown -> pointerup commits PTT exactly once.
  await page.evaluate(() => {
    window.pttCalls = []
  })
  await $('mic').dispatchEvent('pointerdown', { button: 0, buttons: 1, pointerId: 1 })
  await page.waitForSelector('#mic[data-ptt="holding"]')
  assert(await $('panelAudioState').isVisible())
  assert.equal(await $('panelAudioState').innerText(), lang === 'en' ? 'Holding PTT…' : '按住说话中…')
  await $('mic').dispatchEvent('pointerup', { button: 0, buttons: 0, pointerId: 1 })
  await page.waitForSelector('#mic[data-ptt="idle"]')
  assert.equal(await $('mic').getAttribute('aria-pressed'), 'false')
  assert.deepEqual(
    await page.evaluate(() => window.pttCalls.map((c) => (c.ptt ? 'start' : c.action))),
    ['start', 'commit'],
  )

  // Fix #4: PTT incomplete-utterance discard preserves retryHint in #voiceTranscript after commit finishes without polluting #prompt.
  await page.evaluate(() => {
    window.pttCalls = []
    window.mockPttDiscardHint = true
  })
  await $('mic').dispatchEvent('pointerdown', { button: 0, buttons: 1, pointerId: 11 })
  await page.waitForSelector('#mic[data-ptt="holding"]')
  await $('mic').dispatchEvent('pointerup', { button: 0, buttons: 0, pointerId: 11 })
  await page.waitForSelector('#mic[data-ptt="idle"]')
  assert.equal(
    await $('voiceTranscript').innerText(),
    lang === 'en'
      ? 'Incomplete voice command discarded. Hold and say the full request.'
      : '语音指令不完整，未执行，请按住重新说完整指令',
  )
  assert.equal(await $('voiceTranscript').getAttribute('data-kind'), 'hint')
  assert.equal(await $('prompt').getAttribute('placeholder'), staticPlaceholder)
  await page.evaluate(() => {
    window.mockPttDiscardHint = false
  })

  // Fix #5: While in PTT mode, a Toggle recording started via voiceToggle can be stopped by clicking/pressing #mic.
  await page.evaluate(() => {
    window.pttCalls = []
  })
  await emit('voiceToggle')
  await page.waitForSelector('#mic[aria-pressed="true"]')
  assert.equal(await $('mic').getAttribute('title'), lang === 'en' ? 'Stop listening' : '断开语音')
  await $('mic').dispatchEvent('pointerdown', { button: 0, buttons: 1, pointerId: 12 })
  await page.waitForSelector('#mic[aria-pressed="false"]')
  assert.deepEqual(await page.evaluate(() => window.pttCalls), [])

  // Also test keyboard Space stopping toggle recording while in PTT mode.
  await emit('voiceToggle')
  await page.waitForSelector('#mic[aria-pressed="true"]')
  await $('mic').focus()
  await page.keyboard.press('Space')
  await page.waitForSelector('#mic[aria-pressed="false"]')
  assert.deepEqual(await page.evaluate(() => window.pttCalls), [])

  // Only show a badge when the active model has no interactive policy selector.
  const policyConfig = { ...config, mode: 'vision', desktop: true, guide: false, askPolicy: 'smart' }
  await emit('configured', { ...policyConfig, modelSlot: 'deepseek' })
  assert(await $('panelPolicy').isVisible())
  assert(await $('panelPolicyBadge').isHidden())
  await emit('configured', { ...policyConfig, modelSlot: 'primary' })
  assert(await $('panelPolicy').isHidden())
  assert(await $('panelPolicyBadge').isVisible())

  // Window blur while holding PTT immediately cancels without committing.
  await page.evaluate(() => {
    window.pttCalls = []
  })
  await $('mic').dispatchEvent('pointerdown', { button: 0, buttons: 1, pointerId: 2 })
  await page.waitForSelector('#mic[data-ptt="holding"]')
  await page.evaluate(() => window.dispatchEvent(new Event('blur')))
  await page.waitForSelector('#mic[data-ptt="idle"]')
  assert.equal(await $('mic').getAttribute('aria-pressed'), 'false')
  assert.deepEqual(
    await page.evaluate(() => window.pttCalls.map((c) => (c.ptt ? 'start' : c.action))),
    ['start', 'cancel'],
  )

  // Keyboard hold Space on #mic + Escape cancels cleanly without committing.
  await page.evaluate(() => {
    window.pttCalls = []
  })
  await $('mic').focus()
  await page.keyboard.down('Space')
  await page.waitForSelector('#mic[data-ptt="holding"]')
  await page.keyboard.press('Escape')
  await page.waitForSelector('#mic[data-ptt="idle"]')
  await page.keyboard.up('Space')
  assert.deepEqual(
    await page.evaluate(() => window.pttCalls.map((c) => (c.ptt ? 'start' : c.action))),
    ['start', 'cancel'],
  )
  await page.evaluate(() => localStorage.removeItem('voiceInputMode'))

  // Saved workflows UI: preview-before-save with {{param}} & sensitive warning, voice param prompt, disambiguation, and import guard.
  await emit('configured', { ...config, desktop: false, mode: 'local', guide: false })
  await page.evaluate(() => {
    window.mockWorkflows = []
    window.workflowRuns = []
    window.workflowDisambigs = []
    window.mockWorkflowDraft = {
      excludedSensitiveCount: 1,
      warnings: ['已自动排除 1 个涉及密码、凭据或受保护区域的敏感步骤。'],
      workflow: {
        version: 1,
        id: 'wf-report',
        name: '发日报',
        scope: 'desktop',
        params: [{ name: '内容', label: '内容', defaultValue: '', required: true }],
        steps: [
          { name: 'click', target: '消息框', role: 'textbox', context: '聊天窗口', relativePos: { x: 400, y: 880 } },
          { name: 'type', target: '消息框', text: '{{内容}}', expectedEffect: '填入日报' },
        ],
      },
    }
  })
  await emit('state', { phase: 'done', text: '已完成', canSaveWorkflow: true })
  assert(await $('saveWorkflowBtn').isVisible())
  await $('saveWorkflowBtn').click()
  assert(await $('workflowsPanel').isVisible())
  assert(await $('wfEditorView').isVisible())
  assert.match(await $('wfEditorWarning').innerText(), /已自动排除 1 个/)
  assert.equal(await $('wfName').inputValue(), '发日报')
  await $('wfSaveEdit').click()
  await page.waitForSelector('.wfCard[data-workflow-id="wf-report"]')
  assert.match(await $('wfList').innerText(), /\{\{内容\}\}/)

  // Missing param prompt triggered from voice command preserves voice: true on submit.
  await emit('workflowParamsNeeded', {
    workflow: { id: 'wf-report', name: '发日报' },
    missing: [{ name: '内容', label: '内容' }],
    providedParams: {},
    voice: true,
    source: 'voice',
  })
  assert(await $('wfParamView').isVisible())
  await page.locator('#wfParamFields input[data-wf-param="内容"]').fill('今日进展顺利')
  await $('wfParamSubmit').click()
  await page.waitForFunction(() => window.workflowRuns.length === 1)
  const runReq = await page.evaluate(() => window.workflowRuns[0])
  assert.equal(runReq.id, 'wf-report')
  assert.equal(runReq.voice, true)
  assert.equal(runReq.fromPending, true)
  assert.equal(runReq.params['内容'], '今日进展顺利')

  // Disambiguation UI renders same-name candidates and sends selected candidateId.
  await emit('state', {
    phase: 'paused',
    text: '找到 2 个同名控件，请先选择目标。',
    workflowPause: {
      reason: 'ambiguous_target',
      candidates: [
        { id: 'c1', name: '保存', role: 'button', context: 'Profile' },
        { id: 'c2', name: '保存', role: 'button', context: 'Billing' },
      ],
    },
  })
  assert(await $('wfDisambig').isVisible())
  assert(await $('resume').isHidden())
  await page.locator('#wfDisambigList button[data-candidate-id="c2"]').click()
  assert.deepEqual(await page.evaluate(() => window.workflowDisambigs), [{ candidateId: 'c2' }])

  // Import JSON rejects prototype pollution payloads cleanly in UI.
  await $('workflowsBtn').click()
  await $('wfImportToggle').click()
  await $('wfJsonArea').fill('{"__proto__":{"polluted":true}}')
  await $('wfJsonImportSubmit').click()
  assert(await $('wfError').isVisible())
  await $('closeWorkflows').click()
  // Local numbering uses the configurable shortcut and keeps AX panel bounds stable during review.
  await emit('configured', { ...config, desktop: true, mode: 'local', localAx: false, axTree: false, guide: false })
  await $('config').click()
  assert(await $('localAxBox').isVisible())
  assert.equal(await $('localAx').isChecked(), false)
  if (!(await $('advanced').evaluate((node) => node.open))) {
    await $('advanced').locator('summary').click()
  }
  assert(await $('shortcutRowControlNumbers').isHidden())
  await emit('shortcutsUpdated', {
    shortcuts: { controlNumbersSupported: true, registered: { controlNumbers: 'CommandOrControl+Shift+G' } },
  })
  assert(await $('shortcutRowControlNumbers').isVisible())
  assert.match(await $('recordControlNumbers').innerText(), /G/)
  await emit('shortcutsUpdated', { shortcuts: { controlNumbersSupported: false } })
  assert(await $('pointAndSpeakBox').isHidden())
  await $('localAx').check()
  assert(await $('pointAndSpeak').isChecked())
  assert(await $('pointAndSpeak').isDisabled())
  await emit('shortcutsUpdated', {
    shortcuts: { globalPttEnabled: true, registered: { globalPtt: 'CommandOrControl+Shift+Space' } },
  })
  assert(await $('pointAndSpeak').isEnabled())
  assert.match(await $('pointAndSpeakNote').innerText(), lang === 'en' ? /drag this there/ : /把这个拖到那里/)
  await $('pointAndSpeak').uncheck()
  await emit('shortcutsUpdated', { shortcuts: { controlNumbersSupported: false } })
  await $('apply').click()
  assert.equal(await page.evaluate(() => window.applied?.pointAndSpeak), false)
  assert.equal(await page.evaluate(() => window.applied?.localAx), true)
  assert.equal(await page.evaluate(() => window.applied?.axTree), false)
  assert.match(await $('scope').innerText(), lang === 'en' ? /Local AX/ : /本地 AX/)

  await page.waitForSelector('body.desktop.ax-stable')
  const localDock = await dockHeight()
  await emit('state', { phase: 'review', id: 73, text: '#1 Save', review: longText })
  assert.equal(await dockHeight(), localDock)
  await emit('state', { phase: 'idle' })

  // Verify overlay control-number badges, disambiguation rings, and immediate clear in a real page.
  const overlayPage = await browser.newPage({ viewport: { width: 1000, height: 800 } })
  overlayPage.on('pageerror', (error) => errors.push(error.message))
  await overlayPage.goto(origin + '/ui/overlay.html')
  const overlayChecks = await overlayPage.evaluate(async () => {
    const { applyOverlayAction } = await import('/ui/overlay.mjs')
    const ink = document.getElementById('ink')
    const vp = document.getElementById('vpointer')
    const layer = document.getElementById('control-numbers')
    applyOverlayAction(ink, vp, {
      name: 'controlNumbers',
      mode: 'disambiguate',
      items: [
        { number: 1, id: 'c1', x: 200, y: 200, width: 100, height: 40, badgeX: 150, badgeY: 180 },
        { number: 2, id: 'c2', x: 640, y: 420, width: 100, height: 40, badgeX: 590, badgeY: 400 },
      ],
    }, { numbersLayer: layer })
    const duringDisambig = {
      badges: [...layer.querySelectorAll('.control-number-badge')].map((el) => el.textContent),
      rings: layer.querySelectorAll('.control-number-ring').length,
      mode: layer.dataset.mode,
    }
    applyOverlayAction(ink, vp, { name: 'clearControlNumbers' }, { numbersLayer: layer })
    const afterClear = layer.children.length
    return { duringDisambig, afterClear }
  })
  assert.deepEqual(overlayChecks.duringDisambig, { badges: ['1', '2'], rings: 2, mode: 'disambiguate' })
  assert.equal(overlayChecks.afterClear, 0)
  await overlayPage.close()
  // Custom shortcuts recording, forbidden-key & conflict interception, reset, Global PTT bar pill,
  // missing voice pack non-blocking text input, and Wayland degradation notice (both en & zh).
  await $('config').click()
  if (!(await $('shortcutsSection').isVisible())) await $('advanced').locator('summary').click()
  assert(await $('shortcutsSection').isVisible())
  assert(await $('shortcutRowControlNumbers').isHidden())
  assert.equal(await $('globalPttEnabled').isChecked(), false)
  assert.equal(await $('settings').evaluate((el) => el.scrollWidth <= el.clientWidth), true)

  // Enable Global PTT toggle.
  await $('globalPttEnabled').check()
  await page.waitForFunction(() => (window.shortcutCalls?.length || 0) >= 1)
  assert.equal(await $('globalPttEnabled').isChecked(), true)

  // Forbidden single keys, modified Escape, and system clipboard shortcuts are intercepted without calling setShortcuts.
  const callsBeforeInvalid = await page.evaluate(() => window.shortcutCalls?.length || 0)
  for (const bad of ['KeyA', 'Digit5', 'Enter', 'Backspace', 'Tab', 'Space', 'Escape', 'Alt+Escape']) {
    await $('recordGlobalPtt').click()
    assert.equal(await $('recordGlobalPtt').getAttribute('data-recording'), 'yes')
    await page.keyboard.press(bad)
    assert(await $('shortcutError').isVisible(), 'Expected error for invalid key ' + bad)
    assert.equal(await $('recordGlobalPtt').getAttribute('data-recording'), 'no')
  }
  // Recording suspends OS shortcuts via setShortcutRecording(true), and window blur cancels recording & resumes.
  await page.evaluate(() => {
    window.shortcutRecordingCalls = []
  })
  await $('recordGlobalPtt').click()
  assert.equal(await $('recordGlobalPtt').getAttribute('data-recording'), 'yes')
  await page.evaluate(() => window.dispatchEvent(new Event('blur')))
  assert.equal(await $('recordGlobalPtt').getAttribute('data-recording'), 'no')
  assert.deepEqual(await page.evaluate(() => window.shortcutRecordingCalls), [true, false])
  await $('recordGlobalPtt').click()
  await page.keyboard.press('Control+KeyC')
  assert(await $('shortcutError').isVisible(), 'Expected error for Control+C')
  assert.match(await $('shortcutError').innerText(), lang === 'en' ? /reserved/i : /保留/)
  assert.equal(await page.evaluate(() => window.shortcutCalls?.length || 0), callsBeforeInvalid)

  // Internal conflict against voiceToggle (Alt+Space) is intercepted.
  await $('recordGlobalPtt').click()
  await page.keyboard.press('Alt+Space')
  assert(await $('shortcutError').isVisible(), 'Expected internal conflict error')
  assert.match(await $('shortcutError').innerText(), lang === 'en' ? /conflict/i : /冲突/)
  assert.equal(await page.evaluate(() => window.shortcutCalls?.length || 0), callsBeforeInvalid)

  // Valid custom shortcut saves cleanly and clears error.
  await $('recordGlobalPtt').click()
  await page.keyboard.press('Alt+Shift+KeyV')
  await page.waitForFunction((n) => (window.shortcutCalls?.length || 0) > n, callsBeforeInvalid)
  assert(await $('shortcutError').isHidden())
  assert.equal(await $('recordGlobalPtt').getAttribute('data-accelerator'), 'Alt+Shift+V')

  // Reset defaults restores recommended shortcuts and turns Global PTT off.
  await $('resetShortcuts').click()
  await page.waitForFunction(() => window.shortcutCalls?.at(-1)?.op === 'resetShortcuts')
  assert.equal(await $('globalPttEnabled').isChecked(), false)
  assert.equal(await $('recordGlobalPtt').getAttribute('data-accelerator'), 'CommandOrControl+Shift+Space')
  await $('closeSettings').click()

  // Floating bar live status for Global PTT + quick-tap release race + exclusivity + missing voice pack.
  await page.evaluate(() => {
    window.globalPttEvents = []
    window.pttCalls = []
  })
  // Quick-tap race: commit/endMic arrives while openMic() is still awaiting -> zero spurious mic-open-failed.
  await page.evaluate(() => {
    window.mockOpenMicGate = new Promise((resolve) => {
      window.__resolveMicGate = resolve
    })
  })
  await emit('globalPttStart', { pttId: 'global-ptt-race', sampleRate: 16000 })
  await emit('globalPttState', { state: 'committing', pttId: 'global-ptt-race' })
  await emit('endMic')
  await page.evaluate(async () => {
    window.__resolveMicGate()
    window.mockOpenMicGate = null
    await Promise.resolve()
    await Promise.resolve()
  })
  await emit('globalPttState', { state: 'idle', reason: 'committed' })
  assert.deepEqual(await page.evaluate(() => window.globalPttEvents), [])

  // A previous device request can still reject after a new hold opens its mic.
  await page.evaluate(() => {
    window.mockOpenMicGate = new Promise((_, reject) => {
      window.failOldMic = () => reject(new DOMException('Device gone', 'NotReadableError'))
    })
  })
  await emit('globalPttStart', { pttId: 'old-hold', sampleRate: 16000 })
  await emit('globalPttState', { state: 'idle', reason: 'escape' })
  await page.evaluate(() => { window.mockOpenMicGate = null })
  await emit('globalPttStart', { pttId: 'new-hold', sampleRate: 16000 })
  await emit('globalPttState', { state: 'holding', pttId: 'new-hold' })
  const stopsBeforeFailure = await page.evaluate(() => window.micStops)
  await page.evaluate(() => window.failOldMic())
  assert.equal(await page.evaluate(() => window.micStops), stopsBeforeFailure)
  assert.deepEqual(await page.evaluate(() => window.globalPttEvents), [])
  await emit('globalPttState', { state: 'idle', reason: 'escape' })

  // While Global PTT is holding, clicking #mic or receiving voiceToggle cancels Global PTT cleanly instead of competing.
  await emit('globalPttState', { state: 'holding', pttId: 'global-ptt-1' })
  assert(await $('panelAudioState').isVisible())
  assert.equal(await $('panelAudioState').innerText(), lang === 'en' ? 'Global PTT…' : '全局按住说话中…')
  await $('mic').click()
  assert.equal(await page.evaluate(() => window.globalPttEvents.at(-1)?.reason), 'mic-button')
  await emit('voiceToggle')
  assert.equal(await page.evaluate(() => window.globalPttEvents.at(-1)?.reason), 'voice-hotkey')
  await emit('globalPttState', { state: 'idle', reason: 'committed' })
  assert(await $('panelAudioState').isHidden())

  // Active in-panel PTT hold is cancelled cleanly when globalPttStart arrives so pointerup does not kill Global PTT.
  await page.evaluate(() => {
    window.pttCalls = []
    window.globalPttEvents = []
  })
  await $('config').click()
  if (!(await $('voiceTriggerMode').isVisible())) await $('advanced').locator('summary').click()
  await $('voiceTriggerMode').selectOption('ptt')
  await $('closeSettings').click()
  await $('mic').dispatchEvent('pointerdown', { button: 0, buttons: 1, pointerId: 21 })
  await page.waitForSelector('#mic[data-ptt="holding"]')
  await emit('globalPttStart', { pttId: 'global-ptt-override', sampleRate: 16000 })
  await emit('globalPttState', { state: 'holding', pttId: 'global-ptt-override' })
  await $('mic').dispatchEvent('pointerup', { button: 0, buttons: 0, pointerId: 21 })
  assert.deepEqual(
    await page.evaluate(() => window.pttCalls.map((c) => (c.ptt ? 'start' : c.action))),
    ['start', 'cancel'],
  )
  assert.deepEqual(await page.evaluate(() => window.globalPttEvents), [])
  await emit('globalPttState', { state: 'idle', reason: 'committed' })
  await page.evaluate(() => localStorage.removeItem('voiceInputMode'))

  // Global PTT arriving while inside Moon Beat Studio cancels immediately with screen-unavailable.
  await page.evaluate(() => {
    window.globalPttEvents = []
  })
  await emit('configured', { ...config, desktop: false, mode: 'local' })
  await $('openStudio').click()
  await emit('globalPttStart', { pttId: 'global-ptt-studio', sampleRate: 16000 })
  assert.equal(await page.evaluate(() => window.globalPttEvents.at(-1)?.reason), 'screen-unavailable')
  await $('studioPrompt').press('Escape')
  await $('moonStudio').waitFor({ state: 'hidden' })

  // Global PTT arriving while on Launch screen cancels immediately with screen-unavailable.
  await page.evaluate(() => {
    window.globalPttEvents = []
  })
  await $('home').click()
  await emit('globalPttStart', { pttId: 'global-ptt-launch', sampleRate: 16000 })
  assert.equal(await page.evaluate(() => window.globalPttEvents.at(-1)?.reason), 'screen-unavailable')
  await openPractice(page)

  await emit('globalPttBlocked', { reason: 'voice-pack-missing' })
  assert(await $('feedback').isVisible())
  assert.match(await $('status').innerText(), lang === 'en' ? /speech pack/i : /语音包/)
  assert.equal(await $('prompt').isDisabled(), false)
  await $('prompt').fill('use sunset')
  assert.equal(await $('prompt').inputValue(), 'use sunset')
  await $('prompt').fill('')

  // Wayland session disables Global PTT honestly, displays degradation notice, and still shows toggle status.
  await page.goto(url + '&wayland')
  await openPractice(page)
  await $('config').click()
  assert(await $('shortcutsSection').isVisible())
  assert.equal(await $('globalPttEnabled').isDisabled(), true)
  assert.equal(await $('globalPttEnabled').isChecked(), false)
  assert.match(await $('globalPttNote').innerText(), lang === 'en' ? /Wayland.*in-panel/i : /Wayland.*面板内按住说话/)
  // The panel uses the inactive PTT default here. Unrelated edits must still reach IPC.
  await $('recordEmergencyStop').click()
  await page.keyboard.press('Alt+Shift+KeyB')
  assert.equal(await $('recordEmergencyStop').getAttribute('data-accelerator'), 'Alt+Shift+B')
  assert(await $('shortcutError').isHidden())
  await $('closeSettings').click()
  await emit('configured', {
    ...config,
    desktop: true,
    mode: 'vision',
    modelSlot: 'primary',
    askPolicy: 'smart',
    guide: false,
    region: { width: 640, height: 480 },
  })
  await emit('voiceToggle')
  await page.waitForSelector('#mic[aria-pressed="true"]')
  assert(await $('panelAudioState').isVisible())
  await $('mic').click()
  await page.waitForSelector('#mic[aria-pressed="false"]')

  // Guided walkthrough UI states and controls (Guide-only mode).
  await emit('configured', {
    ...config,
    desktop: true,
    mode: 'vision',
    modelSlot: 'deepseek',
    guide: true,
    askPolicy: 'always',
    region: { width: 640, height: 480 },
  })
  await emit('state', {
    phase: 'running',
    text: lang === 'en' ? 'Click Settings to open the settings panel.' : '请点击右上角的「设置」按钮',
    walkthrough: {
      active: true,
      status: 'guiding',
      stepNumber: 1,
      stepKey: 'open-settings',
      paused: false,
      generationId: 1,
    },
  })
  assert(await $('feedback').isVisible())
  assert.equal(await $('feedback').getAttribute('data-walkthrough'), 'guiding')
  assert.match(await $('status').innerText(), lang === 'en' ? /^Step 1\s+·\s+Click Settings/ : /^第 1 步\s+·\s+请点击右上角的「设置」按钮/)
  assert.doesNotMatch(await $('status').innerText(), /caption|字幕/i)
  assert(await $('walkthroughMeta').isVisible())
  assert.equal(
    await $('walkthroughMeta').innerText(),
    lang === 'en' ? 'Your turn — waiting for visible change' : '请你操作 — 等待界面变化确认',
  )
  assert(await $('pause').isVisible())
  assert(await $('stop').isVisible())
  assert(await $('resume').isHidden())
  // Simulate an occupied global shortcut. Esc must still reach main from the panel.
  await emit('state', {
    phase: 'running',
    text: 'Settings',
    walkthrough: { active: true, status: 'guiding', escapeUnavailable: true },
  })
  assert.match(await $('walkthroughMeta').innerText(), /Esc/)
  await page.evaluate(() => { window.calls.length = 0 })
  await page.keyboard.press('Escape')
  assert.deepEqual(await page.evaluate(() => window.calls.filter((op) => op !== 'layout')), ['escape'])
  await page.evaluate(() => {
    window.calls.length = 0
  })
  await $('pause').click()
  assert.deepEqual(
    await page.evaluate(() => window.calls.filter((op) => op !== 'layout')),
    ['pause'],
  )

  await emit('state', {
    phase: 'paused',
    text: lang === 'en' ? 'Guided walkthrough paused. Click Resume guide when ready.' : '引导教学已暂停，准备好后可继续',
    walkthrough: {
      active: true,
      status: 'paused',
      stepNumber: 1,
      paused: true,
      reason: 'wrong_panel',
      generationId: 2,
    },
  })
  assert.equal(await $('feedback').getAttribute('data-walkthrough'), 'paused')
  assert(await $('pause').isHidden())
  assert(await $('resume').isVisible())
  assert.equal(await $('resumeLabel').innerText(), lang === 'en' ? 'Resume guide' : '继续引导')
  assert(await $('stop').isVisible())
  await page.evaluate(() => {
    window.calls.length = 0
  })
  await $('resume').click()
  assert.deepEqual(
    await page.evaluate(() => window.calls.filter((op) => op !== 'layout')),
    ['resume'],
  )

  await page.evaluate(() => {
    window.calls.length = 0
  })
  await $('stop').click()
  assert.deepEqual(
    await page.evaluate(() => window.calls.filter((op) => op !== 'layout')),
    ['stop'],
  )

  await emit('state', {
    phase: 'done',
    text: lang === 'en' ? 'Captions are already turned on.' : '字幕已经开启，无需再操作。',
    walkthrough: {
      active: false,
      status: 'complete',
      paused: false,
      alreadyComplete: true,
      generationId: 3,
    },
  })
  assert.equal(await $('feedback').getAttribute('data-walkthrough'), 'complete')
  assert(await $('walkthroughMeta').isHidden())
  assert(await $('pause').isHidden())
  assert(await $('resume').isHidden())
  assert(await $('stop').isHidden())

  // Keyless real-desktop trial & dry-run rehearsal (bilingual, zero network requests).
  const trialNetworkRequests = []
  const onTrialRequest = (req) => {
    const reqUrl = req.url()
    if (!reqUrl.startsWith(origin) && !reqUrl.startsWith('data:')) trialNetworkRequests.push(reqUrl)
  }
  page.on('request', onTrialRequest)
  try {
    // 1. Fresh install Welcome shows #welcomeTrial as primary entry alongside practice, voice, and desktop setup.
    await page.goto(url + '&fresh')
    await page.waitForSelector('body[data-ready=yes]')
    assert(await $('welcomeTrial').isVisible())
    assert.equal(
      await $('welcomeTrial').innerText(),
      lang === 'en' ? 'Try on your real desktop — no account' : '无需账号，试用真实桌面',
    )
    assert(await $('launchDemo').isVisible())
    assert(await $('welcomeVoice').isVisible())
    assert(await $('welcomeDesktop').isVisible())

    // 2. Configured user standby lands directly on floating bar, and #reopenLaunch in settings reopens Welcome.
    await page.goto(url + '&standby')
    await page.waitForSelector('body.standby[data-ready=yes]')
    assert(await $('welcome').isHidden())
    await $('launchSettings').click()
    assert(await $('reopenLaunch').isVisible())
    await $('reopenLaunch').click()
    await $('welcome').waitFor({ state: 'visible' })
    assert(await $('welcomeTrial').isVisible())

    // 3. openKeylessTrial() jumps directly from #launchDesktop to #launchTrial, and #trialConnectModel returns to #launchDesktop.
    await $('welcomeDesktop').click()
    assert(await $('launchDesktop').isVisible())
    assert.equal(await page.evaluate(() => typeof window.openKeylessTrial), 'function')
    assert.equal(await page.evaluate(() => window.openKeylessTrial()), true)
    assert(await $('launchTrial').isVisible())
    assert(await $('launchDesktop').isHidden())
    await $('trialConnectModel').click()
    assert(await $('launchDesktop').isVisible())
    await page.evaluate(() => window.openKeylessTrial())
    assert(await $('launchTrial').isVisible())

    // 4. Step 1: Dry-run preview (dryRun: true) works without Accessibility permission or mic permission.
    await emit('displays', [
      { id: 1, primary: true, label: 'Built-in', bounds: { x: 0, y: 0, width: 1440, height: 900 }, workArea: { x: 0, y: 25, width: 1440, height: 875 }, scaleFactor: 2 },
    ])
    await page.evaluate(() => {
      window.submittedCommands = []
      window.configuredHistory = []
      window.openedSettings = []
      window.trialScrolls = []
      window.layouts = []
      window.mockTrialPermDeny = true
    })
    await $('trialStartPreview').click()
    await page.waitForSelector('#trialModeBadge[data-mode="dry-run"]')
    assert.equal(await page.evaluate(() => window.applied.dryRun), true)
    assert.equal(await page.evaluate(() => window.applied.desktop), true)
    assert.equal(await page.evaluate(() => window.applied.mode), 'local')
    // Floating trial mode hides header controls (#launchSettings, #language, #minimize, #maximize) and never collapses layout via hidden #dock.
    assert(await $('launchSettings').isHidden())
    assert(await $('language').isHidden())
    assert(await $('minimize').isHidden())
    assert(await $('maximize').isHidden())
    await page.waitForTimeout(40)
    assert.equal(
      await page.evaluate(() => (window.layouts || []).some((h) => h <= 82)),
      false,
      'floating trial mode must never send a collapsed layout height from hidden #dock',
    )
    assert.equal(
      await page.evaluate(() => window.submittedCommands[0]),
      lang === 'en' ? 'scroll down a little' : '向下滚动一点',
    )
    assert(await $('trialUndoScroll').isHidden())

    // Quick example buttons & typed local commands work offline without mic.
    await page.locator('#trialExamples button[data-trial-cmd="mark"]').click()
    await $('trialCommand').fill(lang === 'en' ? 'clear marks' : '清除标注')
    await $('trialSend').click()
    assert.deepEqual(
      await page.evaluate(() => window.submittedCommands.slice(-2)),
      lang === 'en'
        ? ['mark 500,500 Target area', 'clear marks']
        : ['圈出 500,500 试用标注', '清除标注'],
    )

    // Out-of-scope natural language command shows local command examples without network calls.
    await $('trialCommand').fill(lang === 'en' ? 'summarize this entire webpage' : '帮我总结这个网页')
    await $('trialSend').click()
    assert(await $('trialUnsupportedHelp').isVisible())
    assert((await page.locator('#trialSupportedExamples button').count()) >= 4)

    // 5. Step 2: Permission denied shows OS recovery steps, opens system settings, and allows continuing dry-run or practice canvas.
    await $('trialExecute').click()
    assert(await $('trialPermissionHelp').isVisible())
    assert.match(
      await $('trialPermSteps').innerText(),
      lang === 'en' ? /Privacy & Security/ : /隐私与安全性.*辅助功能/,
    )
    await $('trialOpenAccessibility').click()
    assert.deepEqual(await page.evaluate(() => window.openedSettings), ['accessibility'])
    assert(await $('trialUndoScroll').isHidden())
    await $('trialContinueDryRun').click()
    await page.waitForSelector('#trialModeBadge[data-mode="dry-run"]')
    assert(await $('trialPermissionHelp').isHidden())

    // 6. Step 2: Target window outside shared area (#143) stops execution and prompts reselect without marking success.
    await $('trialCommand').fill(lang === 'en' ? 'scroll up 50' : '向上滚动 50')
    await $('trialSend').click()
    assert.equal(await $('trialScrollAmount').innerText(), '↑ 50')
    await page.evaluate(() => {
      window.mockTrialPermDeny = false
      window.mockTrialScrollMode = 'outside'
    })
    await $('trialExecute').click()
    await page.waitForSelector('#trialModeBadge[data-mode="warn"]')
    assert.deepEqual(await page.evaluate(() => window.trialScrolls.at(-1)), { direction: 'up', distance: 50 })
    assert(await $('trialReselect').isVisible())
    assert(await $('trialUndoScroll').isHidden())
    assert.match(
      await $('trialStatus').innerText(),
      lang === 'en' ? /outside the shared area/ : /共享区域外/,
    )

    // 7. Retry the previewed scroll, then undo only that scroll.
    await page.evaluate(() => {
      window.mockTrialScrollMode = 'ok'
      window.trialScrolls = []
    })
    await $('trialExecute').click()
    await page.waitForSelector('#trialModeBadge[data-mode="real-done"]')
    assert.equal(await page.evaluate(() => window.applied.dryRun), false)
    assert(await $('trialUndoScroll').isVisible())
    await $('trialUndoScroll').click()
    await page.waitForFunction(() => (window.trialScrolls?.length ?? 0) === 2)
    assert.deepEqual(await page.evaluate(() => window.trialScrolls), [{ direction: 'up', distance: 50 }, { undo: true }])
    assert(await $('trialUndoScroll').isHidden())
    for (const [command, direction, distance] of [['scroll down 50', 'down', 50], ['向上滚动 730', 'up', 730]]) {
      await $('trialCommand').fill(command)
      await $('trialSend').click()
      assert.deepEqual(await page.evaluate(() => window.trialScrolls.at(-1)), { direction, distance })
    }

    // Exercise the real local parser and approval path, replacing only the OS driver.
    await page.evaluate(async () => {
      const { Session } = await import('/src/session.mjs')
      window.trialKeys = []
      window.trialSession = new Session({
        focusToken: () => 42,
        perform: (a) => window.trialKeys.push(a.key),
      }, (state) => window.receive('state', state))
      Object.assign(window.trialSession.config, window.applied)
    })
    for (const accept of [false, true]) {
      await $('trialCommand').fill(lang === 'en' ? 'page down' : '下一页')
      await $('trialSend').click()
      await $('review').waitFor({ state: 'visible' })
      assert(await $('allow').isVisible() && await $('deny').isVisible())
      assert.deepEqual(await page.evaluate(() => window.trialKeys), [])
      await $(accept ? 'allow' : 'deny').click()
      await $('review').waitFor({ state: 'hidden' })
      assert.deepEqual(await page.evaluate(() => window.trialKeys), accept ? ['pagedown'] : [])
      assert.equal(await $('feedback').evaluate((el) => el.parentElement.id), 'dock')
    }
    await page.evaluate(() => { delete window.trialSession })

    // Stop during a pending slow scroll discards any late result.
    await page.evaluate(() => {
      window.mockTrialScrollMode = 'slow'
      window.calls = []
    })
    await $('trialExecute').click()
    await $('trialStop').click()
    await page.waitForTimeout(240)
    assert.equal(await page.evaluate(() => window.calls.includes('stop')), true)
    assert.match(await $('trialStatus').innerText(), lang === 'en' ? /Stopped/ : /已停止/)
    await $('trialExecute').click()
    await page.keyboard.press('Escape')
    await page.waitForTimeout(240)
    assert(await $('trialUndoScroll').isHidden())
    assert.match(await $('trialStatus').innerText(), lang === 'en' ? /Stopped/ : /已停止/)

    // End trial returns cleanly to Welcome without flashing #launchDesktop mid-teardown.
    await page.evaluate(() => {
      window.mockConfigureDelayMs = 40
      window.launchDesktopFlashed = false
      const target = document.getElementById('launchDesktop')
      window._trialFlashObs = new MutationObserver(() => {
        if (!target.hidden) window.launchDesktopFlashed = true
      })
      window._trialFlashObs.observe(target, { attributes: true, attributeFilter: ['hidden'] })
    })
    await $('trialEnd').click()
    await $('welcome').waitFor({ state: 'visible' })
    await page.evaluate(() => {
      window._trialFlashObs?.disconnect()
      window.mockConfigureDelayMs = 0
    })
    assert.equal(await page.evaluate(() => window.launchDesktopFlashed), false)
    assert.equal(await page.evaluate(() => document.body.classList.contains('trial-floating')), false)

    // 8. openKeylessTrial() called from an active non-trial desktop session enters non-floating setup deterministically and sequences teardown before dry-run.
    await emit('configured', {
      desktop: true,
      mode: 'vision',
      modelSlot: 'deepseek',
      dryRun: false,
      guide: false,
      speed: 'fast',
    })
    await page.evaluate(() => {
      window.configuredHistory = []
      window.mockConfigureDelayMs = 80
      window.mockTrialPermDeny = false
    })
    assert.equal(await page.evaluate(() => window.openKeylessTrial()), true)
    assert(await $('launchTrial').isVisible())
    assert.equal(await $('trialModeBadge').getAttribute('data-mode'), 'setup')
    assert.equal(await page.evaluate(() => document.body.classList.contains('trial-floating')), false)
    // Clicking Start Preview immediately waits for desktop teardown before applying dry-run.
    await $('trialStartPreview').click()
    await page.waitForSelector('#trialModeBadge[data-mode="dry-run"]')
    assert.deepEqual(
      await page.evaluate(() =>
        window.configuredHistory.map((c) => ({ desktop: Boolean(c.desktop), dryRun: Boolean(c.dryRun) })),
      ),
      [
        { desktop: false, dryRun: false },
        { desktop: true, dryRun: true },
      ],
    )
    await page.evaluate(() => {
      window.mockConfigureDelayMs = 0
    })
    await $('trialEnd').click()
    await $('welcome').waitFor({ state: 'visible' })

    // 9. Applying a non-trial desktop configuration (e.g. via Settings) while on Keyless Trial
    // must exit trial mode, dismiss #launch, expose #dock, and reserve non-zero AX dock height.
    assert.equal(await page.evaluate(() => window.openKeylessTrial()), true)
    await $('launchTrial').waitFor({ state: 'visible' })
    await emit('configured', {
      desktop: true,
      mode: 'vision',
      modelSlot: 'deepseek',
      dryRun: false,
      guide: false,
      axTree: true,
      speed: 'fast',
    })
    assert(await $('launchTrial').isHidden())
    assert(await $('launch').isHidden())
    assert.equal(await page.evaluate(() => document.body.classList.contains('starting')), false)
    assert.equal(await page.evaluate(() => document.body.classList.contains('trial-floating')), false)
    assert.equal(await page.evaluate(() => document.body.classList.contains('ax-stable')), true)
    assert(await $('panelWorkflows').isVisible())

    // 10. Entering Desktop Local AX directly from Launch (.starting active) must reserve real
    // non-zero dock and feedback heights (never 0px) and keep messageReview buttons unclipped.
    await emit('configured', { desktop: false, mode: 'local', dryRun: false, guide: false, speed: 'normal' })
    await page.evaluate(() => {
      document.body.classList.add('starting')
      document.getElementById('launch').hidden = false
    })
    await emit('configured', {
      desktop: true,
      mode: 'local',
      dryRun: false,
      guide: false,
      localAx: true,
      askPolicy: 'always',
      speed: 'normal',
    })
    const axReserveMetrics = await page.evaluate(() => ({
      starting: document.body.classList.contains('starting'),
      axStable: document.body.classList.contains('ax-stable'),
      launchHidden: document.getElementById('launch').hidden,
      dockMinH: parseFloat(document.getElementById('dock').style.minHeight) || 0,
      fbMaxH: parseFloat(document.getElementById('feedback').style.maxHeight) || 0,
    }))
    assert.equal(axReserveMetrics.starting, false)
    assert.equal(axReserveMetrics.axStable, true)
    assert.equal(axReserveMetrics.launchHidden, true)
    assert(axReserveMetrics.dockMinH >= 180, 'expected non-zero reserved AX dock height, got ' + axReserveMetrics.dockMinH)
    assert(axReserveMetrics.fbMaxH >= 110, 'expected non-zero reserved AX feedback maxHeight, got ' + axReserveMetrics.fbMaxH)
    await emit('state', {
      id: 901,
      phase: 'review',
      text: '确认发送消息',
      messageReview: { recipient: 'Alice', text: 'Dinner at 7?' },
    })
    const reviewClip = await page.evaluate(() => {
      const fb = document.getElementById('feedback')
      const fbRect = fb.getBoundingClientRect()
      const allowRect = document.getElementById('allow').getBoundingClientRect()
      return {
        fbH: fbRect.height,
        scrollH: fb.scrollHeight,
        allowClipped: allowRect.bottom > fbRect.bottom + 1,
      }
    })
    assert.equal(reviewClip.allowClipped, false, 'Confirm button must stay unclipped in AX review card')
    assert(reviewClip.fbH >= 110, 'review feedback card must not be collapsed, got ' + reviewClip.fbH)
    await emit('state', { phase: 'idle' })

    // 11. Running a workflow from #workflowsPanel in Desktop Local AX mode must close the panel
    // and await layout settlement BEFORE invoking workflowRun (preventing localAx scope_changed).
    await page.evaluate(() => {
      window.mockWorkflows = [
        {
          id: 'wf-desktop-click',
          name: 'Click Save Draft',
          scope: 'desktop',
          params: [],
          steps: [{ name: 'click', target: 'Save Draft', role: 'button' }],
        },
      ]
      window.workflowRuns = []
      window.calls = []
    })
    await $('panelWorkflows').click()
    await $('workflowsPanel').waitFor({ state: 'visible' })
    await page.evaluate(() => { window.calls = [] })
    await page.locator('.wfCard[data-workflow-id="wf-desktop-click"] [data-wf-action="run"]').click()
    await page.waitForFunction(() => window.workflowRuns.length === 1)
    assert(await $('workflowsPanel').isHidden())
    const runCallOrder = await page.evaluate(() => ({
      layoutIdx: window.calls.indexOf('layout'),
      runIdx: window.calls.indexOf('workflowRun'),
    }))
    assert(
      runCallOrder.layoutIdx >= 0 && runCallOrder.layoutIdx < runCallOrder.runIdx,
      'expected layout before workflowRun, got ' + JSON.stringify(runCallOrder),
    )

    assert.deepEqual(trialNetworkRequests, [], 'keyless desktop trial must make zero external network requests')
  } finally {
    page.off('request', onTrialRequest)
  }

  assert.deepEqual(errors, [])
  await page.close()

  // Live Playwright check of the local Settings -> Captions fixture driven by GuidedWalkthrough.
  const fixtureUrl = pathToFileURL(resolve('tools/fixtures/captions-walkthrough.html')).href
  const fixturePage = await browser.newPage({ viewport: { width: 960, height: 700 } })
  const fixtureErrors = []
  fixturePage.on('pageerror', (error) => fixtureErrors.push(error.message))
  try {
    await fixturePage.goto(`${fixtureUrl}?lang=${lang}`)
    const overlays = []
    const states = []
    let polls = 0
    const engine = new GuidedWalkthrough({
      backoffMs: [10, 15, 25],
      maxIdlePolls: 20,
      maxVerifyCallsPerStep: 10,
      async observe(signal) {
        signal.throwIfAborted()
        const shot = await fixturePage.screenshot({ type: 'jpeg', quality: 60 })
        signal.throwIfAborted()
        const dom = await fixturePage.evaluate(() => window.__walkthroughFixture.getState())
        return {
          frame: 'data:image/jpeg;base64,' + shot.toString('base64'),
          hash: createHash('sha256').update(shot).digest('hex'),
          state: dom,
        }
      },
      async inspect(context, obs) {
        const s = obs.state
        const zh = lang === 'zh'
        if (s.captionsOn) {
          return {
            status: 'complete',
            message: zh ? '字幕已开启，教学完成。' : 'Captions are now on. Walkthrough complete.',
          }
        }
        if (s.view !== 'player') {
          return {
            status: 'paused',
            reason: 'wrong_panel',
            message: zh ? '当前在帮助面板，请返回播放器后继续。' : 'On Help panel. Return to Player and resume.',
          }
        }
        if (!s.settingsOpen) {
          return {
            status: 'step',
            stepNumber: 1,
            stepKey: 'open-settings',
            instruction: zh ? '请点击「设置」按钮' : 'Click Settings',
            expectedVisibleState: zh ? '设置面板已展开' : 'Settings panel is visible',
            highlight: { name: 'mark', ...s.settingsRect, shape: 'box', color: 'blue', label: zh ? '设置' : 'Settings' },
          }
        }
        return {
          status: 'step',
          stepNumber: 2,
          ...(context.currentStep?.stepKey === 'open-settings' && {
            verifiedStep: 'open-settings',
            stepEvidence: 'The Settings panel is open.',
          }),
          stepKey: 'toggle-captions',
          instruction: zh ? '请开启「字幕」开关' : 'Turn on Captions',
          expectedVisibleState: zh ? '字幕开关显示已开启' : 'Captions switch is On',
          highlight: { name: 'mark', ...s.captionsRect, shape: 'box', color: 'blue', label: zh ? '字幕' : 'Captions' },
        }
      },
      overlay: (a) => overlays.push(a),
      sleep: async () => {
        polls++
        if (polls === 1) await fixturePage.evaluate(() => window.__walkthroughFixture.tickAnimation())
        if (polls === 2) await fixturePage.evaluate(() => window.__walkthroughFixture.shiftLayout(48))
        if (polls === 3) await fixturePage.click('#settingsBtn')
        if (polls === 4) await fixturePage.click('#captionsToggle')
      },
    })
    const outcome = await engine.run({
      goal: lang === 'zh' ? '教我怎么开启字幕，我自己来点' : 'Show me how to turn on captions. Let me do the clicking.',
      update: (phase, text, extra) => states.push({ phase, text, ...extra }),
    })
    assert.equal(outcome.status, 'complete')
    assert.equal(outcome.alreadyComplete, false)
    assert.equal(states.some((s) => s.walkthrough?.stepKey === 'open-settings'), true)
    assert.equal(states.some((s) => s.walkthrough?.stepKey === 'toggle-captions'), true)
    assert.equal(overlays.at(-1)?.name, 'clear')

    // Verify already-enabled initial state finishes immediately without highlights.
    await fixturePage.goto(`${fixtureUrl}?lang=${lang}&captions=on`)
    overlays.length = 0
    const alreadyDone = await engine.run({
      goal: lang === 'zh' ? '教我怎么开启字幕，我自己来点' : 'Show me how to turn on captions. Let me do the clicking.',
      update() {},
    })
    assert.equal(alreadyDone.status, 'complete')
    assert.equal(alreadyDone.alreadyComplete, true)
    assert.equal(overlays.filter((a) => a.name === 'mark').length, 0)
    assert.deepEqual(fixtureErrors, [])
  } finally {
    await fixturePage.close()
  }
  console.log(lang, 'incremental speech consent, hints, keyless trial and canvas isolation OK')
}
