/**
 * [INPUT]: 使用模拟 Win32 API 和 Windows 驱动。
 * [OUTPUT]: 验证原生焦点、窗口归属和输入事件。
 * [POS]: 区分空前台与无法确认归属的窗口。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
// All event delivery is captured by this fake user32 implementation, including
// on Windows. No test reads the real keyboard, moves a cursor or opens a window.
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  SM_CXVIRTUALSCREEN,
  SM_CYVIRTUALSCREEN,
  SM_XVIRTUALSCREEN,
  SM_YVIRTUALSCREEN,
  openWindows,
  raiseWindowsPanel,
  readGuiFocus,
  readVirtualScreen,
  virtualMousePoint,
} from '../desktop/windows.mjs'
import { keys } from '../src/actions.mjs'

const MOVE_VIRTUAL = 0x0001 | 0x4000 | 0x8000

test('Windows reports whole Unicode code-point batches and an uncertain short write', async () => {
  const { driver, env } = fixture()
  const reports = []
  const value = '中😀' + 'x'.repeat(23)
  await driver.type(value, new AbortController().signal, undefined, (progress) => reports.push(progress))
  assert.deepEqual(reports, [
    { dispatched: 12, complete: false },
    { dispatched: 24, complete: false },
    { dispatched: 25, complete: true },
  ])
  const interruption = new AbortController()
  reports.length = 0
  await assert.rejects(driver.type(value, interruption.signal, undefined, (progress) => {
    reports.push(progress)
    interruption.abort()
  }))
  assert.deepEqual(reports, [{ dispatched: 12, complete: false }])
  env.accepts.push(1)
  reports.length = 0
  await assert.rejects(driver.type(value, new AbortController().signal, undefined, (progress) => reports.push(progress)))
  assert.deepEqual(reports, [{ dispatched: 0, uncertain: true }])
  driver.close()
})

test('Windows keeps a completed batch when input-state synchronization fails afterward', async () => {
  const { driver, api } = fixture()
  const reports = []
  const lastInput = api.lastInput
  let reads = 0
  api.lastInput = () => {
    if (++reads === 2) throw Error('input-state failure')
    return lastInput()
  }
  await assert.rejects(
    driver.type('hello', new AbortController().signal, undefined, (progress) => reports.push(progress)),
    /input-state failure/,
  )
  assert.deepEqual(reports, [
    { dispatched: 5, complete: true },
    { dispatched: 5, uncertain: true },
  ])
  driver.close()
})

test('panel refresh never activates, moves, resizes or unhides a window', () => {
  const calls = []
  const position = (...args) => calls.push(args)
  const handle = Buffer.alloc(8)
  handle.writeBigUInt64LE(0x123456789n)
  const panel = {
    getNativeWindowHandle: () => handle,
    isVisible: () => true,
    isMinimized: () => false,
    isDestroyed: () => false,
  }
  assert.equal(raiseWindowsPanel(panel, position), true)
  assert.equal(raiseWindowsPanel(panel, position, () => true), true)
  assert.equal(calls.length, 1)
  assert.equal(raiseWindowsPanel(panel, position, () => false), true)
  assert.deepEqual(calls.pop(), [0x123456789n, -1, 0, 0, 0, 0, 0x213])
  for (const flags of [{ isVisible: () => false }, { isMinimized: () => true }, { isDestroyed: () => true }]) {
    assert.equal(raiseWindowsPanel({ ...panel, ...flags }, position), false)
  }
  assert.deepEqual(calls, [[0x123456789n, -1, 0, 0, 0, 0, 0x213]])
})

test('sub-DIP movement is not typing, but the next stationary input is detected', () => {
  const { api, env, driver } = fixture()
  let x = 40
  api.physicalPosition = () => ({ x, y: 84 })
  driver.sample()
  x++
  env.tick++
  assert.equal(driver.sample().typing, false)
  env.tick++
  assert.equal(driver.sample().typing, true)
  api.physicalPosition = () => null
  env.tick++
  assert.equal(driver.sample().typing, true)
})

function fixture({
  asyncTick = false,
  virtualScreen = { left: 0, top: 0, width: 1920, height: 1080 },
  withMetric = true,
  dipToScreenPoint,
  screenToDipPoint,
  display = null,
} = {}) {
  const monitor = {
    point: { x: 20, y: 42 },
    getCursorScreenPoint() {
      return { ...this.point }
    },
    dipToScreenPoint:
      dipToScreenPoint ??
      (({ x, y }) => ({
        x: Math.round(x * 1.5),
        y: Math.round(y * 1.5),
      })),
    ...(screenToDipPoint ? { screenToDipPoint } : {}),
  }
  const env = {
    batches: [],
    moves: [],
    virtualScreen,
    focused: 101n,
    active: 5n,
    pid: process.pid + 1,
    held: new Set(),
    tick: 7,
    clock: 1000,
    accepts: [],
  }
  const api = {
    current: () => env.active,
    focus: () => env.focused,
    owner: () => env.pid,
    activate(hwnd) {
      env.active = hwnd
      return true
    },
    cursor(x, y) {
      env.moves.push([x, y])
      if (!asyncTick) env.tick++
      return true
    },
    ...(withMetric
      ? {
          metric(index) {
            if (index === SM_XVIRTUALSCREEN) return env.virtualScreen.left
            if (index === SM_YVIRTUALSCREEN) return env.virtualScreen.top
            if (index === SM_CXVIRTUALSCREEN) return env.virtualScreen.width
            if (index === SM_CYVIRTUALSCREEN) return env.virtualScreen.height
            return 0
          },
        }
      : {}),
    lastInput: () => env.tick,
    state: (key) => (env.held.has(key) ? -32768 : 0),
    send(n, data, size) {
      assert.equal(size, 40)
      assert.equal(data.length, 40 * n)
      env.batches.push(
        Array.from({ length: n }, (_, i) => {
          const packet = data.subarray(40 * i, 40 * (i + 1))
          if (packet.readUInt32LE() === 1)
            return [packet.readUInt16LE(8), packet.readUInt16LE(10), packet.readUInt32LE(12)]
          assert.equal(packet.readUInt32LE(), 0)
          const flags = packet.readUInt32LE(20)
          if (flags & 1) {
            assert.equal(packet.readInt32LE(16), 0)
            return [flags, packet.readInt32LE(8), packet.readInt32LE(12)]
          }
          assert.equal(packet.readInt32LE(8), 0)
          assert.equal(packet.readInt32LE(12), 0)
          return [flags, packet.readInt32LE(16)]
        }),
      )
      if (!asyncTick) env.tick++
      return env.accepts.shift() ?? n
    },
  }
  const driver = openWindows({ screen: monitor }, display, api, () => env.clock)
  return { env, monitor, driver, api }
}

test('Windows identifies only desktop icon lists owned by the shell at the physical point', () => {
  const { driver, api, env } = fixture()
  const pos = { x: 20, y: 42 }
  const classes = new Map([[5, 'WorkerW'], [6, 'SHELLDLL_DefView'], [7, 'SysListView32']])
  api.shell = () => 4
  api.windowAt = (pt) => {
    assert.deepEqual(pt, { x: 30, y: 63 })
    return 7
  }
  api.ancestor = (id, kind) => kind === 2 ? 5 : id - 1
  api.className = (id) => classes.get(id)
  env.focused = 7n
  const hit = { id: '5:' + env.pid, list: '7:' + env.pid, x: 30, y: 63, focused: true }
  assert.deepEqual(driver.desktopTargetAt(pos), hit)
  classes.set(5, 'Progman')
  api.physicalPosition = () => ({ x: 30, y: 63 })
  assert.deepEqual(driver.desktopTargetAt(), hit)
  api.physicalPosition = () => null
  assert.equal(driver.desktopTargetAt(), null)
  env.focused = 8n
  assert.equal(driver.desktopTargetAt(pos).focused, false)
  for (const id of [5, 6, 7]) {
    const original = classes.get(id)
    classes.set(id, 'CabinetWClass')
    assert.equal(driver.desktopTargetAt(pos), null)
    classes.set(id, original)
    api.owner = (hwnd) => hwnd === id ? env.pid + 1 : env.pid
    assert.equal(driver.desktopTargetAt(pos), null)
    api.owner = () => env.pid
  }
  api.shell = () => 0
  assert.equal(driver.desktopTargetAt(pos), null)
  driver.close()
  assert.equal(driver.desktopTargetAt(pos), null)
})

test('Win64 mouse coordinates use SendInput virtual-desktop normalization, including during drags', () => {
  const { env, driver } = fixture()
  driver.button('left', true)
  driver.move({ x: 50, y: 120 }, true)
  driver.button('left', false)
  driver.button('right', true)
  driver.button('right', false)
  driver.wheel(180)
  driver.wheel(-1)
  driver.wheel(0, 180)
  driver.wheel(0, -90)
  assert.deepEqual(env.moves, [])
  assert.deepEqual(env.batches.flat(), [
    [2, 0],
    [MOVE_VIRTUAL, Math.round((75 * 65535) / 1919), Math.round((180 * 65535) / 1079)],
    [4, 0],
    [8, 0],
    [16, 0],
    [2048, -240],
    [2048, 120],
    [4096, 240],
    [4096, -120],
  ])
  driver.button('left', true)
  driver.close()
  assert.deepEqual(env.batches.at(-1), [[4, 0]])
  assert.throws(() => driver.sample(), /Windows/)
  assert.throws(() => driver.move({ x: 5, y: 5 }))
})

test('one native sample distinguishes the panel, an unknown window, and the external target', () => {
  const { env, driver, api } = fixture()
  const panel = Buffer.alloc(8)
  panel.writeBigUInt64LE(20n)
  const target = driver.foreground()
  let reads = 0
  api.current = () => {
    reads++
    return env.active
  }
  assert.deepEqual(driver.focusState(panel), { panel: false, external: target })
  env.active = 20n
  assert.deepEqual(driver.focusState(panel), { panel: true, external: null })
  env.active = 0n
  assert.deepEqual(driver.focusState(panel), { panel: false, external: null, noForeground: true })
  env.active = 5n
  env.pid = 0
  assert.deepEqual(driver.focusState(panel), { panel: false, external: null })
  env.pid = process.pid
  assert.deepEqual(driver.focusState(panel), { panel: false, external: null })
  assert.equal(reads, 5)
})

test('Windows ignores minimized bounds and restores only the reviewed window before activation', () => {
  const { env, driver, api } = fixture()
  const target = driver.foreground()
  env.active = 2n
  let minimized = true
  const calls = []
  api.isIconic = () => minimized
  api.windowRect = () => calls.push('bounds')
  api.showWindow = (hwnd, mode) => {
    calls.push(['restore', hwnd, mode])
    minimized = false
  }
  api.activate = hwnd => {
    calls.push(['activate', hwnd])
    return true
  }
  assert.equal(driver.windowBounds(target), null)
  driver.activate(target)
  assert.deepEqual(calls, [['restore', 5n, 9], ['activate', 5n]])

  minimized = true
  api.showWindow = () => {}
  assert.throws(() => driver.activate(target), /取消输入/)
  api.showWindow = () => {
    minimized = false
    env.pid++
  }
  assert.throws(() => driver.activate(target), /取消输入/)
  api.showWindow = () => calls.push('stale restore')
  minimized = true
  assert.throws(() => driver.activate(target), /取消输入/)
  assert.equal(calls.length, 2)
})

test('Windows checks ownership before restoring focus and rejects its own windows', async () => {
  const { env, driver, api } = fixture()
  const target = driver.foreground()
  api.processName = (pid) => pid === env.pid ? 'notepad' : null
  assert.equal(driver.focusName(target), 'notepad')
  env.active = 2n
  driver.activate(target)
  assert.equal(driver.foreground(), target)
  env.active = 1n
  api.activate = () => false
  assert.throws(() => driver.activate(target), /取消输入/)
  env.pid++
  assert.equal(driver.focusName(target), undefined)
  assert.throws(() => driver.activate(target), /取消输入/)
  env.pid = process.pid
  assert.equal(driver.foreground(), null)
  assert.throws(() => driver.key('primary+a'), /取消输入/)
  await assert.rejects(driver.type('sample', new AbortController().signal), /取消输入/)
  assert.deepEqual(env.batches, [])
})

test('Windows shortcuts send one approved chord and release keys in reverse order', () => {
  const { env, driver } = fixture()
  driver.key('primary+shift+z')
  assert.deepEqual(env.batches[0], [
    [17, 0, 0],
    [16, 0, 0],
    [90, 0, 0],
    [90, 0, 2],
    [16, 0, 2],
    [17, 0, 2],
  ])
  driver.key('left')
  assert.deepEqual(env.batches[1], [
    [37, 0, 1],
    [37, 0, 3],
  ])
  assert.throws(() => driver.key('primary+v'))
  assert.throws(() => driver.key('alt+tab'))
  env.held.add(0x11)
  assert.throws(() => driver.key('enter'))
  assert.equal(env.batches.length, 2)
  env.held.clear()
  for (const key of keys) driver.key(key)
})

test('Windows encodes UTF-16 without splitting a surrogate pair across batches', async () => {
  const { env, driver } = fixture()
  await driver.type('12345678901🌊中', new AbortController().signal)
  assert.equal(env.batches.length, 2)
  assert.deepEqual(env.batches[0].slice(-4), [
    [0, 0xd83c, 4],
    [0, 0xd83c, 6],
    [0, 0xdf0a, 4],
    [0, 0xdf0a, 6],
  ])
  assert.deepEqual(env.batches[1], [
    [0, 0x4e2d, 4],
    [0, 0x4e2d, 6],
  ])
})

test('Windows interrupts pending text on abort, foreground change or lost child focus', async () => {
  for (const change of ['active', 'focused', 'abort']) {
    const { env, driver } = fixture()
    const controller = new AbortController()
    const pending = driver.type('x'.repeat(40), controller.signal)
    if (change === 'abort') controller.abort()
    else env[change]++
    await assert.rejects(pending)
    assert.equal(env.batches.length, 1)
  }
})

test('Windows refuses partial delivery without retrying the action or leaving a modifier held', async () => {
  const { env, driver } = fixture()
  env.accepts.push(2)
  assert.throws(() => driver.key('primary+shift+z'))
  assert.deepEqual(env.batches[1], [
    [16, 0, 2],
    [17, 0, 2],
  ])
  env.accepts.push(1)
  await assert.rejects(driver.type('abc', new AbortController().signal))
  assert.deepEqual(env.batches[3], [[0, 97, 6]])
  env.accepts.push(0)
  assert.throws(() => driver.button('left', true))
  driver.close()
  assert.equal(env.batches.length, 5)
})

test('Windows reports Esc, buttons and activity without retaining typed keys', () => {
  const { driver, env, monitor } = fixture()
  assert.deepEqual(driver.sample(), { x: 20, y: 42, esc: false, buttons: 0, typing: false })
  env.tick++
  assert.equal(driver.sample().typing, true)
  assert.equal(driver.sample().typing, false)
  env.held.add(0x1b)
  assert.equal(driver.sample().esc, true)
  env.held.clear()
  env.held.add(1)
  env.tick++
  assert.deepEqual(driver.sample(), { x: 20, y: 42, esc: false, buttons: 1, typing: false })
  env.held.clear()
  monitor.point.x++
  env.tick++
  assert.equal(driver.sample().typing, false)
  driver.key('enter')
  assert.equal(driver.sample().typing, false)
})

test('Windows checks external approval callback before each text batch even when focus stays unchanged', async () => {
  const { driver, env } = fixture()
  let revoked = false
  let checks = 0
  const assertFocus = () => {
    checks++
    if (revoked) throw Error('voice takeover')
  }
  const pending = driver.type('123456789012rest', new AbortController().signal, assertFocus)
  revoked = true
  await assert.rejects(pending, /voice takeover/)
  assert.equal(checks, 2)
  assert.equal(env.batches.length, 1)
  assert.equal(env.batches[0].length, 24)
})

test('Windows allows zero hwndFocus for key and type while still aborting focus changes', async () => {
  const { env, driver } = fixture()
  env.focused = 0n
  let checks = 0
  driver.key('enter')
  assert.deepEqual(env.batches[0], [
    [13, 0, 0],
    [13, 0, 2],
  ])
  await driver.type('123456789012ok', new AbortController().signal, () => {
    checks++
  })
  assert.equal(checks, 2)
  assert.equal(env.batches.length, 3)

  for (const next of [101n, null]) {
    const { env: e, driver: d } = fixture()
    e.focused = 0n
    const pending = d.type('x'.repeat(40), new AbortController().signal)
    e.focused = next
    await assert.rejects(pending, /无法确认目标窗口，已取消输入/)
    assert.equal(e.batches.length, 1)
  }

  const { env: e2, driver: d2 } = fixture()
  e2.focused = 0n
  const pendingFg = d2.type('x'.repeat(40), new AbortController().signal)
  e2.active++
  await assert.rejects(pendingFg, /无法确认目标窗口，已取消输入/)
  assert.equal(e2.batches.length, 1)

  const { env: e3, driver: d3 } = fixture()
  const pendingLost = d3.type('x'.repeat(40), new AbortController().signal)
  e3.focused = 0n
  await assert.rejects(pendingLost, /无法确认目标窗口，已取消输入/)
  assert.equal(e3.batches.length, 1)
})

for (const [change, expected] of [
  ['voice takeover', /voice takeover/],
  ['owner PID change', /无法确认目标窗口，已取消输入/],
  ['abort', { name: 'AbortError' }],
]) {
  test(`Windows stops after the first batch on ${change} with zero hwndFocus`, async () => {
    const { driver, env } = fixture()
    env.focused = 0n
    const controller = new AbortController()
    let revoked = false
    const pending = driver.type('123456789012' + 'x'.repeat(40), controller.signal, () => {
      if (revoked) throw Error('voice takeover')
    })
    assert.equal(env.batches.length, 1)
    assert.equal(env.batches[0].length, 24)
    if (change === 'voice takeover') revoked = true
    else if (change === 'owner PID change') env.pid++
    else controller.abort()
    await assert.rejects(pending, expected)
    assert.equal(env.batches.length, 1)
  })
}

test('Windows still rejects key and type when GetGUIThreadInfo fails (focus === null)', async () => {
  const { env, driver } = fixture()
  env.focused = null
  assert.throws(() => driver.key('enter'), /无法确认目标窗口，已取消输入/)
  await assert.rejects(driver.type('sample', new AbortController().signal), /无法确认目标窗口，已取消输入/)
  assert.deepEqual(env.batches, [])
})

test('readGuiFocus resets the reused GUITHREADINFO buffer and cbSize before each call', () => {
  const gui = Buffer.alloc(72, 0xff)
  const seen = []
  const first = readGuiFocus((threadId, buf) => {
    seen.push({ threadId, cbSize: buf.readUInt32LE(0), zeroed: buf.subarray(4).every((b) => b === 0) })
    buf.writeBigUInt64LE(42n, 8)
    buf.writeBigUInt64LE(101n, 16)
    buf[71] = 0xab
    return 1
  }, gui)
  assert.equal(first, 101n)

  const second = readGuiFocus((threadId, buf) => {
    seen.push({ threadId, cbSize: buf.readUInt32LE(0), zeroed: buf.subarray(4).every((b) => b === 0) })
    return 1
  }, gui)
  assert.equal(second, 0n)

  gui.writeBigUInt64LE(999n, 16)
  const failed = readGuiFocus((threadId, buf) => {
    seen.push({ threadId, cbSize: buf.readUInt32LE(0), zeroed: buf.subarray(4).every((b) => b === 0) })
    return 0
  }, gui)
  assert.equal(failed, null)
  assert.deepEqual(seen, [
    { threadId: 0, cbSize: 72, zeroed: true },
    { threadId: 0, cbSize: 72, zeroed: true },
    { threadId: 0, cbSize: 72, zeroed: true },
  ])
})

test('Windows does not consume unobserved hardware input when sending a shortcut', () => {
  const { driver, env } = fixture()
  driver.sample()
  env.tick++
  assert.throws(() => driver.key('enter'), /检测到手动按键/)
  assert.equal(env.batches.length, 0)
  assert.equal(driver.sample().typing, true)
  assert.equal(driver.sample().typing, false)
})

test('Windows cancels text if manual input arrives during the final focus check', async () => {
  const { driver, env } = fixture()
  driver.sample()
  await assert.rejects(driver.type('draft', new AbortController().signal, () => env.tick++), /检测到手动按键/)
  assert.equal(env.batches.length, 0)
  assert.equal(driver.sample().typing, true)
})

test('Windows stops before the next text batch on hardware input between samples', async () => {
  const { driver, env } = fixture()
  driver.sample()
  const typing = driver.type('123456789012second', new AbortController().signal)
  env.tick++
  await assert.rejects(typing, /检测到手动按键/)
  assert.equal(env.batches.length, 1)
  assert.equal(driver.sample().typing, true)
})

test('Windows preserves unobserved user input across move and wheel', () => {
  const { driver, env } = fixture()
  driver.sample()
  env.tick++
  driver.move({ x: 30, y: 40 })
  assert.equal(driver.sample().typing, true)
  assert.equal(driver.sample().typing, false)

  env.tick++
  driver.wheel(180)
  assert.equal(driver.sample().typing, true)
  assert.equal(driver.sample().typing, false)
})

test('Windows absorbs a delayed SendInput tick without masking later user input', async () => {
  const { driver, env } = fixture({ asyncTick: true })
  driver.sample()

  // wheel() returns before the kernel RIT updates GetLastInputInfo.
  driver.wheel(180)
  env.clock += 4
  assert.equal(driver.sample().typing, false)
  env.clock += 12
  env.tick++
  assert.equal(driver.sample().typing, false)

  // A subsequent real keystroke is still reported immediately.
  env.clock += 8
  env.tick++
  assert.equal(driver.sample().typing, true)
  assert.equal(driver.sample().typing, false)

  // If the grace window expires without a delayed tick, later user input is reported.
  driver.wheel(-180)
  env.clock += 80
  env.tick++
  assert.equal(driver.sample().typing, true)

  // Multi-batch typing tolerates a delayed RIT tick between chunks.
  const pending = driver.type('123456789012ok', new AbortController().signal)
  env.clock += 10
  env.tick++
  await pending
  assert.equal(env.batches.length, 4)
})

test('Windows close is idempotent and suppresses release failures under UIPI', () => {
  const { driver, env } = fixture()
  driver.button('left', true)
  env.accepts.push(0)
  assert.doesNotThrow(() => driver.close())
  assert.equal(env.batches.length, 2)
  assert.deepEqual(env.batches[1], [[4, 0]])
  assert.doesNotThrow(() => driver.close())
  assert.equal(env.batches.length, 2)
})

test('virtualMousePoint normalizes primary, negative-origin, mixed-DPI, clamped and degenerate bounds', () => {
  const primary = { left: 0, top: 0, width: 1920, height: 1080 }
  assert.deepEqual(virtualMousePoint(0, 0, primary), { dx: 0, dy: 0 })
  assert.deepEqual(virtualMousePoint(1919, 1079, primary), { dx: 65535, dy: 65535 })
  assert.deepEqual(virtualMousePoint(75, 180, primary), {
    dx: Math.round((75 * 65535) / 1919),
    dy: Math.round((180 * 65535) / 1079),
  })

  // Secondary monitor positioned to the left and above primary (negative virtual origin).
  const negativeOrigin = { left: -1920, top: -1080, width: 3840, height: 2160 }
  assert.deepEqual(virtualMousePoint(-1920, -1080, negativeOrigin), { dx: 0, dy: 0 })
  assert.deepEqual(virtualMousePoint(0, 0, negativeOrigin), {
    dx: Math.round((1920 * 65535) / 3839),
    dy: Math.round((1080 * 65535) / 2159),
  })
  assert.deepEqual(virtualMousePoint(1919, 1079, negativeOrigin), { dx: 65535, dy: 65535 })

  // Mixed-DPI layout: 2560x1440@100% to the left and slightly above 1920x1080@150%.
  const mixedDpi = { left: -2560, top: -360, width: 4480, height: 1440 }
  assert.deepEqual(virtualMousePoint(-1280, -180, mixedDpi), {
    dx: Math.round((1280 * 65535) / 4479),
    dy: Math.round((180 * 65535) / 1439),
  })
  assert.deepEqual(virtualMousePoint(960, 540, mixedDpi), {
    dx: Math.round((3520 * 65535) / 4479),
    dy: Math.round((900 * 65535) / 1439),
  })

  // Electron-style { x, y, width, height } rect bounds also work.
  assert.deepEqual(virtualMousePoint(-1920, -1080, { x: -1920, y: -1080, width: 3840, height: 2160 }), {
    dx: 0,
    dy: 0,
  })

  // Out-of-bounds coordinates clamp cleanly to [0, 65535].
  assert.deepEqual(virtualMousePoint(-5000, -5000, negativeOrigin), { dx: 0, dy: 0 })
  assert.deepEqual(virtualMousePoint(9999, 9999, negativeOrigin), { dx: 65535, dy: 65535 })

  // Degenerate 1px dimensions avoid division by zero and map safely to 0.
  assert.deepEqual(virtualMousePoint(10, 50, { left: 10, top: 0, width: 1, height: 101 }), { dx: 0, dy: 32768 })
  assert.deepEqual(virtualMousePoint(50, 20, { left: 0, top: 20, width: 101, height: 1 }), { dx: 32768, dy: 0 })
  assert.deepEqual(virtualMousePoint(0, 0, { left: 0, top: 0, width: 1, height: 1 }), { dx: 0, dy: 0 })

  // Invalid dimensions or non-finite inputs return null.
  assert.equal(virtualMousePoint(10, 10, null), null)
  assert.equal(virtualMousePoint(10, 10, { left: 0, top: 0, width: 0, height: 1080 }), null)
  assert.equal(virtualMousePoint(10, 10, { left: 0, top: 0, width: 1920, height: -1 }), null)
  assert.equal(virtualMousePoint(NaN, 10, primary), null)
  assert.equal(virtualMousePoint(10, Infinity, primary), null)
})

test('readVirtualScreen queries GetSystemMetrics virtual desktop indices and rejects invalid bounds', () => {
  const seen = []
  const bounds = readVirtualScreen((index) => {
    seen.push(index)
    return {
      [SM_XVIRTUALSCREEN]: -1920,
      [SM_YVIRTUALSCREEN]: -360,
      [SM_CXVIRTUALSCREEN]: 3840,
      [SM_CYVIRTUALSCREEN]: 1440,
    }[index]
  })
  assert.deepEqual(seen, [SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN])
  assert.deepEqual(bounds, { left: -1920, top: -360, width: 3840, height: 1440 })
  assert.equal(readVirtualScreen(null), null)
  assert.equal(readVirtualScreen(() => 0), null)
  assert.equal(readVirtualScreen(() => NaN), null)
})

test('Windows move and drag handle mixed-DPI monitors with negative virtual screen offsets via SendInput', () => {
  // Left monitor: 2560x1440@100% at (-2560, -360). Primary monitor: 1920x1080@150% at (0, 0).
  const virtualScreen = { left: -2560, top: -360, width: 4480, height: 1440 }
  const { driver, env } = fixture({
    virtualScreen,
    dipToScreenPoint: ({ x, y }) =>
      x < 0 ? { x: Math.round(x), y: Math.round(y) } : { x: Math.round(x * 1.5), y: Math.round(y * 1.5) },
  })

  driver.move({ x: -1280, y: -180 }, false)
  driver.button('left', true)
  driver.move({ x: -100, y: 0 }, true)
  driver.move({ x: 640, y: 360 }, true)
  driver.button('left', false)

  assert.deepEqual(env.moves, [])
  assert.deepEqual(env.batches.flat(), [
    [MOVE_VIRTUAL, Math.round((1280 * 65535) / 4479), Math.round((180 * 65535) / 1439)],
    [2, 0],
    [MOVE_VIRTUAL, Math.round((2460 * 65535) / 4479), Math.round((360 * 65535) / 1439)],
    [MOVE_VIRTUAL, Math.round((3520 * 65535) / 4479), Math.round((900 * 65535) / 1439)],
    [4, 0],
  ])

  // SendInput rejection during drag throws without clearing the held button state.
  driver.button('left', true)
  env.accepts.push(0)
  assert.throws(() => driver.move({ x: 200, y: 200 }, true), /Windows/)
  driver.button('left', false)
  assert.deepEqual(env.batches.at(-1), [[4, 0]])
})

test('Windows absorbs delayed SendInput ticks from move and drag without false user takeover', () => {
  const { driver, env } = fixture({ asyncTick: true })
  driver.sample()

  // Move returns before the kernel RIT updates GetLastInputInfo, even when DIP position stays unchanged.
  driver.move({ x: 20, y: 42 }, false)
  env.clock += 5
  assert.equal(driver.sample().typing, false)
  env.clock += 10
  env.tick++
  assert.equal(driver.sample().typing, false)

  // Dragging sends SendInput moves whose delayed RIT ticks are also absorbed.
  driver.button('left', true)
  driver.move({ x: 50, y: 80 }, true)
  env.clock += 12
  env.tick++
  assert.equal(driver.sample().typing, false)
  driver.button('left', false)
  env.clock += 10
  env.tick++
  assert.equal(driver.sample().typing, false)

  // A subsequent real keystroke is still reported immediately.
  env.clock += 8
  env.tick++
  assert.equal(driver.sample().typing, true)
  assert.equal(driver.sample().typing, false)
})

test('Windows move falls back to SetCursorPos when virtual screen metrics are unavailable or invalid', () => {
  const missingMetric = fixture({ withMetric: false })
  missingMetric.driver.move({ x: 50, y: 120 }, true)
  assert.deepEqual(missingMetric.env.moves, [[75, 180]])
  assert.deepEqual(missingMetric.env.batches, [])

  const invalidBounds = fixture({ virtualScreen: { left: 0, top: 0, width: 0, height: 0 } })
  invalidBounds.driver.move({ x: 40, y: 60 }, false)
  assert.deepEqual(invalidBounds.env.moves, [[60, 90]])
  assert.deepEqual(invalidBounds.env.batches, [])

  // Non-finite converted coordinates fail closed without falling back to SetCursorPos.
  const badPoint = fixture({ dipToScreenPoint: () => ({ x: NaN, y: 10 }) })
  assert.throws(() => badPoint.driver.move({ x: 10, y: 10 }), /Windows/)
  assert.deepEqual(badPoint.env.moves, [])
  assert.deepEqual(badPoint.env.batches, [])
})

test('Windows cross-display borrow/click/return across mixed-DPI primary (2x) and negative-origin left secondary (1.25x)', () => {
  // Left monitor: DIP [-1536..0) @ 1.25x -> phys [-1920..0), Primary: DIP [0..1440) @ 2x -> phys [0..2880)
  const virtualScreen = { left: -1920, top: 0, width: 4800, height: 1800 }
  const { driver, env, monitor } = fixture({
    virtualScreen,
    dipToScreenPoint: ({ x, y }) =>
      x < 0 ? { x: Math.round(x * 1.25), y: Math.round(y * 1.25) } : { x: Math.round(x * 2), y: Math.round(y * 2) },
  })
  monitor.point = { x: 400, y: 300 }
  assert.equal(driver.sample().typing, false)
  // Borrow to left negative-origin secondary monitor (-800, 400) -> phys (-1000, 500), click, return to (400, 300) -> phys (800, 600)
  driver.move({ x: -800, y: 400 }, false)
  monitor.point = { x: -800, y: 400 }
  driver.button('left', true)
  driver.button('left', false)
  driver.move({ x: 400, y: 300 }, false)
  monitor.point = { x: 400, y: 300 }
  assert.equal(driver.sample().typing, false)
  assert.deepEqual(env.batches.flat(), [
    [MOVE_VIRTUAL, Math.round(((-1000 - -1920) * 65535) / 4799), Math.round((500 * 65535) / 1799)],
    [2, 0],
    [4, 0],
    [MOVE_VIRTUAL, Math.round(((800 - -1920) * 65535) / 4799), Math.round((600 * 65535) / 1799)],
  ])
})

test('Windows uses the selected monitor scale for a window spanning two monitors', () => {
  const { driver, api } = fixture({
    display: { bounds: { x: 0, y: 0, width: 1440, height: 900 }, scaleFactor: 2 },
    dipToScreenPoint: ({ x, y }) => ({ x: 1920 + x * 2, y: y * 2 }),
  })
  api.windowRect = () => ({ left: 1800, top: 500, right: 2200, bottom: 900 })
  assert.deepEqual(driver.windowBounds(driver.foreground()), { x: -60, y: 250, width: 200, height: 200 })
  driver.close()
})

test('Windows converts a whole window rectangle without mapping its exclusive edge to the next display', () => {
  const { driver, api, monitor } = fixture()
  api.windowRect = () => ({ left: -500, top: 500, right: 0, bottom: 900 })
  monitor.screenToDipPoint = ({ x, y }) => x < 0 ? { x, y } : { x: x / 2, y: y / 2 }
  monitor.screenToDipRect = function (window, rect) {
    assert.equal(this, monitor)
    assert.equal(window, null)
    return rect
  }
  assert.deepEqual(driver.windowBounds(driver.foreground()), { x: -500, y: 500, width: 500, height: 400 })
  driver.close()
})

test('Windows windowBounds converts physical GetWindowRect bounds to DIPs for the active target', () => {
  const { driver, env, api } = fixture({
    screenToDipPoint({ x, y }) {
      return this.dipToScreenPoint && { x: Math.round(x / 1.5), y: Math.round(y / 1.5) }
    },
  })
  api.windowRect = () => ({ left: 150, top: 90, right: 450, bottom: 390 })
  const target = driver.foreground()
  api.rootAt = ({ x, y }) => x === 150 && y === 90 ? env.active : 7n
  assert.equal(driver.trialWindowAt({ x: 100, y: 60 }, target), target)
  assert.equal(driver.trialWindowAt({ x: 101, y: 60 }, target), null)
  assert.deepEqual(driver.windowBounds(target), { x: 100, y: 60, width: 200, height: 200 })
  env.pid++
  assert.equal(driver.windowBounds(target), null)
  env.pid--
  api.windowRect = () => null
  assert.equal(driver.windowBounds(target), null)
  driver.close()
  assert.equal(driver.windowBounds(target), null)
})

test('Windows diagonal wheel partial SendInput failure never replays HWHEEL', () => {
  const { driver, env } = fixture()
  env.accepts.push(1)
  assert.throws(() => driver.wheel(180, 90), /Windows/)
  assert.equal(env.batches.length, 1)
  assert.deepEqual(env.batches[0], [
    [2048, -240],
    [4096, 120],
  ])
  driver.close()
})

test('Windows type only reports uncertain input progress when SendInput was attempted', async () => {
  // 1. Pre-send unobserved hardware input on batch 0 never reports uncertain.
  {
    const { driver, env } = fixture()
    const reports = []
    driver.sample()
    await assert.rejects(
      driver.type('draft', new AbortController().signal, () => env.tick++, (p) => reports.push(p)),
      /检测到手动按键/,
    )
    assert.equal(env.batches.length, 0)
    assert.deepEqual(reports, [])
    driver.close()
  }

  // 2. Pre-send unobserved hardware input before batch 2 preserves batch 1 progress without uncertain.
  {
    const { driver, env } = fixture()
    const reports = []
    driver.sample()
    const typing = driver.type('123456789012second', new AbortController().signal, undefined, (p) => reports.push(p))
    env.tick++
    await assert.rejects(typing, /检测到手动按键/)
    assert.equal(env.batches.length, 1)
    assert.deepEqual(reports, [{ dispatched: 12, complete: false }])
    driver.close()
  }

  // 3. Pre-send lastInput() failure before SendInput does not report uncertain.
  {
    const { driver, api, env } = fixture()
    const reports = []
    api.lastInput = () => {
      throw Error('lastInput failure')
    }
    await assert.rejects(
      driver.type('hello', new AbortController().signal, undefined, (p) => reports.push(p)),
      /lastInput failure/,
    )
    assert.equal(env.batches.length, 0)
    assert.deepEqual(reports, [])
    driver.close()
  }

  // 4. Error thrown by api.send() itself still reports uncertain.
  {
    const { driver, api } = fixture()
    const reports = []
    api.send = () => {
      throw Error('send failure')
    }
    await assert.rejects(
      driver.type('hello', new AbortController().signal, undefined, (p) => reports.push(p)),
      /send failure/,
    )
    assert.deepEqual(reports, [{ dispatched: 0, uncertain: true }])
    driver.close()
  }
})
