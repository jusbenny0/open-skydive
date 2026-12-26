/**
 * [INPUT]: 通过 Koffi 调用 Win32 输入和窗口 API。
 * [OUTPUT]: 提供 Windows 桌面输入、窗口标识与焦点采样。
 * [POS]: 向 Control 区分空前台和无法识别的窗口。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { createRequire } from 'node:module'
import { delay, keys } from '../src/actions.mjs'
import { projectWindowBounds } from '../src/viewport.mjs'

const GUI_THREAD_INFO_SIZE = 72 // Win64 GUITHREADINFO

export const SM_XVIRTUALSCREEN = 76
export const SM_YVIRTUALSCREEN = 77
export const SM_CXVIRTUALSCREEN = 78
export const SM_CYVIRTUALSCREEN = 79

export function readGuiFocus(guiThread, gui = Buffer.alloc(GUI_THREAD_INFO_SIZE)) {
  gui.fill(0)
  gui.writeUInt32LE(GUI_THREAD_INFO_SIZE, 0)
  return guiThread(0, gui) ? gui.readBigUInt64LE(16) : null
}

export function readVirtualScreen(metric) {
  if (typeof metric !== 'function') return null
  const left = metric(SM_XVIRTUALSCREEN)
  const top = metric(SM_YVIRTUALSCREEN)
  const width = metric(SM_CXVIRTUALSCREEN)
  const height = metric(SM_CYVIRTUALSCREEN)
  if (
    !Number.isFinite(left) ||
    !Number.isFinite(top) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return null
  }
  return { left, top, width, height }
}

function clampNormalized(value) {
  return Math.max(0, Math.min(65535, Math.round(value)))
}

export function virtualMousePoint(x, y, bounds) {
  if (!bounds || !Number.isFinite(x) || !Number.isFinite(y)) return null
  const left = bounds.left ?? bounds.x
  const top = bounds.top ?? bounds.y
  const { width, height } = bounds
  if (
    !Number.isFinite(left) ||
    !Number.isFinite(top) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return null
  }
  return {
    dx: width <= 1 ? 0 : clampNormalized(((x - left) * 65535) / (width - 1)),
    dy: height <= 1 ? 0 : clampNormalized(((y - top) * 65535) / (height - 1)),
  }
}

// Bind only when opening desktop control on Windows. The practice canvas and
// other operating systems never load user32 or look up any of these symbols.
let winKeyStateApi
function loadWinKeyStateApi() {
  if (process.platform !== 'win32' || !['x64', 'arm64'].includes(process.arch))
    throw Error('仅支持在 Windows 上读取 user32 物理键态')
  if (!winKeyStateApi) {
    const koffi = createRequire(import.meta.url)('koffi')
    const lib = koffi.load('user32.dll')
    const getAsyncKeyState = lib.func('int16_t GetAsyncKeyState(int)')
    winKeyStateApi = {
      state: (code) => getAsyncKeyState(code),
    }
  }
  return winKeyStateApi
}

export function createWindowsKeyStateReader(api) {
  let bound = api ?? null
  let closed = false
  const ensure = () => {
    if (closed) throw Error('Windows key state reader closed')
    if (!bound) bound = loadWinKeyStateApi()
    return bound
  }
  const isKeyDown = (code) => Boolean(ensure().state(code) & 0x8000)
  return {
    isKeyDown,
    checkChord(descriptor) {
      if (!descriptor || typeof descriptor.vk !== 'number') {
        throw Error('Invalid Windows shortcut descriptor')
      }
      if (isKeyDown(descriptor.escapeVk ?? 0x1b)) {
        return { held: false, escaped: true, locked: false }
      }
      if (!isKeyDown(descriptor.vk)) {
        return { held: false, escaped: false, locked: false }
      }
      const mods = Array.isArray(descriptor.modifiers) ? descriptor.modifiers : []
      for (const mod of mods) {
        if (!Array.isArray(mod.vks) || !mod.vks.some((code) => isKeyDown(code))) {
          return { held: false, escaped: false, locked: false }
        }
      }
      return { held: true, escaped: false, locked: false }
    },
    close() {
      closed = true
    },
  }
}

function foregroundApi(lib) {
  const owner = lib.func('uint32_t GetWindowThreadProcessId(uintptr_t, _Out_ uint32_t *)')
  return {
    current: lib.func('uintptr_t GetForegroundWindow()'),
    owner(hwnd) {
      const pid = [0]
      return owner(hwnd, pid) ? pid[0] : 0
    },
  }
}

function windowToken(api, hwnd) {
  const pid = hwnd && api.owner(hwnd)
  return pid && pid !== process.pid ? String(hwnd) + ':' + pid : null
}

export function openWindowsFocus() {
  const api = foregroundApi(createRequire(import.meta.url)('koffi').load('user32.dll'))
  return { foreground: () => windowToken(api, api.current()) }
}

let setWindowPos
let getWindowLong
function hasTopmostStyle(hwnd) {
  getWindowLong ??= createRequire(import.meta.url)('koffi').load('user32.dll')
    .func('int32_t GetWindowLongW(uintptr_t, int)')
  return Boolean(getWindowLong(hwnd, -20) & 0x0008) // GWL_EXSTYLE, WS_EX_TOPMOST
}
function positionWindow(...args) {
  setWindowPos ??= createRequire(import.meta.url)('koffi').load('user32.dll')
    .func('int SetWindowPos(uintptr_t, intptr_t, int, int, int, int, uint32_t)')
  return setWindowPos(...args)
}

// Reassert only the live panel's z-order. Never show, restore, or activate it:
// the next keyboard event must still go to the verified external window.
export function raiseWindowsPanel(panel, position = positionWindow, alreadyRaised = null) {
  if (!panel || panel.isDestroyed() || panel.isMinimized() || !panel.isVisible()) return false
  const hwnd = panel.getNativeWindowHandle().readBigUInt64LE()
  if (hwnd && alreadyRaised?.(hwnd)) return true
  const flags = 0x0001 | 0x0002 | 0x0010 | 0x0200 // NOSIZE | NOMOVE | NOACTIVATE | NOOWNERZORDER
  return Boolean(hwnd && position(hwnd, -1, 0, 0, 0, 0, flags)) // HWND_TOPMOST
}

export function maintainWindowsPanel(panel) {
  return raiseWindowsPanel(panel, positionWindow, hasTopmostStyle)
}

function user32() {
  if (process.platform !== 'win32' || !['x64', 'arm64'].includes(process.arch))
    throw Error('此系统暂不支持控制桌面')
  const koffi = createRequire(import.meta.url)('koffi')
  const lib = koffi.load('user32.dll')
  const kernel = koffi.load('kernel32.dll')
  const open = kernel.func('void *OpenProcess(uint32_t, int, uint32_t)')
  const image = kernel.func('int QueryFullProcessImageNameW(void *, uint32_t, void *, _Inout_ uint32_t *)')
  const close = kernel.func('int CloseHandle(void *)')
  const lastInput = lib.func('int GetLastInputInfo(void *)')
  const physicalCursor = lib.func('int GetPhysicalCursorPos(void *)')
  const cursorPoint = Buffer.alloc(8)
  const guiThread = lib.func('int GetGUIThreadInfo(uint32_t, void *)')
  const frameBounds = koffi.load('dwmapi.dll').func('int32_t DwmGetWindowAttribute(uintptr_t, uint32_t, void *, uint32_t)')
  const getRect = lib.func('int GetWindowRect(uintptr_t, void *)')
  const point = koffi.struct({ x: 'int32_t', y: 'int32_t' })
  const windowFromPoint = lib.func('WindowFromPoint', 'uintptr_t', [point])
  const ancestor = lib.func('uintptr_t GetAncestor(uintptr_t, uint32_t)')
  const getClassName = lib.func('int GetClassNameW(uintptr_t, void *, int)')
  const rectBuf = Buffer.alloc(16)
  const gui = Buffer.alloc(GUI_THREAD_INFO_SIZE)
  const info = Buffer.alloc(8)
  info.writeUInt32LE(info.length)
  return {
    isIconic: lib.func('int IsIconic(uintptr_t)'),
    showWindow: lib.func('int ShowWindow(uintptr_t, int)'),
    windowRect(hwnd) {
      // GetWindowRect can leave an invisible resize border on the previous display.
      const DWMWA_EXTENDED_FRAME_BOUNDS = 9
      if (frameBounds(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, rectBuf, rectBuf.length) !== 0 && !getRect(hwnd, rectBuf))
        return null
      const left = rectBuf.readInt32LE(0)
      const top = rectBuf.readInt32LE(4)
      const right = rectBuf.readInt32LE(8)
      const bottom = rectBuf.readInt32LE(12)
      return right > left && bottom > top ? { left, top, right, bottom } : null
    },
    ...foregroundApi(lib),
    rootAt: (pos) => ancestor(windowFromPoint(pos), 2), // GA_ROOT
    shell: lib.func('uintptr_t GetShellWindow()'),
    windowAt: windowFromPoint,
    ancestor,
    className(hwnd) {
      const buf = Buffer.alloc(128)
      const length = getClassName(hwnd, buf, buf.length / 2)
      return buf.toString('utf16le', 0, length * 2)
    },
    activate: lib.func('int SetForegroundWindow(uintptr_t)'),
    state: lib.func('int16_t GetAsyncKeyState(int)'),
    cursor: lib.func('int SetCursorPos(int, int)'),
    physicalPosition() {
      if (!physicalCursor(cursorPoint)) return null
      return { x: cursorPoint.readInt32LE(0), y: cursorPoint.readInt32LE(4) }
    },
    metric: lib.func('int GetSystemMetrics(int)'),
    send: lib.func('uint32_t SendInput(uint32_t, const void *, int)'),
    processName(pid) {
      const handle = open(0x1000, 0, pid) // PROCESS_QUERY_LIMITED_INFORMATION
      if (!handle) return
      try {
        const path = Buffer.alloc(65536)
        const length = [path.length / 2]
        if (image(handle, 0, path, length))
          return path.toString('utf16le', 0, length[0] * 2).split('\\').pop().replace(/\.exe$/i, '')
      } finally {
        close(handle)
      }
    },
    focus() {
      return readGuiFocus(guiThread, gui)
    },
    lastInput() {
      if (!lastInput(info)) throw Error('无法监测本机输入，已停止控制')
      return info.readUInt32LE(4)
    },
  }
}

const vk = {
  primary: 0x11,
  shift: 0x10,
  backspace: 0x08,
  tab: 0x09,
  enter: 0x0d,
  escape: 0x1b,
  space: 0x20,
  pageup: 0x21,
  pagedown: 0x22,
  end: 0x23,
  home: 0x24,
  left: 0x25,
  up: 0x26,
  right: 0x27,
  down: 0x28,
  delete: 0x2e,
}
const modifiers = [vk.shift, vk.primary, 0x12, 0x5b, 0x5c]
const KEY_UP = 2,
  UNICODE = 4,
  EXTENDED_KEY = 1
const MOUSE_MOVE = 1,
  LEFT_DOWN = 2,
  LEFT_UP = 4,
  RIGHT_DOWN = 8,
  RIGHT_UP = 16,
  WHEEL = 0x800,
  HWHEEL = 0x1000,
  VIRTUAL_DESK = 0x4000,
  ABSOLUTE = 0x8000
const MOVE_VIRTUAL = MOUSE_MOVE | ABSOLUTE | VIRTUAL_DESK
const inputError = 'Windows 未接受输入，请检查窗口和权限'
const SYNTHETIC_GRACE_MS = 50

// Win64 INPUT is 40 bytes. The first DWORD identifies the event type and
// the union begins at byte 8. Leave time and dwExtraInfo at the system defaults.
const INPUT_SIZE = 40
function keyboard(code, flags = 0, scan = 0) {
  const packet = Buffer.alloc(INPUT_SIZE)
  packet.writeUInt32LE(1)
  packet.writeUInt16LE(code, 8)
  packet.writeUInt16LE(scan, 10)
  packet.writeUInt32LE(flags, 12)
  return packet
}

function mouse(flags, delta = 0, dx = 0, dy = 0) {
  const packet = Buffer.alloc(INPUT_SIZE)
  packet.writeInt32LE(dx, 8)
  packet.writeInt32LE(dy, 12)
  packet.writeInt32LE(delta, 16)
  packet.writeUInt32LE(flags, 20)
  return packet
}

export function openWindows({ screen }, display, api = user32(), now = () => performance.now()) {
  let held = null
  let closed = false
  let previous
  let previousPhysical
  let last = api.lastInput()
  let pendingSynthetic = false
  let syntheticUntil = 0
  const down = (code) => Boolean(api.state(code) & 0x8000)
  const available = () => {
    if (closed || modifiers.some(down) || down(vk.escape)) throw Error(inputError)
  }
  const consumeSynthetic = (tick) => {
    if (!pendingSynthetic) return false
    if (now() > syntheticUntil) {
      pendingSynthetic = false
      return false
    }
    if (tick === last) return false
    pendingSynthetic = false
    last = tick
    return true
  }
  const syncAfterSend = (before) => {
    const after = api.lastInput()
    if (after !== before) {
      last = after
      pendingSynthetic = false
    } else {
      // SendInput updates GetLastInputInfo asynchronously on the Raw Input Thread.
      // Allow the first delayed tick bump within a short window without self-takeover.
      pendingSynthetic = true
      syntheticUntil = now() + SYNTHETIC_GRACE_MS
    }
  }
  const windowId = (hwnd) => windowToken(api, hwnd)
  const foreground = () => (closed ? null : windowId(api.current()))
  const guardFocus = (target, child) => {
    available()
    // GetGUIThreadInfo returns hwndFocus === 0n on success for UWP/WinUI/Terminal
    // and top-level windows without a child focus handle; null means the call failed.
    if (!target || child == null || foreground() !== target || api.focus() !== child)
      throw Error('无法确认目标窗口，已取消输入')
  }

  function send(packets, kind, heldAfter = held, onSent, onAttempt) {
    const before = api.lastInput()
    const unobserved = before !== last && !consumeSynthetic(before)
    if (unobserved && (kind === 'text' || kind === 'shortcut')) throw Error('检测到手动按键，已取消输入')
    const count = packets.length
    const payload = Buffer.concat(packets)
    onAttempt?.()
    const sent = api.send(count, payload, INPUT_SIZE)
    if (sent !== count) {
      // Only release keys whose down event reached the system. Never replay
      // any part of a failed batch or retry with different privileges.
      if (sent > 0 && sent < count) {
        const releases =
          kind === 'shortcut'
            ? packets.slice(-Math.min(sent, count - sent))
            : kind === 'text' && sent % 2
              ? [packets[sent]]
              : []
        if (releases.length) api.send(releases.length, Buffer.concat(releases), INPUT_SIZE)
      }
      if (sent > 0 && !unobserved) syncAfterSend(before)
      throw Error(inputError)
    }
    held = heldAfter
    onSent?.()
    if (!unobserved) syncAfterSend(before)
  }

  function button(which, pressed) {
    const right = which === 'right'
    if (pressed) {
      available()
      if (held || down(1) || down(2) || down(4)) throw Error('请先松开鼠标按键')
      send([mouse(right ? RIGHT_DOWN : LEFT_DOWN)], 'mouse', which)
    } else if (held === which) {
      send([mouse(right ? RIGHT_UP : LEFT_UP)], 'mouse', null)
    }
  }

  return {
    foreground,
    // Use a single native snapshot. Electron can still report the old focus
    // while Windows is dispatching activation messages to the approval panel.
    focusState(panelHandle) {
      const hwnd = closed ? null : api.current()
      // 只有系统明确返回空句柄时才标记空前台。归属查询失败仍按未知窗口处理。
      if (hwnd === 0 || hwnd === 0n) return { panel: false, external: null, noForeground: true }
      const panel = !!hwnd && BigInt(hwnd) === panelHandle.readBigUInt64LE()
      return { panel, external: panel || !hwnd ? null : windowId(hwnd) }
    },
    // A File Explorer folder also has a list view. Only accept the shell's
    // desktop hierarchy and keep both HWNDs and their owning process IDs.
    desktopTargetAt(pos) {
      if (closed) return null
      // At review we have a DIP target. At press time read actual physical
      // coordinates: adjacent pixels can map to the same DIP.
      const point = pos ? screen.dipToScreenPoint(pos) : api.physicalPosition()
      if (!point || !Number.isInteger(point.x) || !Number.isInteger(point.y)) return null
      const shell = api.shell()
      const pid = shell && api.owner(shell)
      if (!pid || pid === process.pid) return null
      const list = api.windowAt(point)
      if (!list || api.owner(list) !== pid || api.className(list) !== 'SysListView32') return null
      const view = api.ancestor(list, 1) // GA_PARENT
      if (!view || api.owner(view) !== pid || api.className(view) !== 'SHELLDLL_DefView') return null
      const root = api.ancestor(list, 2) // GA_ROOT
      if (!root || api.owner(root) !== pid || !['Progman', 'WorkerW'].includes(api.className(root))) return null
      const id = String(root) + ':' + pid
      const focused = foreground() === id && api.focus() === BigInt(list)
      return { id, list: String(list) + ':' + pid, x: point.x, y: point.y, focused }
    },
    trialWindowAt(pos, id) {
      if (closed) return null
      const hit = windowId(api.rootAt(screen.dipToScreenPoint(pos)))
      return hit === id ? hit : null
    },
    focusName(target) {
      const [hwnd, pid] = target.split(':')
      if (!closed && windowId(BigInt(hwnd)) === target) return api.processName?.(Number(pid))
    },
    activate(target) {
      const hwnd = BigInt(target.split(':')[0])
      // A stale window handle can be reused by a different process.
      if (closed || windowId(hwnd) !== target) throw Error('无法确认目标窗口，已取消输入')
      if (api.isIconic?.(hwnd)) {
        api.showWindow(hwnd, 9) // SW_RESTORE can also change the foreground.
        if (windowId(hwnd) !== target || api.isIconic(hwnd)) throw Error('无法确认目标窗口，已取消输入')
      }
      if (foreground() !== target && !api.activate(hwnd))
        throw Error('无法确认目标窗口，已取消输入')
      // Control.restore also waits for an exact foreground match before typing.
    },
    windowBounds(target) {
      if (closed || !target) return null
      try {
        const hwnd = BigInt(String(target).split(':')[0])
        // A minimized window's placeholder rectangle is outside every display.
        if (windowId(hwnd) !== target || api.isIconic?.(hwnd)) return null
        const bounds = api.windowRect?.(hwnd)
        if (!bounds) return null
        const { left, top, right, bottom } = bounds
        const rect = { x: left, y: top, width: right - left, height: bottom - top }
        if (display?.bounds && display.scaleFactor && screen.dipToScreenPoint) {
          const { x, y } = display.bounds
          return projectWindowBounds(rect, display, screen.dipToScreenPoint({ x, y }))
        }
        // The exclusive bottom-right corner can already belong to a different DPI.
        if (screen.screenToDipRect) return screen.screenToDipRect(null, rect)
        const topLeft = screen.screenToDipPoint({ x: left, y: top })
        const bottomRight = screen.screenToDipPoint({ x: right, y: bottom })
        if (!topLeft || !bottomRight || ![topLeft.x, topLeft.y, bottomRight.x, bottomRight.y].every(Number.isFinite))
          return null
        const width = Math.round(bottomRight.x - topLeft.x)
        const height = Math.round(bottomRight.y - topLeft.y)
        return width > 0 && height > 0 ? { x: Math.round(topLeft.x), y: Math.round(topLeft.y), width, height } : null
      } catch {
        return null
      }
    },
    sample() {
      if (closed) throw Error(inputError)
      const pos = screen.getCursorScreenPoint()
      // A one-pixel move at 200% scaling can leave the Electron DIP unchanged.
      // Compare physical positions too, falling back to the old check on failure.
      const physical = api.physicalPosition?.()
      const esc = down(vk.escape)
      const buttons = Number(down(1)) | (Number(down(2)) << 1) | (Number(down(4)) << 2)
      // Only sample aggregate interaction time, Esc, and pointer buttons.
      // No keyboard hooks, key histories or clipboard access.
      const tick = api.lastInput()
      consumeSynthetic(tick)
      const typing =
        !!previous &&
        tick !== last &&
        !esc &&
        !previous.esc &&
        previous.x === pos.x &&
        previous.y === pos.y &&
        (!previousPhysical || !physical || (previousPhysical.x === physical.x && previousPhysical.y === physical.y)) &&
        previous.buttons === buttons
      previousPhysical = physical
      previous = { ...pos, esc, buttons }
      last = tick
      return { ...previous, typing }
    },
    move(pos, _dragging = false) {
      available()
      const { x, y } = screen.dipToScreenPoint(pos)
      if (!Number.isFinite(x) || !Number.isFinite(y)) throw Error(inputError)
      const mapped = virtualMousePoint(x, y, readVirtualScreen(api.metric))
      if (mapped) {
        // SendInput absolute virtual-desktop events cross mixed-DPI monitors
        // cleanly and deliver real mouse-move input while dragging.
        send([mouse(MOVE_VIRTUAL, 0, mapped.dx, mapped.dy)], 'mouse')
        return
      }
      if (typeof api.cursor !== 'function') throw Error(inputError)
      const before = api.lastInput()
      const unobserved = before !== last && !consumeSynthetic(before)
      if (!api.cursor(x, y)) throw Error(inputError)
      if (!unobserved) {
        const after = api.lastInput()
        if (after !== before) {
          last = after
          pendingSynthetic = false
        }
      }
    },
    button,
    wheel(dy, dx = 0) {
      available()
      const packets = []
      if (dy) {
        const detents = -Math.sign(dy) * Math.max(1, Math.round(Math.abs(dy) / 90))
        packets.push(mouse(WHEEL, 120 * detents))
      }
      if (dx) {
        // Win32 MOUSEEVENTF_HWHEEL uses positive mouseData for right and negative for left.
        const detents = Math.sign(dx) * Math.max(1, Math.round(Math.abs(dx) / 90))
        packets.push(mouse(HWHEEL, 120 * detents))
      }
      if (packets.length) send(packets, 'mouse')
    },
    key(name) {
      if (!keys.has(name)) throw Error('不支持这个按键组合')
      const codes = name.split('+').map((part) => vk[part] ?? part.toUpperCase().charCodeAt(0))
      const event = (code, flags) => keyboard(code, flags | (code >= 0x21 && code <= 0x2e ? EXTENDED_KEY : 0))
      const press = codes.map((code) => event(code, 0))
      const release = codes.reverse().map((code) => event(code, KEY_UP))
      guardFocus(foreground(), api.focus())
      send([...press, ...release], 'shortcut')
    },
    async type(text, signal, assertFocus, reportInputProgress) {
      const target = foreground()
      const child = api.focus()
      const chars = Array.from(text)
      let dispatched = 0
      for (let i = 0; i < chars.length; i += 12) {
        signal.throwIfAborted()
        guardFocus(target, child)
        assertFocus?.()
        // Split on code points, then send UTF-16 units as paired VK_PACKET events.
        const chunk = chars.slice(i, i + 12).join('')
        const packets = []
        for (let j = 0; j < chunk.length; j++) {
          const unit = chunk.charCodeAt(j)
          packets.push(keyboard(0, UNICODE, unit), keyboard(0, UNICODE | KEY_UP, unit))
        }
        let attempted = false
        try {
          send(
            packets,
            'text',
            held,
            () => {
              dispatched += Math.min(12, chars.length - i)
              reportInputProgress?.({ dispatched, complete: dispatched === chars.length })
            },
            () => {
              attempted = true
            },
          )
        } catch (error) {
          if (attempted) reportInputProgress?.({ dispatched, uncertain: true })
          throw error
        }
        if (i + 12 < chars.length) await delay(18, signal)
      }
    },
    close() {
      if (closed) return
      closed = true
      if (held) {
        const current = held
        held = null
        try {
          send([mouse(current === 'right' ? RIGHT_UP : LEFT_UP)], 'mouse', null)
        } catch {
          // Best-effort release during teardown; UIPI can reject SendInput.
        }
      }
    },
  }
}
