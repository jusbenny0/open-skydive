import { en, pick, t } from './language.mjs'
import { planLocal } from '../src/local.mjs'
import { defaults } from '../src/session.mjs'

const $ = (id) => document.getElementById(id)
const DEFAULT_SCROLL = 200

export const SUPPORTED_LOCAL_COMMANDS = Object.freeze([
  { id: 'scroll-down', zh: '向下滚动一点', en: 'scroll down a little' },
  { id: 'scroll-up', zh: '向上滚动一点', en: 'scroll up a little' },
  { id: 'mark', zh: '圈出 500,500 试用标注', en: 'mark 500,500 Target area' },
  { id: 'clear', zh: '清除标注', en: 'clear marks' },
  { id: 'page-down', zh: '下一页', en: 'page down' },
  { id: 'page-up', zh: '上一页', en: 'page up' },
])

export function trialExampleCommand(id, isEn = en) {
  const found = SUPPORTED_LOCAL_COMMANDS.find((item) => item.id === id)
  if (!found) return ''
  return isEn ? found.en : found.zh
}

export function isPermissionErrorMessage(message) {
  return /辅助功能|Accessibility|屏幕录制|Screen Recording|Wayland|guide-only|仅标注|权限|permission/i.test(
    String(message || ''),
  )
}

export function isTargetAreaErrorMessage(message) {
  return /共享区域|显示器已变化|屏幕已锁定|请先点击.*窗口|可滚动|控制条遮挡|其他窗口遮挡|置于最前|目标已变化|重新选择/i.test(
    String(message || ''),
  )
}

export function permissionRecoverySteps(platform, detail = '', isEn = en) {
  const extra = detail ? (isEn ? ` (${detail})` : `（${detail}）`) : ''
  if (platform === 'darwin') {
    return isEn
      ? `Grant Accessibility (and Screen Recording for visual verification) in System Settings → Privacy & Security, then restart or recheck${extra}. You can keep using Dry-run mode or switch to the offline practice canvas right away.`
      : `请打开「系统设置 → 隐私与安全性 → 辅助功能」（如需画面核验，同时开启「屏幕录制」），勾选 Open Skydive 后重启或点击重新检测${extra}。现在也可继续使用「预演模式」或回到「离线练习画布」。`
  }
  if (platform === 'win32') {
    return isEn
      ? `Make sure Open Skydive runs at the same privilege level as the target window and the screen is unlocked${extra}. You can continue in Dry-run mode or switch to the offline practice canvas.`
      : `请确认 Open Skydive 与目标窗口使用相同权限级别并保持屏幕已解锁${extra}。你也可以继续使用「预演模式」或回到「离线练习画布」。`
  }
  return isEn
    ? `Real desktop control on Linux requires an X11 session (or a Wayland session with desktop input and emergency stop enabled)${extra}. You can continue in Dry-run mode or open the offline practice canvas.`
    : `Linux 真实桌面控制需要 X11 会话（或在 Wayland 下授予桌面输入并确认全局停止快捷键）${extra}。你也可以继续使用「预演模式」或回到「离线练习画布」。`
}

export function createDesktopTrial({
  call,
  getCaps,
  getCfg,
  syncDisplays,
  displayName,
  onConnectModel,
  onOpenPractice,
  onEndTrial,
  onError,
}) {
  let active = false
  let ending = false
  let tearingDown = false
  let awaitingTrialConfig = false
  let pendingTeardown = null
  let stage = 'setup' // 'setup' | 'dry-run' | 'real' | 'real-succeeded' | 'permission-denied' | 'target-lost'
  let busy = false
  let runSeq = 0
  let selectedDisplayId = null
  let trialRegion = null
  let previewDy = DEFAULT_SCROLL
  let realExecuted = false
  let statusText = ''
  let statusTone = 'normal' // 'normal' | 'ok' | 'error'
  let permDetail = ''
  let unsupportedInput = ''

  function isActive() {
    return active
  }

  function isFloating() {
    return active && !ending && !tearingDown && Boolean(getCfg()?.desktop)
  }

  function setStatus(text, tone = 'normal') {
    statusText = text || ''
    statusTone = tone
    const el = $('trialStatus')
    if (!el) return
    el.hidden = !statusText
    el.textContent = statusText
    el.dataset.tone = statusTone
    el.dataset.error = statusTone === 'error' ? 'yes' : 'no'
  }

  function showUnsupported(rawCommand) {
    unsupportedInput = rawCommand
    const box = $('trialUnsupportedHelp')
    const text = $('trialUnsupportedText')
    const list = $('trialSupportedExamples')
    if (!box || !text || !list) return
    text.textContent = en
      ? `“${rawCommand}” is outside offline local commands. Keyless mode runs fixed local commands with zero network requests. Try one below, or connect a vision model for natural language:`
      : `「${rawCommand}」超出离线本地指令范围。免 Key 模式仅在本地运行以下固定指令（零联网）；如需自然语言操作任意界面，可点击下方「连接视觉模型」：`
    list.replaceChildren(
      ...SUPPORTED_LOCAL_COMMANDS.map((item) => {
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.className = 'outline'
        const cmd = en ? item.en : item.zh
        btn.textContent = cmd
        btn.onclick = () => runCommand(cmd)
        return btn
      }),
    )
    box.hidden = false
  }

  function hideUnsupported() {
    unsupportedInput = ''
    const box = $('trialUnsupportedHelp')
    if (box) box.hidden = true
  }

  function showPermissionHelp(detail = '') {
    permDetail = detail
    stage = 'permission-denied'
    realExecuted = false
    const box = $('trialPermissionHelp')
    if (!box) return
    const platform = getCaps()?.platform || 'darwin'
    $('trialPermSteps').textContent = permissionRecoverySteps(platform, detail)
    const isMac = platform === 'darwin'
    $('trialOpenAccessibility').hidden = !isMac
    $('trialOpenScreen').hidden = !isMac
    box.hidden = false
    update()
  }

  function hidePermissionHelp() {
    permDetail = ''
    const box = $('trialPermissionHelp')
    if (box) box.hidden = true
  }

  function trialConfig(dryRun) {
    return {
      desktop: true,
      mode: 'local',
      dryRun: Boolean(dryRun),
      guide: false,
      displayId: selectedDisplayId,
      region: trialRegion,
      moveTakeover: false,
      speed: 'normal',
      quick: true,
      localOcr: false,
      axTree: false,
      askPolicy: 'always',
      countdown: false,
    }
  }

  async function configureTrial(dryRun) {
    awaitingTrialConfig = true
    try {
      return await call('configure', trialConfig(dryRun))
    } catch (e) {
      awaitingTrialConfig = false
      throw e
    }
  }

  function update() {
    const caps = getCaps() || {}
    if (caps.linuxSession?.wayland && $('trialStep2Hint')) {
      $('trialStep2Hint').textContent = pick(
        'Place a scrollable window at the center of the shared area. Confirm the stop shortcut, then share the same monitor and allow mouse control. Each scroll targets the center, even if the window changes.',
        '请将可滚动窗口放在共享区域中心。确认停止快捷键后，选择同一显示器并允许鼠标控制。即使窗口变化，每次滚动仍以区域中心为目标。',
        'Coloca la ventana en el centro del área compartida. Confirma el atajo de parada, comparte el mismo monitor y permite el control del ratón. Cada desplazamiento apunta al centro, aunque cambie la ventana.',
      )
    }
    const cfg = getCfg() || defaults
    const displays = Array.isArray(caps.displays) ? caps.displays : []
    selectedDisplayId = syncDisplays($('trialDisplay'), caps.displays, selectedDisplayId)
    const missingDisplay = selectedDisplayId === ''
    if (missingDisplay) trialRegion = null
    const floating = isFloating()
    document.body.classList.toggle('trial-floating', floating)

    const screenName = displayName(displays, selectedDisplayId)
    $('trialDisplayRow').hidden = !Array.isArray(caps.displays) || (floating && !missingDisplay)
    $('trialRegionRow').hidden = missingDisplay
    $('trialFullScreen').hidden = !trialRegion
    $('trialRegionLabel').textContent = trialRegion
      ? `${trialRegion.width} × ${trialRegion.height}`
      : pick(`Full ${screenName}`, `整个${screenName}`)

    const effectiveDesktop = !ending && !tearingDown && Boolean(cfg.desktop)
    const badge = $('trialModeBadge')
    if (badge) {
      if (stage === 'permission-denied') {
        badge.dataset.mode = 'warn'
        badge.textContent = en ? 'Permission needed' : '需要权限'
      } else if (stage === 'target-lost') {
        badge.dataset.mode = 'warn'
        badge.textContent = en ? 'Reselect window' : '需重选区域'
      } else if (stage === 'real-succeeded' || (effectiveDesktop && !cfg.dryRun && realExecuted)) {
        badge.dataset.mode = 'real-done'
        badge.textContent = en ? 'Real scroll sent' : '已发送真实滚动'
      } else if (effectiveDesktop && !cfg.dryRun) {
        badge.dataset.mode = 'real'
        badge.textContent = en ? 'Real desktop · Local' : '真实执行 · 本地'
      } else if (effectiveDesktop && cfg.dryRun) {
        badge.dataset.mode = 'dry-run'
        badge.textContent = en ? 'Dry-run · Zero OS input' : '预演中 · 零系统输入'
      } else {
        badge.dataset.mode = 'setup'
        badge.textContent = en ? 'Ready to preview' : '预演准备'
      }
    }

    const inDesktop = effectiveDesktop
    $('trialLiveControls').hidden = !inDesktop && stage === 'setup'
    $('trialStartPreview').hidden = inDesktop && cfg.dryRun === true
    $('trialUndoScroll').hidden = !realExecuted || !inDesktop || cfg.dryRun === true
    $('trialReselect').hidden = stage !== 'target-lost' && !missingDisplay
    $('trialEnd').hidden = !inDesktop && stage === 'setup'
    $('trialExecute').disabled = busy || missingDisplay
    $('trialScrollAmount').textContent = `${previewDy < 0 ? '↑' : '↓'} ${Math.abs(previewDy)}`
    $('trialStartPreview').disabled = busy || missingDisplay
    $('trialUndoScroll').disabled = busy || !realExecuted
    $('trialSend').disabled = busy || missingDisplay
    $('trialCrop').disabled = busy
    $('trialFullScreen').disabled = busy
    $('trialDisplay').disabled = busy
    $('trialConnectModel').disabled = busy
    $('trialEnd').disabled = busy
    $('trialStop').disabled = false
    for (const btn of $('trialExamples').querySelectorAll('button')) {
      btn.disabled = busy || missingDisplay
    }
    if (missingDisplay && active) {
      setStatus(en ? 'Select a display to continue.' : '请重新选择要共享的屏幕。', 'error')
    }
    if (unsupportedInput && $('trialUnsupportedHelp') && !$('trialUnsupportedHelp').hidden) {
      showUnsupported(unsupportedInput)
    }
    if (permDetail && $('trialPermissionHelp') && !$('trialPermissionHelp').hidden) {
      $('trialPermSteps').textContent = permissionRecoverySteps(caps.platform || 'darwin', permDetail)
    }
  }

  async function startDryRun(initialCommand = trialExampleCommand('scroll-down')) {
    if (busy) return false
    if (selectedDisplayId === '') {
      setStatus(en ? 'Select a display first.' : '请先选择共享屏幕。', 'error')
      return false
    }
    const seq = ++runSeq
    busy = true
    realExecuted = false
    hidePermissionHelp()
    hideUnsupported()
    setStatus(en ? 'Starting dry-run overlay preview (zero OS input)…' : '正在开启透明覆盖层预演（零系统输入）…')
    update()
    try {
      if (pendingTeardown) {
        await pendingTeardown
        if (seq !== runSeq) return false
      }
      const cfg = getCfg() || defaults
      if (!cfg.desktop || !cfg.dryRun || String(cfg.displayId ?? '') !== String(selectedDisplayId ?? '') || cfg.region !== trialRegion) {
        await configureTrial(true)
      }
      if (seq !== runSeq) return false
      stage = 'dry-run'
      previewDy = initialCommand ? verticalScroll(planLocal(initialCommand)) ?? DEFAULT_SCROLL : DEFAULT_SCROLL
      setStatus(
        en
          ? `Dry-run active (zero OS input): previewing “${initialCommand}” on the transparent overlay.`
          : `预演已开启（零系统输入）：正在屏幕覆盖层预演「${initialCommand}」。`,
        'normal',
      )
      update()
      if (initialCommand) {
        await call('submit', initialCommand)
      }
      return true
    } catch (e) {
      if (seq !== runSeq) return false
      const msg = e?.message || String(e)
      if (isTargetAreaErrorMessage(msg)) stage = 'target-lost'
      setStatus(t(msg), 'error')
      onError?.(msg)
      return false
    } finally {
      if (seq === runSeq) {
        busy = false
        update()
      }
    }
  }

  function verticalScroll(plan) {
    return plan.length === 2 && plan[0].name === 'scroll' && !plan[0].dx ? plan[0].dy : null
  }

  async function runRealScroll(dy, seq = ++runSeq) {
    const undo = dy == null
    busy = true
    realExecuted = false
    stage = 'real'
    hidePermissionHelp()
    hideUnsupported()
    setStatus(
      undo
        ? en
          ? 'Reversing the last scroll…'
          : '正在原窗口反向滚动…'
        : en
          ? 'Checking the target window before scrolling…'
          : '正在复核目标窗口并实际执行滚动…',
    )
    update()
    try {
      const request = undo ? { undo: true } : { direction: dy < 0 ? 'up' : 'down', distance: Math.abs(dy) }
      const result = await call('trialRunScroll', request)
      if (seq !== runSeq) return false
      if (result?.ok === true && result.executed === true && result.dryRun === false) {
        realExecuted = !undo
        stage = 'real-succeeded'
        const targetLabel = result.targetName
          ? en
            ? ` in ${result.targetName}`
            : `（目标窗口：${result.targetName}）`
          : ''
        if (undo) {
          setStatus(
            en
              ? `Sent the reverse scroll${targetLabel}.`
              : `已发送反向滚动${targetLabel}。`,
            'ok',
          )
        } else {
          const verifiedNote =
            result.observedChange === true
              ? en
                ? ' The screen changed.'
                : ' 已观测到画面变化。'
              : ''
          setStatus(
            en
              ? `Sent a scroll ${result.dy < 0 ? 'up' : 'down'}${targetLabel}.${verifiedNote} Use “Reverse scroll” to undo.`
              : `已发送向${result.dy < 0 ? '上' : '下'}滚动${targetLabel}。${verifiedNote}点击「反向滚动」可撤回。`,
            'ok',
          )
        }
        return true
      }
      const message = result?.message || (en ? 'Scroll did not complete.' : '未完成真实滚动，请检查目标窗口后重试。')
      if (isTargetAreaErrorMessage(message) || result?.reason === 'no_visible_change') stage = 'target-lost'
      setStatus(t(message), 'error')
      return false
    } catch (e) {
      if (seq !== runSeq) return false
      const msg = e?.message || String(e)
      if (isPermissionErrorMessage(msg)) {
        showPermissionHelp(msg)
        setStatus(t(msg), 'error')
      } else if (isTargetAreaErrorMessage(msg)) {
        stage = 'target-lost'
        setStatus(t(msg), 'error')
      } else {
        setStatus(t(msg), 'error')
      }
      return false
    } finally {
      if (seq === runSeq) {
        busy = false
        update()
      }
    }
  }

  async function executeForReal() {
    if (busy) return false
    if (selectedDisplayId === '') {
      setStatus(en ? 'Select a display first.' : '请先选择共享屏幕。', 'error')
      return false
    }
    const seq = ++runSeq
    busy = true
    realExecuted = false
    hidePermissionHelp()
    hideUnsupported()
    setStatus(en ? 'Checking desktop control permission and target window…' : '正在检查系统控制权限与目标窗口…')
    update()
    try {
      if (pendingTeardown) {
        await pendingTeardown
        if (seq !== runSeq) return false
      }
      const cfg = getCfg() || defaults
      if (!cfg.desktop || cfg.dryRun || cfg.guide) {
        await configureTrial(false)
      }
      if (seq !== runSeq) return false
      const nextCfg = getCfg() || defaults
      if (nextCfg.guide || nextCfg.dryRun || !nextCfg.desktop) {
        showPermissionHelp(
          en
            ? 'Desktop input control is unavailable in this session.'
            : '当前会话无法启用真实桌面输入控制。',
        )
        setStatus(
          en
            ? 'Real desktop input is unavailable; you can continue in Dry-run mode or use the practice canvas.'
            : '无法启用真实桌面输入控制，可继续使用预演模式或回到离线练习画布。',
          'error',
        )
        return false
      }
      return await runRealScroll(previewDy, seq)
    } catch (e) {
      if (seq !== runSeq) return false
      const msg = e?.message || String(e)
      if (isPermissionErrorMessage(msg)) {
        showPermissionHelp(msg)
      } else if (isTargetAreaErrorMessage(msg)) {
        stage = 'target-lost'
      }
      setStatus(t(msg), 'error')
      return false
    } finally {
      if (seq === runSeq) {
        busy = false
        update()
      }
    }
  }

  async function runCommand(raw) {
    const text = String(raw || '').trim()
    if (!text || busy) return false
    hideUnsupported()
    let planned
    try {
      planned = planLocal(text, null, { voice: false })
    } catch {
      showUnsupported(text)
      setStatus(
        en
          ? 'Unsupported offline command. Pick a supported local command below or connect a vision model.'
          : '该指令超出离线本地命令范围，请试用下方固定指令或连接视觉模型。',
        'error',
      )
      return false
    }
    if (planned.some((step) => step.name === 'locate')) {
      showUnsupported(text)
      setStatus(
        en
          ? 'Label targeting needs OCR or a vision model. Try a fixed local command below.'
          : '按控件文字定位需要 OCR 或视觉模型，请先试用下方固定本地指令。',
        'error',
      )
      return false
    }
    const seq = ++runSeq
    const cfg = getCfg() || defaults
    if (!cfg.desktop) {
      return startDryRun(text)
    }
    const dy = verticalScroll(planned)
    if (cfg.dryRun) previewDy = dy ?? DEFAULT_SCROLL
    else if (dy) return runRealScroll(dy, seq)
    realExecuted = false
    if (stage === 'real-succeeded') stage = 'real'
    busy = true
    update()
    try {
      await call('submit', text)
      if (seq !== runSeq) return false
      if (cfg.dryRun) {
        setStatus(
          en
            ? `Dry-run preview (zero OS input): ${text}`
            : `预演（零系统输入）：${text}`,
          'normal',
        )
      }
      return true
    } catch (e) {
      if (seq !== runSeq) return false
      const msg = e?.message || String(e)
      if (isTargetAreaErrorMessage(msg)) stage = 'target-lost'
      setStatus(t(msg), 'error')
      return false
    } finally {
      if (seq === runSeq) {
        busy = false
        update()
      }
    }
  }

  async function stop() {
    runSeq++
    busy = false
    realExecuted = false
    if (stage === 'real-succeeded') stage = 'real'
    try {
      await call('stop')
    } catch {}
    setStatus(en ? 'Stopped. No further actions will run.' : '已停止，无后续动作。', 'normal')
    update()
  }

  async function selectArea() {
    if (busy) return
    busy = true
    update()
    try {
      const caps = getCaps() || {}
      const label = displayName(caps.displays, selectedDisplayId)
      const selected = await call('selectRegion', {
        language: en ? 'en' : 'zh',
        displayId: selectedDisplayId,
        label,
      })
      if (selected) {
        trialRegion = selected
        selectedDisplayId = selected.displayId ?? selectedDisplayId
        if (stage === 'target-lost') stage = 'setup'
        const cfg = getCfg() || defaults
        if (cfg.desktop) {
          await configureTrial(cfg.dryRun)
        }
        setStatus(
          en
            ? `Selected area ${selected.width} × ${selected.height}.`
            : `已选择区域 ${selected.width} × ${selected.height}。`,
        )
      }
    } catch (e) {
      setStatus(t(e?.message || String(e)), 'error')
    } finally {
      busy = false
      update()
    }
  }

  async function end({ exitDesktop = true, notify = true } = {}) {
    runSeq++
    busy = false
    ending = true
    tearingDown = false
    awaitingTrialConfig = false
    pendingTeardown = null
    realExecuted = false
    previewDy = DEFAULT_SCROLL
    stage = 'setup'
    hidePermissionHelp()
    hideUnsupported()
    setStatus('')
    document.body.classList.remove('trial-floating')
    try {
      await call('stop')
      if (exitDesktop && getCfg()?.desktop) {
        await call('configure', { ...defaults })
      }
    } catch {} finally {
      ending = false
      active = false
      document.body.classList.remove('trial-floating')
    }
    if (notify) onEndTrial?.()
  }

  function enter({ forceSetup = false, waitFor = null } = {}) {
    active = true
    ending = false
    awaitingTrialConfig = false
    if (forceSetup) {
      realExecuted = false
      stage = 'setup'
      tearingDown = Boolean(waitFor)
      document.body.classList.remove('trial-floating')
      if (waitFor) {
        const current = Promise.resolve(waitFor)
          .catch(() => {})
          .finally(() => {
            if (pendingTeardown === current) {
              pendingTeardown = null
              tearingDown = false
              if (active) update()
            }
          })
        pendingTeardown = current
      } else {
        pendingTeardown = null
      }
    } else {
      const cfg = getCfg() || defaults
      stage = cfg.desktop ? (cfg.dryRun ? 'dry-run' : realExecuted ? 'real-succeeded' : 'real') : 'setup'
    }
    hidePermissionHelp()
    hideUnsupported()
    if (!statusText) setStatus('')
    update()
  }

  function leaveView() {
    runSeq++
    busy = false
    active = false
    ending = false
    tearingDown = false
    awaitingTrialConfig = false
    pendingTeardown = null
    document.body.classList.remove('trial-floating')
  }

  function onState(state) {
    if (!active || ending || tearingDown || !state) return
    const cfg = getCfg() || defaults
    if (!cfg.desktop) return
    if (state.phase === 'review') {
      setStatus('')
    } else if (state.phase === 'error' && state.text) {
      if (isTargetAreaErrorMessage(state.text)) stage = 'target-lost'
      else if (isPermissionErrorMessage(state.text)) showPermissionHelp(state.text)
      setStatus(t(state.text), 'error')
      update()
    } else if ((!busy || state.dryRun) && (state.phase === 'done' || state.phase === 'idle') && state.text) {
      setStatus(t(state.text), 'normal')
    }
  }

  function onConfigured(nextCfg) {
    if (!active || ending) {
      awaitingTrialConfig = false
      document.body.classList.remove('trial-floating')
      return
    }
    if (tearingDown) {
      if (nextCfg?.desktop) return
      tearingDown = false
      stage = 'setup'
      realExecuted = false
      update()
      return
    }
    const fromTrial = awaitingTrialConfig
    awaitingTrialConfig = false
    if (nextCfg?.desktop && !fromTrial) {
      leaveView()
      return
    }
    if (nextCfg?.desktop) {
      realExecuted = false
      stage = nextCfg.dryRun ? 'dry-run' : 'real'
    } else if (stage !== 'permission-denied' && stage !== 'target-lost') {
      stage = 'setup'
      realExecuted = false
    }
    update()
  }

  // Bind DOM listeners once.
  $('trialDisplay').onchange = async () => {
    selectedDisplayId = $('trialDisplay').value
    trialRegion = null
    if (stage === 'target-lost') stage = 'setup'
    const cfg = getCfg() || defaults
    if (cfg.desktop) {
      try {
        await configureTrial(cfg.dryRun)
      } catch (e) {
        setStatus(t(e?.message || String(e)), 'error')
      }
    }
    update()
  }
  $('trialCrop').onclick = () => selectArea()
  $('trialReselect').onclick = () => selectArea()
  $('trialFullScreen').onclick = async () => {
    trialRegion = null
    const cfg = getCfg() || defaults
    if (cfg.desktop) {
      try {
        await configureTrial(cfg.dryRun)
      } catch (e) {
        setStatus(t(e?.message || String(e)), 'error')
      }
    }
    update()
  }
  $('trialStartPreview').onclick = () => startDryRun()
  $('trialExecute').onclick = () => executeForReal()
  $('trialUndoScroll').onclick = () => runRealScroll(null)
  $('trialStop').onclick = () => stop()
  $('trialCommandForm').onsubmit = (e) => {
    e.preventDefault()
    const input = $('trialCommand')
    const val = input.value.trim()
    if (!val) return
    input.value = ''
    runCommand(val)
  }
  for (const btn of $('trialExamples').querySelectorAll('[data-trial-cmd]')) {
    btn.onclick = () => runCommand(trialExampleCommand(btn.dataset.trialCmd))
  }
  $('trialOpenAccessibility').onclick = () => call('openSettings', 'accessibility').catch(() => {})
  $('trialOpenScreen').onclick = () => call('openSettings', 'screen').catch(() => {})
  $('trialRecheckPerm').onclick = async () => {
    try {
      await call('permissions')
    } catch {}
    executeForReal()
  }
  $('trialContinueDryRun').onclick = () => startDryRun()
  $('trialToPractice').onclick = async () => {
    await end({ exitDesktop: true, notify: false })
    onOpenPractice?.()
  }
  $('trialConnectModel').onclick = async () => {
    await end({ exitDesktop: true, notify: false })
    onConnectModel?.()
  }
  $('trialEnd').onclick = () => end({ exitDesktop: true, notify: true })

  return {
    enter,
    leaveView,
    end,
    update,
    isActive,
    isFloating,
    onState,
    onConfigured,
    startDryRun,
    executeForReal,
    stop,
  }
}
