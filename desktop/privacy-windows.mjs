import { readlinkSync } from 'node:fs'
import { createRequire } from 'node:module'
import { projectWindowBounds, validRect } from '../src/viewport.mjs'
import { isWaylandSession } from './wayland.mjs'
import { classifyMacSystemWindow, macWindowLevels } from './window-policy.mjs'

const MAX_WINDOWS = 512
const MAC_ON_SCREEN_NO_DESKTOP = 1 | 16
const UTF8_ENCODING = 0x08000100
const CF_SINT64 = 4
const CF_FLOAT64 = 6

const WIN_GW_HWNDNEXT = 2
const WIN_GW_OWNER = 4
const WIN_GWL_STYLE = -16
const WIN_GWL_EXSTYLE = -20
const WIN_WS_POPUP = 0x80000000
const WIN_WS_EX_LAYERED = 0x00080000
const WIN_WS_EX_TOOLWINDOW = 0x00000080
const WIN_DWMWA_EXTENDED_FRAME_BOUNDS = 9
const WIN_DWMWA_CLOAKED = 14
const WIN_PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
const WIN_DESKTOP_CLASSES = new Set(['Progman', 'WorkerW'])

const X11_WM_CLASS = 67
const X11_WM_TRANSIENT_FOR = 68
const X11_STRING = 31
const X11_CARDINAL = 6
const X11_ATOM = 4
const X11_WINDOW = 33

let macReader = null
let winReader = null
let x11Reader = null

export function normalizeAppId(platform, raw) {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (platform === 'win32') return trimmed.replace(/\//g, '\\').toLowerCase()
  if (platform === 'darwin') return trimmed.toLowerCase()
  return trimmed.toLowerCase()
}

export function basenameOfPath(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) return ''
  return filePath.trim().split(/[\\/]/).pop() || ''
}

export function parseWindowSourceId(sourceId) {
  if (typeof sourceId !== 'string') return null
  const match = /^window:(\d+):(\d+)$/.exec(sourceId)
  if (!match) return null
  return {
    nativeId: match[1],
    numericId: Number(match[1]),
    subIndex: Number(match[2]),
  }
}

export function getPrivacyPlatformCapabilities({
  platform = process.platform,
  env = process.env,
  sessionType = null,
} = {}) {
  if (platform === 'darwin') {
    return {
      platform,
      sessionType: 'quartz',
      supported: true,
      canEnumerateWindows: true,
      canMaskExcludedWindows: true,
      coordSpace: 'dip',
      reason: 'supported',
    }
  }
  if (platform === 'win32') {
    const supported = ['x64', 'arm64'].includes(process.arch)
    return {
      platform,
      sessionType: 'win32',
      supported,
      canEnumerateWindows: supported,
      canMaskExcludedWindows: supported,
      coordSpace: 'physical',
      reason: supported ? 'supported' : 'unsupported_arch',
    }
  }
  if (platform === 'linux') {
    const resolved = sessionType || (isWaylandSession(env) ? 'wayland' : 'x11')
    if (resolved === 'wayland') {
      return {
        platform,
        sessionType: 'wayland',
        supported: false,
        canEnumerateWindows: false,
        canMaskExcludedWindows: false,
        coordSpace: 'physical',
        reason: 'wayland_windows_unverified',
      }
    }
    return {
      platform,
      sessionType: 'x11',
      supported: true,
      canEnumerateWindows: true,
      canMaskExcludedWindows: true,
      coordSpace: 'physical',
      reason: 'supported',
    }
  }
  return {
    platform,
    sessionType: null,
    supported: false,
    canEnumerateWindows: false,
    canMaskExcludedWindows: false,
    coordSpace: 'dip',
    reason: 'unsupported_platform',
  }
}

// Explicitly state what GUI app-exclusion rules cover and never claim system-wide
// enforcement or standalone CLI parity.
export function describePrivacyScope({
  mode = 'desktop-gui',
  platform = process.platform,
  env = process.env,
  sessionType = null,
  bridgeOnline = false,
  hasRules = false,
} = {}) {
  const capability = getPrivacyPlatformCapabilities({ platform, env, sessionType })
  if (mode === 'standalone-cli') {
    return {
      mode: 'standalone-cli',
      platform,
      sessionType: capability.sessionType,
      systemWide: false,
      guiPolicyEnforced: false,
      captureScope: 'full-screen',
      supported: capability.supported,
      reason: 'standalone_cli_no_gui_policy',
      noticeZh:
        '独立 CLI 模式直接调用系统截屏命令采集整屏，不会应用 Open Skydive 桌面端 GUI 窗口排除策略；GUI 策略仅对 Open Skydive 桌面共享链路生效，并非系统全局生效。若需敏感窗口遮挡与隔离，请连接 Open Skydive 桌面桥接（可设置 SKYDIVE_MCP_BRIDGE_ONLY=1 禁止回退整屏）。',
      noticeEn:
        'Standalone CLI mode captures the full screen directly via OS CLI tools and does not enforce Open Skydive Desktop GUI app-exclusion rules. GUI exclusion applies only to Open Skydive Desktop capture pipelines, not system-wide. Connect to the Open Skydive Desktop bridge (with SKYDIVE_MCP_BRIDGE_ONLY=1 to refuse standalone fallback) when window exclusion is required.',
    }
  }
  if (mode === 'bridge-mcp') {
    const enforced = Boolean(bridgeOnline && capability.supported)
    return {
      mode: 'bridge-mcp',
      platform,
      sessionType: capability.sessionType,
      systemWide: false,
      guiPolicyEnforced: enforced,
      captureScope: bridgeOnline ? 'desktop-shared' : 'blocked',
      supported: capability.supported,
      reason: !bridgeOnline ? 'bridge_offline' : capability.reason,
      noticeZh: enforced
        ? 'MCP 桥接模式复用 Open Skydive 桌面端共享区与敏感窗口排除策略；仅限经由 Open Skydive 发送的帧，并非系统全局生效。'
        : bridgeOnline
          ? '当前桌面平台受限，无法可靠校验跨窗口边界；若启用排除规则，共享将自动暂停。'
          : '桌面桥接未在线，已拒绝回退到无排除策略的独立整屏采集。',
      noticeEn: enforced
        ? 'Bridged MCP inherits Open Skydive Desktop shared-area and excluded-window masking. It applies only to frames sent through Open Skydive, not system-wide.'
        : bridgeOnline
          ? 'Current desktop platform cannot reliably verify cross-window boundaries; sharing pauses when exclusion rules are active.'
          : 'Desktop bridge is offline; refusing to fall back to unmasked standalone full-screen capture.',
    }
  }
  return {
    mode: 'desktop-gui',
    platform,
    sessionType: capability.sessionType,
    systemWide: false,
    guiPolicyEnforced: capability.supported,
    captureScope: 'desktop-shared',
    supported: capability.supported,
    reason: capability.reason,
    hasRules: Boolean(hasRules),
    noticeZh: capability.supported
      ? '敏感窗口遮挡仅对 Open Skydive 桌面端自身的预览、OCR、控件树、模型请求、Live、桥接 MCP 与 /handoff 生效，并非系统全局生效。'
      : '当前平台（如 Wayland）无法可靠获取跨应用窗口几何与身份；配置敏感窗口排除规则时将暂停共享，不会静默放行未校验画面。',
    noticeEn: capability.supported
      ? 'Window exclusion masking applies only to Open Skydive Desktop pipelines (preview, OCR, AX, model requests, Live, bridged MCP, and /handoff), not system-wide.'
      : 'Current platform (such as Wayland) cannot reliably inspect cross-app window geometry and identity; sharing pauses safely when exclusion rules are configured.',
  }
}

function getMacReader() {
  if (macReader) return macReader
  const koffi = createRequire(import.meta.url)('koffi')
  const cg = koffi.load('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics')
  const cf = koffi.load('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation')
  koffi.load('/System/Library/Frameworks/AppKit.framework/AppKit')
  const objc = koffi.load('/usr/lib/libobjc.A.dylib')
  const sys = koffi.load('/usr/lib/libSystem.B.dylib')

  const copyWindowInfo = cg.func('void *CGWindowListCopyWindowInfo(uint32_t, uint32_t)')
  const rectFromDict = cg.func('bool CGRectMakeWithDictionaryRepresentation(void *, void *)')
  const { dockLevel, cursorLevel } = macWindowLevels(cg)

  const release = cf.func('void CFRelease(void *)')
  const arrayCount = cf.func('long CFArrayGetCount(void *)')
  const arrayValue = cf.func('void *CFArrayGetValueAtIndex(void *, long)')
  const dictValue = cf.func('void *CFDictionaryGetValue(void *, void *)')
  const cfString = cf.func('void *CFStringCreateWithCString(void *, str, uint32_t)')
  const cfStringChars = cf.func('bool CFStringGetCString(void *, void *, long, uint32_t)')
  const cfNumber = cf.func('bool CFNumberGetValue(void *, int, void *)')

  const cls = objc.func('void *objc_getClass(const char *)')
  const sel = objc.func('void *sel_registerName(const char *)')
  const msgObj = objc.func('objc_msgSend', 'void *', ['void *', 'void *'])
  const msgLookupPid = objc.func('objc_msgSend', 'void *', ['void *', 'void *', 'int'])
  const msgUtf8 = objc.func('objc_msgSend', 'str', ['void *', 'void *'])
  const poolPush = objc.func('void *objc_autoreleasePoolPush()')
  const poolPop = objc.func('void objc_autoreleasePoolPop(void *)')

  let procPidPath = null
  try {
    procPidPath = sys.func('int proc_pidpath(int, void *, uint32_t)')
  } catch {
    procPidPath = null
  }

  const runningApp = cls('NSRunningApplication')
  const lookupSel = sel('runningApplicationWithProcessIdentifier:')
  const bundleSel = sel('bundleIdentifier')
  const nameSel = sel('localizedName')
  const exeUrlSel = sel('executableURL')
  const pathSel = sel('path')
  const utf8Sel = sel('UTF8String')

  const keys = {
    layer: cfString(null, 'kCGWindowLayer', UTF8_ENCODING),
    pid: cfString(null, 'kCGWindowOwnerPID', UTF8_ENCODING),
    number: cfString(null, 'kCGWindowNumber', UTF8_ENCODING),
    owner: cfString(null, 'kCGWindowOwnerName', UTF8_ENCODING),
    bounds: cfString(null, 'kCGWindowBounds', UTF8_ENCODING),
    alpha: cfString(null, 'kCGWindowAlpha', UTF8_ENCODING),
  }

  const i64Buf = Buffer.alloc(8)
  const f64Buf = Buffer.alloc(8)
  const rectBuf = Buffer.alloc(32)
  const strBuf = Buffer.alloc(512)
  const pathBuf = Buffer.alloc(4096)

  const readInt = (ref) => (ref && cfNumber(ref, CF_SINT64, i64Buf) ? Number(i64Buf.readBigInt64LE(0)) : null)
  const readFloat = (ref) => (ref && cfNumber(ref, CF_FLOAT64, f64Buf) ? f64Buf.readDoubleLE(0) : null)
  const readStr = (ref) => {
    if (!ref || !cfStringChars(ref, strBuf, strBuf.length, UTF8_ENCODING)) return ''
    const nul = strBuf.indexOf(0)
    return strBuf.toString('utf8', 0, nul >= 0 ? nul : strBuf.length)
  }

  macReader = {
    enumerate(excludePid) {
      const list = copyWindowInfo(MAC_ON_SCREEN_NO_DESKTOP, 0)
      if (!list) return { ok: false, reason: 'window_enumeration_failed', windows: [] }
      const pool = poolPush()
      try {
        const count = Math.min(arrayCount(list), MAX_WINDOWS)
        const appCache = new Map()
        const resolveApp = (pid) => {
          if (!Number.isInteger(pid) || pid <= 0) return { bundleId: '', exePath: '', localizedName: '' }
          if (appCache.has(pid)) return appCache.get(pid)
          let bundleId = ''
          let exePath = ''
          let localizedName = ''
          const app = runningApp && msgLookupPid(runningApp, lookupSel, pid)
          if (app) {
            const b = msgObj(app, bundleSel)
            if (b) bundleId = msgUtf8(b, utf8Sel) || ''
            const n = msgObj(app, nameSel)
            if (n) localizedName = msgUtf8(n, utf8Sel) || ''
            const u = msgObj(app, exeUrlSel)
            const p = u && msgObj(u, pathSel)
            if (p) exePath = msgUtf8(p, utf8Sel) || ''
          }
          if (!exePath && procPidPath) {
            const len = procPidPath(pid, pathBuf, pathBuf.length)
            if (len > 0) exePath = pathBuf.toString('utf8', 0, len)
          }
          const info = { bundleId, exePath, localizedName }
          appCache.set(pid, info)
          return info
        }

        const windows = []
        for (let i = 0; i < count; i++) {
          const dict = arrayValue(list, i)
          if (!dict) continue
          const layer = readInt(dictValue(dict, keys.layer))
          if (layer == null || layer < 0) continue
          const pid = readInt(dictValue(dict, keys.pid))
          if (excludePid != null && pid === excludePid) continue
          const alpha = readFloat(dictValue(dict, keys.alpha)) ?? 1
          if (alpha <= 0) continue
          const boundsRef = dictValue(dict, keys.bounds)
          if (!boundsRef || !rectFromDict(boundsRef, rectBuf)) continue
          const bounds = {
            x: rectBuf.readDoubleLE(0),
            y: rectBuf.readDoubleLE(8),
            width: rectBuf.readDoubleLE(16),
            height: rectBuf.readDoubleLE(24),
          }
          if (!validRect(bounds) || bounds.width < 1 || bounds.height < 1) continue

          const windowId = readInt(dictValue(dict, keys.number))
          const owner = readStr(dictValue(dict, keys.owner))
          const appInfo = resolveApp(pid)
          const bundleId = appInfo.bundleId
          const exePath = appInfo.exePath
          const sysFlags = classifyMacSystemWindow({ layer, owner, bundleId, dockLevel, cursorLevel })
          const isWindowManager = bundleId ? bundleId === 'com.apple.WindowManager' : owner === 'WindowManager'
          const systemChrome = Boolean(sysFlags.dockBackdrop || sysFlags.cursorWindow || isWindowManager)
          const appId = normalizeAppId('darwin', bundleId || exePath)
          const identityVerified = Boolean(appId || systemChrome)

          windows.push({
            id: windowId != null ? `cg:${windowId}` : `cg:idx:${i}`,
            windowId,
            pid: Number.isInteger(pid) && pid > 0 ? pid : null,
            platform: 'darwin',
            appId,
            bundleId,
            exePath,
            name: appInfo.localizedName || owner || basenameOfPath(exePath),
            bounds,
            coordSpace: 'dip',
            zIndex: windows.length,
            layer,
            alpha,
            opaque: layer === 0 && alpha >= 0.99 && !systemChrome,
            ownerWindowId: null,
            isPopup: layer > 0,
            systemChrome,
            identityVerified,
          })
        }
        return { ok: true, supported: true, platform: 'darwin', sessionType: 'quartz', windows }
      } finally {
        poolPop(pool)
        release(list)
      }
    },
  }
  return macReader
}

function getWinReader() {
  if (winReader) return winReader
  const koffi = createRequire(import.meta.url)('koffi')
  const user32 = koffi.load('user32.dll')
  const dwmapi = koffi.load('dwmapi.dll')
  const kernel32 = koffi.load('kernel32.dll')

  const getTopWindow = user32.func('uintptr_t GetTopWindow(uintptr_t)')
  const getWindow = user32.func('uintptr_t GetWindow(uintptr_t, uint32_t)')
  const isWindowVisible = user32.func('int IsWindowVisible(uintptr_t)')
  const isIconic = user32.func('int IsIconic(uintptr_t)')
  const getWindowRect = user32.func('int GetWindowRect(uintptr_t, void *)')
  const getWindowPid = user32.func('uint32_t GetWindowThreadProcessId(uintptr_t, _Out_ uint32_t *)')
  const getWindowLong = user32.func('int32_t GetWindowLongW(uintptr_t, int)')
  const getLayeredAttrs = user32.func(
    'int GetLayeredWindowAttributes(uintptr_t, void *, _Out_ uint8_t *, _Out_ uint32_t *)',
  )
  const getClassName = user32.func('int GetClassNameW(uintptr_t, void *, int)')
  const findWindowEx = user32.func('uintptr_t FindWindowExW(uintptr_t, uintptr_t, str16, str16)')
  const dwmGetAttr = dwmapi.func('int32_t DwmGetWindowAttribute(uintptr_t, uint32_t, void *, uint32_t)')
  const openProcess = kernel32.func('void *OpenProcess(uint32_t, int, uint32_t)')
  const queryFullName = kernel32.func('int QueryFullProcessImageNameW(void *, uint32_t, void *, _Inout_ uint32_t *)')
  const closeHandle = kernel32.func('int CloseHandle(void *)')

  const rectBuf = Buffer.alloc(16)
  const dwordBuf = Buffer.alloc(4)
  const classBuf = Buffer.alloc(256)
  const pathBuf = Buffer.alloc(65536)

  const readRect = (hwnd) => {
    rectBuf.fill(0)
    if (dwmGetAttr(hwnd, WIN_DWMWA_EXTENDED_FRAME_BOUNDS, rectBuf, 16) !== 0 && !getWindowRect(hwnd, rectBuf)) {
      return null
    }
    const left = rectBuf.readInt32LE(0)
    const top = rectBuf.readInt32LE(4)
    const right = rectBuf.readInt32LE(8)
    const bottom = rectBuf.readInt32LE(12)
    return right > left && bottom > top ? { x: left, y: top, width: right - left, height: bottom - top } : null
  }

  const readClass = (hwnd) => {
    const len = getClassName(hwnd, classBuf, classBuf.length / 2)
    return len > 0 ? classBuf.toString('utf16le', 0, len * 2) : ''
  }

  const readExe = (pid, cache) => {
    if (!Number.isInteger(pid) || pid <= 0) return ''
    if (cache.has(pid)) return cache.get(pid)
    let exePath = ''
    const handle = openProcess(WIN_PROCESS_QUERY_LIMITED_INFORMATION, 0, pid)
    if (handle) {
      try {
        const size = [pathBuf.length / 2]
        if (queryFullName(handle, 0, pathBuf, size) && size[0] > 0) {
          exePath = pathBuf.toString('utf16le', 0, size[0] * 2)
        }
      } finally {
        closeHandle(handle)
      }
    }
    cache.set(pid, exePath)
    return exePath
  }

  winReader = {
    enumerate(excludePid) {
      const windows = []
      const seen = new Set()
      const exeCache = new Map()
      try {
        let hwnd = getTopWindow(0n)
        while (hwnd && windows.length < MAX_WINDOWS) {
          const hwndStr = String(hwnd)
          if (seen.has(hwndStr)) break
          seen.add(hwndStr)
          if (isWindowVisible(hwnd) && !isIconic(hwnd)) {
            dwordBuf.fill(0)
            const cloaked = dwmGetAttr(hwnd, WIN_DWMWA_CLOAKED, dwordBuf, 4) === 0 && dwordBuf.readUInt32LE(0) !== 0
            if (!cloaked) {
              const exStyle = getWindowLong(hwnd, WIN_GWL_EXSTYLE)
              const style = getWindowLong(hwnd, WIN_GWL_STYLE)
              let alpha = 1
              if ((exStyle & WIN_WS_EX_LAYERED) !== 0) {
                const alphaOut = [255]
                const flagsOut = [0]
                if (getLayeredAttrs(hwnd, null, alphaOut, flagsOut) && (flagsOut[0] & 2) !== 0) {
                  alpha = alphaOut[0] / 255
                }
              }
              if (alpha > 0) {
                const bounds = readRect(hwnd)
                if (bounds) {
                  const pidOut = [0]
                  getWindowPid(hwnd, pidOut)
                  let pid = pidOut[0]
                  let exePath = readExe(pid, exeCache)
                  const className = readClass(hwnd)
                  // Resolve UWP hosted window identity via child Windows.UI.Core.CoreWindow.
                  if (/\\applicationframehost\.exe$/i.test(exePath)) {
                    const core = findWindowEx(hwnd, 0n, 'Windows.UI.Core.CoreWindow', null)
                    if (core) {
                      const childPid = [0]
                      getWindowPid(core, childPid)
                      if (childPid[0] > 0 && childPid[0] !== pid) {
                        pid = childPid[0]
                        exePath = readExe(pid, exeCache)
                      }
                    } else {
                      exePath = ''
                    }
                  }
                  if (excludePid == null || pid !== excludePid) {
                    const owner = getWindow(hwnd, WIN_GW_OWNER)
                    const ownerWindowId = owner ? String(owner) : null
                    const systemChrome = WIN_DESKTOP_CLASSES.has(className)
                    const isPopup = Boolean(
                      ownerWindowId ||
                        ((style >>> 0) & WIN_WS_POPUP) !== 0 ||
                        (exStyle & WIN_WS_EX_TOOLWINDOW) !== 0,
                    )
                    const appId = normalizeAppId('win32', exePath)
                    const identityVerified = Boolean(appId || systemChrome)
                    windows.push({
                      id: `hwnd:${hwndStr}`,
                      windowId: hwndStr,
                      pid: pid > 0 ? pid : null,
                      platform: 'win32',
                      appId,
                      exePath,
                      className,
                      name: basenameOfPath(exePath).replace(/\.exe$/i, ''),
                      bounds,
                      coordSpace: 'physical',
                      zIndex: windows.length,
                      layer: isPopup ? 1 : 0,
                      alpha,
                      opaque: !isPopup && alpha >= 0.99 && !systemChrome,
                      ownerWindowId,
                      isPopup,
                      systemChrome,
                      identityVerified,
                    })
                  }
                }
              }
            }
          }
          hwnd = getWindow(hwnd, WIN_GW_HWNDNEXT)
        }
        return { ok: true, supported: true, platform: 'win32', sessionType: 'win32', windows }
      } catch {
        return { ok: false, supported: true, platform: 'win32', sessionType: 'win32', reason: 'window_enumeration_failed', windows: [] }
      }
    },
  }
  return winReader
}

function getX11Reader() {
  if (x11Reader) return x11Reader
  const koffi = createRequire(import.meta.url)('koffi')
  const x11 = koffi.load('libX11.so.6')
  const bridge = koffi.load('libX11-xcb.so.1')
  const xcb = koffi.load('libxcb.so.1')

  const openDisplay = x11.func('void *XOpenDisplay(const char *)')
  const closeDisplay = x11.func('int XCloseDisplay(void *)')
  const defaultRoot = x11.func('uint32_t XDefaultRootWindow(void *)')
  const getConnection = bridge.func('void *XGetXCBConnection(void *)')

  const cookie = koffi.struct({ sequence: 'unsigned int' })
  const internAtom = xcb.func('xcb_intern_atom', cookie, ['void *', 'uint8_t', 'uint16_t', 'const char *'])
  const internAtomReply = xcb.func('xcb_intern_atom_reply', 'void *', ['void *', cookie, 'void *'])
  const getProp = xcb.func('xcb_get_property', cookie, [
    'void *', 'uint8_t', 'uint32_t', 'uint32_t', 'uint32_t', 'uint32_t', 'uint32_t',
  ])
  const getPropReply = xcb.func('xcb_get_property_reply', 'void *', ['void *', cookie, 'void *'])
  const propValue = xcb.func('void *xcb_get_property_value(void *)')
  const propLength = xcb.func('int xcb_get_property_value_length(void *)')
  const getGeometry = xcb.func('xcb_get_geometry', cookie, ['void *', 'uint32_t'])
  const getGeometryReply = xcb.func('xcb_get_geometry_reply', 'void *', ['void *', cookie, 'void *'])
  const translateCoords = xcb.func('xcb_translate_coordinates', cookie, [
    'void *', 'uint32_t', 'uint32_t', 'int16_t', 'int16_t',
  ])
  const translateCoordsReply = xcb.func('xcb_translate_coordinates_reply', 'void *', ['void *', cookie, 'void *'])
  const getAttrs = xcb.func('xcb_get_window_attributes', cookie, ['void *', 'uint32_t'])
  const getAttrsReply = xcb.func('xcb_get_window_attributes_reply', 'void *', ['void *', cookie, 'void *'])
  const queryTree = xcb.func('xcb_query_tree', cookie, ['void *', 'uint32_t'])
  const queryTreeReply = xcb.func('xcb_query_tree_reply', 'void *', ['void *', cookie, 'void *'])
  const queryTreeChildren = xcb.func('void *xcb_query_tree_children(void *)')
  const queryTreeChildrenLength = xcb.func('int xcb_query_tree_children_length(void *)')

  x11Reader = {
    enumerate(excludePid) {
      const display = openDisplay(null)
      if (!display) {
        return { ok: false, supported: true, platform: 'linux', sessionType: 'x11', reason: 'x11_display_unavailable', windows: [] }
      }
      try {
        const connection = getConnection(display)
        const root = defaultRoot(display)
        if (!connection || !root) {
          return { ok: false, supported: true, platform: 'linux', sessionType: 'x11', reason: 'x11_connection_failed', windows: [] }
        }
        const atomCache = new Map()
        const atom = (name) => {
          if (atomCache.has(name)) return atomCache.get(name)
          const rep = internAtomReply(connection, internAtom(connection, 0, Buffer.byteLength(name), name), null)
          if (!rep) {
            atomCache.set(name, 0)
            return 0
          }
          try {
            const id = koffi.decode(rep, 8, 'uint32_t')
            atomCache.set(name, id)
            return id
          } finally {
            koffi.free(rep)
          }
        }
        const readU32 = (winId, prop, type, max = 32) => {
          if (!prop || !winId) return []
          const rep = getPropReply(connection, getProp(connection, 0, winId, prop, type, 0, max), null)
          if (!rep) return []
          try {
            const len = propLength(rep)
            if (len < 4) return []
            return Array.from(koffi.decode(propValue(rep), 'uint32_t', Math.floor(len / 4)))
          } finally {
            koffi.free(rep)
          }
        }
        const readWmClass = (winId) => {
          const rep = getPropReply(connection, getProp(connection, 0, winId, X11_WM_CLASS, X11_STRING, 0, 256), null)
          if (!rep) return ''
          try {
            const len = propLength(rep)
            if (len <= 0) return ''
            const parts = Buffer.from(koffi.decode(propValue(rep), 'uint8_t', len)).toString('utf8').split('\0')
            return parts[1] || parts[0] || ''
          } finally {
            koffi.free(rep)
          }
        }
        const childrenOf = (id, limit = MAX_WINDOWS) => {
          const rep = queryTreeReply(connection, queryTree(connection, id), null)
          if (!rep) return id === root ? null : []
          try {
            const n = queryTreeChildrenLength(rep)
            if (id === root && n > limit) return null
            if (n <= 0) return []
            return Array.from(koffi.decode(queryTreeChildren(rep), 'uint32_t', Math.min(n, limit)))
          } finally {
            koffi.free(rep)
          }
        }
        const readAttrs = (id) => {
          const rep = getAttrsReply(connection, getAttrs(connection, id), null)
          if (!rep) return null
          try {
            return {
              viewable: koffi.decode(rep, 26, 'uint8_t') === 2,
              overrideRedirect: koffi.decode(rep, 27, 'uint8_t') !== 0,
            }
          } finally {
            koffi.free(rep)
          }
        }
        const readBounds = (id) => {
          const g = getGeometry(connection, id)
          const t = translateCoords(connection, id, root, 0, 0)
          const gRep = getGeometryReply(connection, g, null)
          const tRep = translateCoordsReply(connection, t, null)
          try {
            if (!gRep || !tRep || !koffi.decode(tRep, 1, 'uint8_t')) return null
            const [x, y] = koffi.decode(tRep, 12, 'int16_t', 2)
            const [width, height] = koffi.decode(gRep, 16, 'uint16_t', 2)
            return width > 0 && height > 0 ? { x, y, width, height } : null
          } finally {
            if (gRep) koffi.free(gRep)
            if (tRep) koffi.free(tRep)
          }
        }
        const pidAtom = atom('_NET_WM_PID')
        const stateAtom = atom('_NET_WM_STATE')
        const hiddenAtom = atom('_NET_WM_STATE_HIDDEN')
        const typeAtom = atom('_NET_WM_WINDOW_TYPE')
        const desktopAtom = atom('_NET_WM_WINDOW_TYPE_DESKTOP')
        const popupAtoms = new Set(
          [
            '_NET_WM_WINDOW_TYPE_POPUP_MENU',
            '_NET_WM_WINDOW_TYPE_DROPDOWN_MENU',
            '_NET_WM_WINDOW_TYPE_MENU',
            '_NET_WM_WINDOW_TYPE_TOOLTIP',
            '_NET_WM_WINDOW_TYPE_DIALOG',
            '_NET_WM_WINDOW_TYPE_UTILITY',
            '_NET_WM_WINDOW_TYPE_NOTIFICATION',
          ]
            .map(atom)
            .filter(Boolean),
        )
        const resolveClient = (frameId) => {
          const inspect = (id) => {
            const pid = readU32(id, pidAtom, X11_CARDINAL, 1)[0] || 0
            const wmClass = readWmClass(id)
            const transientFor = readU32(id, X11_WM_TRANSIENT_FOR, X11_WINDOW, 1)[0] || null
            return { pid, wmClass, transientFor }
          }
          const direct = inspect(frameId)
          if (direct.pid || direct.wmClass) return direct
          for (const child of childrenOf(frameId, 16) ?? []) {
            const info = inspect(child)
            if (info.pid || info.wmClass) return info
            for (const grand of childrenOf(child, 8) ?? []) {
              const gInfo = inspect(grand)
              if (gInfo.pid || gInfo.wmClass) return gInfo
            }
          }
          return direct
        }

        const rootChildren = childrenOf(root, MAX_WINDOWS)
        if (!rootChildren) {
          return { ok: false, supported: true, platform: 'linux', sessionType: 'x11', reason: 'x11_window_tree_truncated', windows: [] }
        }
        const exeCache = new Map()
        const readProcExe = (pid) => {
          if (!pid) return ''
          if (exeCache.has(pid)) return exeCache.get(pid)
          let exe = ''
          try {
            exe = readlinkSync(`/proc/${pid}/exe`)
          } catch {
            exe = ''
          }
          exeCache.set(pid, exe)
          return exe
        }

        const windows = []
        for (let i = rootChildren.length - 1; i >= 0; i--) {
          const id = rootChildren[i]
          const attrs = readAttrs(id)
          if (!attrs) return { ok: false, supported: true, platform: 'linux', sessionType: 'x11', reason: 'x11_attrs_failed', windows: [] }
          if (!attrs.viewable) continue
          const states = readU32(id, stateAtom, X11_ATOM, 32)
          if (hiddenAtom && states.includes(hiddenAtom)) continue
          const types = readU32(id, typeAtom, X11_ATOM, 16)
          if (desktopAtom && types.includes(desktopAtom)) continue
          const bounds = readBounds(id)
          if (!bounds) continue
          const { pid, wmClass, transientFor } = resolveClient(id)
          if (excludePid != null && pid === excludePid) continue
          const exePath = readProcExe(pid)
          const isPopup = Boolean(attrs.overrideRedirect || transientFor || types.some((t) => popupAtoms.has(t)))
          const appId = normalizeAppId('linux', wmClass || exePath)
          const identityVerified = Boolean(appId)
          windows.push({
            id: `x11:${id}`,
            windowId: id,
            pid: pid > 0 ? pid : null,
            platform: 'linux',
            appId,
            wmClass,
            exePath,
            name: wmClass || basenameOfPath(exePath),
            bounds,
            coordSpace: 'physical',
            zIndex: windows.length,
            layer: isPopup ? 1 : 0,
            alpha: 1,
            opaque: !isPopup,
            ownerWindowId: transientFor,
            isPopup,
            systemChrome: false,
            identityVerified,
          })
        }
        return { ok: true, supported: true, platform: 'linux', sessionType: 'x11', windows }
      } finally {
        closeDisplay(display)
      }
    },
  }
  return x11Reader
}

export function enumerateVisibleWindows({
  platform = process.platform,
  env = process.env,
  sessionType = null,
  excludePid = process.pid,
} = {}) {
  const cap = getPrivacyPlatformCapabilities({ platform, env, sessionType })
  if (!cap.supported) {
    return {
      ok: false,
      supported: false,
      platform: cap.platform,
      sessionType: cap.sessionType,
      reason: cap.reason,
      windows: [],
    }
  }
  try {
    if (platform === 'darwin') return getMacReader().enumerate(excludePid)
    if (platform === 'win32') return getWinReader().enumerate(excludePid)
    if (platform === 'linux') return getX11Reader().enumerate(excludePid)
    return { ok: false, supported: false, platform, sessionType: null, reason: 'unsupported_platform', windows: [] }
  } catch {
    return {
      ok: false,
      supported: cap.supported,
      platform: cap.platform,
      sessionType: cap.sessionType,
      reason: 'window_enumeration_failed',
      windows: [],
    }
  }
}

export function windowBoundsToDisplayDip(win, display, { displays = null, dipToScreenPoint = null } = {}) {
  if (!win || !validRect(win.bounds) || !validRect(display?.bounds)) {
    return { ok: false, reason: 'invalid_window_or_display_bounds', rect: null }
  }
  const coordSpace = win.coordSpace ?? (win.platform === 'darwin' ? 'dip' : 'physical')
  if (coordSpace === 'dip') {
    return { ok: true, rect: { ...win.bounds } }
  }
  const scaleFactor = Number.isFinite(display.scaleFactor) && display.scaleFactor > 0 ? display.scaleFactor : 1
  let origin = display.physicalOrigin ?? null
  if (!origin && Array.isArray(displays)) {
    const matched = displays.find((d) => d && d.id != null && d.id === display.id)
    if (matched?.physicalOrigin) origin = matched.physicalOrigin
  }
  if (!origin && typeof dipToScreenPoint === 'function') {
    try {
      const pt = dipToScreenPoint({ x: display.bounds.x, y: display.bounds.y })
      if (pt && Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
        origin = { x: Math.round(pt.x), y: Math.round(pt.y) }
      }
    } catch {
      origin = null
    }
  }
  if (!origin) {
    if (display.bounds.x === 0 && display.bounds.y === 0) {
      origin = { x: 0, y: 0 }
    } else {
      return { ok: false, reason: 'display_origin_unverified', rect: null }
    }
  }
  const projected = projectWindowBounds(win.bounds, { bounds: display.bounds, scaleFactor }, origin)
  return validRect(projected)
    ? { ok: true, rect: projected }
    : { ok: false, reason: 'invalid_projected_bounds', rect: null }
}

// Match an Electron desktopCapturer window source (window:<nativeId>:0) to an OS window snapshot.
export function resolveWindowSourceIdentity(source, windows, { platform = process.platform } = {}) {
  const parsed = parseWindowSourceId(source?.id)
  if (!parsed || !Array.isArray(windows)) {
    return {
      verified: false,
      reason: 'window_identity_unverified',
      window: null,
      identity: {
        platform,
        appId: '',
        pid: null,
        windowId: parsed?.nativeId ?? null,
        name: '',
        identityVerified: false,
      },
    }
  }
  const matches = windows.filter(
    (w) => w && w.windowId != null && String(w.windowId) === parsed.nativeId,
  )
  if (matches.length !== 1) {
    return {
      verified: false,
      reason: matches.length > 1 ? 'window_identity_ambiguous' : 'window_identity_unverified',
      window: null,
      identity: {
        platform,
        appId: '',
        pid: null,
        windowId: parsed.nativeId,
        name: '',
        identityVerified: false,
      },
    }
  }
  const win = matches[0]
  return {
    verified: win.identityVerified !== false,
    reason: win.identityVerified !== false ? 'verified' : 'window_identity_unverified',
    window: win,
    identity: {
      platform: win.platform ?? platform,
      appId: win.appId || '',
      ...(win.bundleId ? { bundleId: win.bundleId } : {}),
      ...(win.exePath ? { exePath: win.exePath } : {}),
      ...(win.wmClass ? { wmClass: win.wmClass } : {}),
      pid: win.pid ?? null,
      windowId: win.windowId,
      name: win.name || '',
      ownerWindowId: win.ownerWindowId ?? null,
      isPopup: Boolean(win.isPopup),
      identityVerified: win.identityVerified !== false,
    },
  }
}
