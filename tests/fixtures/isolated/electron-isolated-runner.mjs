// Real Electron verification runner for desktop/isolated-workflow.mjs.
// Exercises agenda & quotes drafts in temporary login-free hidden windows,
// verifies focus isolation on a visible foreground typing window, Save=1 / Stop=0 /
// post-save verification loss=unknown / duplicate=2 / all 4 disruption classes,
// clean profile separation across runs, and network/public-web blocking.

import assert from 'node:assert/strict'
import electron from 'electron'
import { createIsolatedWorkflowRunner } from '../../../desktop/isolated-workflow.mjs'

const { app, BrowserWindow } = electron

function dataHtml(title, body) {
  return 'data:text/html;charset=utf-8,' + encodeURIComponent(`<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`)
}

async function runAll() {
  let clipboardAccessed = false
  const guardedElectron = {
    BrowserWindow: electron.BrowserWindow,
    session: electron.session,
    get clipboard() {
      clipboardAccessed = true
      return electron.clipboard
    },
  }

  const fg = new BrowserWindow({
    width: 480,
    height: 320,
    show: false,
    focusable: true,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  })
  let fgBlurCount = 0
  fg.on('blur', () => fgBlurCount++)
  await fg.loadURL(
    dataHtml(
      'Foreground Typing',
      '<textarea id="t" autofocus></textarea><script>window.areaBlurs=0;const t=document.getElementById("t");t.focus();t.addEventListener("blur",()=>window.areaBlurs++);</script>',
    ),
  )
  await fg.webContents.executeJavaScript('document.getElementById("t").focus(); window.areaBlurs = 0', false)

  const runner = createIsolatedWorkflowRunner(guardedElectron)
  const approveAll = async (proposal) => ({ accept: true, id: proposal.id })

  const results = {}

  // 1. Agenda normal: 1 save event, foreground untouched, storage & cache cleared.
  const blurBeforeAgenda = fgBlurCount
  const areaBeforeAgenda = await fg.webContents.executeJavaScript('window.areaBlurs', false)
  const agendaProgress = []
  results.agendaNormal = await runner.run(
    { workflow: 'agenda' },
    { requestApproval: approveAll, onProgress: (p) => agendaProgress.push(p.stage) },
  )
  await runner.whenIdle()
  results.agendaFocus = {
    winBlurDelta: fgBlurCount - blurBeforeAgenda,
    areaBlurDelta: (await fg.webContents.executeJavaScript('window.areaBlurs', false)) - areaBeforeAgenda,
    leakedWindows: BrowserWindow.getAllWindows().length - 1,
    progressStages: agendaProgress,
  }

  // 2. Agenda restart: clean profile check (no residual localStorage from run 1).
  results.agendaLimited = await runner.run({ workflow: 'agenda', actionLimit: 3 }, { requestApproval: approveAll })
  await runner.whenIdle()
  results.agendaRestart = await runner.run({ workflow: 'agenda', actionLimit: 4 }, { requestApproval: approveAll })
  await runner.whenIdle()

  // 3. Quotes normal: 1 save event, Cedar $387 PO-142, foreground untouched.
  const blurBeforeQuotes = fgBlurCount
  results.quotesNormal = await runner.run({ workflow: 'quotes', actionLimit: 7 }, { requestApproval: approveAll })
  await runner.whenIdle()
  results.quotesFocus = {
    winBlurDelta: fgBlurCount - blurBeforeQuotes,
    leakedWindows: BrowserWindow.getAllWindows().length - 1,
  }

  // 4. Stop before Save + delayed/stale approval ignored -> saveEvents === 0.
  let lateApprovalResolved = false
  results.stopBeforeSave = await runner.run(
    { workflow: 'agenda' },
    {
      requestApproval: async (proposal) => {
        if (proposal.isSave) {
          setTimeout(() => runner.stop('user-stopped'), 15)
          await new Promise((r) => setTimeout(r, 80))
          lateApprovalResolved = true
          return { accept: true, id: proposal.id }
        }
        return { accept: true, id: proposal.id }
      },
    },
  )
  await runner.whenIdle()
  results.stopBeforeSaveMeta = { lateApprovalResolved }

  // 5. Lost verification after Save dispatched -> outcome === 'unknown', dispatched === true, 0 retries.
  let saveApprovals = 0
  results.lostAfterSave = await runner.run(
    { workflow: 'quotes' },
    {
      requestApproval: async (proposal) => {
        if (proposal.isSave) saveApprovals++
        return { accept: true, id: proposal.id }
      },
      onAfterSaveDispatch: async ({ targetWindow }) => {
        if (targetWindow && !targetWindow.isDestroyed()) targetWindow.destroy()
      },
    },
  )
  await runner.whenIdle()
  results.lostAfterSaveMeta = { saveApprovals }

  // 6. Duplicate save detection -> submits === 2 -> outcome === 'failed', reason === 'duplicate-save'.
  results.duplicateSave = await runner.run(
    { workflow: 'agenda' },
    {
      requestApproval: approveAll,
      onAfterSaveDispatch: async ({ targetWindow }) => {
        await targetWindow.webContents.executeJavaScript('document.querySelector("#save").click()', false)
      },
    },
  )
  await runner.whenIdle()

  // 7. Classified disruption: window-activated (hidden window unexpectedly shown/focused before Save).
  let activatedWindowRef = null
  results.windowActivated = await runner.run(
    { workflow: 'agenda' },
    {
      onReady: ({ targetWindow }) => {
        activatedWindowRef = targetWindow
      },
      requestApproval: async (proposal, signal) => {
        if (proposal.isSave) {
          setTimeout(() => {
            if (activatedWindowRef && !activatedWindowRef.isDestroyed()) {
              activatedWindowRef.showInactive()
            }
          }, 15)
          return await new Promise((resolve) => {
            const t = setTimeout(() => resolve({ accept: true, id: proposal.id }), 500)
            signal.addEventListener('abort', () => {
              clearTimeout(t)
              resolve(false)
            })
          })
        }
        return { accept: true, id: proposal.id }
      },
    },
  )
  await runner.whenIdle()

  // 8. Classified disruption: background-crash (renderer crashes before Save).
  let crashWindowRef = null
  results.backgroundCrash = await runner.run(
    { workflow: 'agenda' },
    {
      onReady: ({ targetWindow }) => {
        crashWindowRef = targetWindow
      },
      requestApproval: async (proposal, signal) => {
        if (proposal.isSave) {
          setTimeout(() => {
            if (crashWindowRef && !crashWindowRef.isDestroyed()) {
              crashWindowRef.webContents.forcefullyCrashRenderer()
            }
          }, 15)
          return await new Promise((resolve) => {
            const t = setTimeout(() => resolve({ accept: true, id: proposal.id }), 1500)
            signal.addEventListener('abort', () => {
              clearTimeout(t)
              resolve(false)
            })
          })
        }
        return { accept: true, id: proposal.id }
      },
    },
  )
  await runner.whenIdle()

  // 9. Classified disruption: session-terminated (target window destroyed before Save).
  let termWindowRef = null
  results.sessionTerminated = await runner.run(
    { workflow: 'quotes' },
    {
      onReady: ({ targetWindow }) => {
        termWindowRef = targetWindow
      },
      requestApproval: async (proposal, signal) => {
        if (proposal.isSave) {
          setTimeout(() => {
            if (termWindowRef && !termWindowRef.isDestroyed()) termWindowRef.destroy()
          }, 15)
          return await new Promise((resolve) => {
            const t = setTimeout(() => resolve({ accept: true, id: proposal.id }), 1000)
            signal.addEventListener('abort', () => {
              clearTimeout(t)
              resolve(false)
            })
          })
        }
        return { accept: true, id: proposal.id }
      },
    },
  )
  await runner.whenIdle()

  // 10. Classified disruption: user-input (user takeover reported before Save).
  results.userInput = await runner.run(
    { workflow: 'agenda' },
    {
      requestApproval: async (proposal, signal) => {
        if (proposal.isSave) {
          setTimeout(() => runner.reportUserInput('foreground-keyboard'), 15)
          return await new Promise((resolve) => {
            const t = setTimeout(() => resolve({ accept: true, id: proposal.id }), 1000)
            signal.addEventListener('abort', () => {
              clearTimeout(t)
              resolve(false)
            })
          })
        }
        return { accept: true, id: proposal.id }
      },
    },
  )
  await runner.whenIdle()

  // 11. Public web network blocking inside isolated practice window.
  let fetchBlocked = false
  results.networkBlocked = await runner.run(
    { workflow: 'agenda' },
    {
      onReady: async ({ targetWindow }) => {
        fetchBlocked = await targetWindow.webContents.executeJavaScript(
          'fetch("https://example.com/mutate", { method: "POST" }).then(() => false, () => true)',
          false,
        )
      },
      requestApproval: approveAll,
    },
  )
  await runner.whenIdle()
  results.networkBlockedMeta = { fetchBlocked }

  const finalLeakedWindows = BrowserWindow.getAllWindows().length - 1
  if (!fg.isDestroyed()) fg.destroy()

  assert.equal(finalLeakedWindows, 0)
  console.log(
    'ISOLATED_WORKFLOW_REPORT ' +
      JSON.stringify({
        ok: true,
        platform: process.platform,
        clipboardAccessed,
        finalLeakedWindows,
        results,
      }),
  )
}

app.whenReady().then(
  async () => {
    try {
      await runAll()
      app.exit(0)
    } catch (err) {
      console.error(err)
      app.exit(1)
    }
  },
  (err) => {
    console.error(err)
    app.exit(1)
  },
)
