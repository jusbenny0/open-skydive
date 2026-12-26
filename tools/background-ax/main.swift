import AppKit
import ApplicationServices

// Both roles run the same binary. Only the foreground role issues AX requests.
let app = NSApplication.shared
let args = CommandLine.arguments
let target = args.count == 3 && args[1] == "--target"
let scenario = args.last!
let validScenarios = ["cooperative", "toggle", "activate", "stop", "unknown", "duplicate", "window-replaced"]
guard args.count == 3, target || args[1] == "--run", validScenarios.contains(scenario) else {
    print("Usage: probe --run \(validScenarios.joined(separator: "|"))")
    exit(2)
}
if !target && !AXIsProcessTrusted() {
    print("Accessibility permission unavailable. No action dispatched.")
    exit(2)
}

@_silgen_name("_AXUIElementGetWindow")
func axGetWindow(_ element: AXUIElement, _ windowId: UnsafeMutablePointer<CGWindowID>) -> AXError

app.setActivationPolicy(.regular)
func makeWindow(title: String, xOffset: CGFloat) -> NSWindow {
    let w = NSWindow(
        contentRect: NSRect(x: 0, y: 0, width: 320, height: 150),
        styleMask: [.titled],
        backing: .buffered,
        defer: false
    )
    w.title = title
    w.center()
    w.setFrameOrigin(NSPoint(x: w.frame.minX + xOffset, y: w.frame.minY))
    return w
}

var window = makeWindow(title: target ? "AX probe — target" : "AX probe — typing", xOffset: target ? 170 : -170)
var field = NSTextField(frame: NSRect(x: 20, y: 105, width: 280, height: 26))
window.contentView!.addSubview(field)
let buttonTitle = "Increment probe counter"
let checkboxTitle = "Enable probe sync"
let duplicateTitle = "Duplicate probe control"
var count = 0
var checkboxState = 0
var events: [String] = []
var recording = false
let parentPID = getppid()
var observers: [NSObjectProtocol] = []

func attachObservers(_ win: NSWindow, _ fld: NSTextField) {
    for o in observers { NotificationCenter.default.removeObserver(o) }
    observers.removeAll()
    func observe(_ name: Notification.Name, _ object: AnyObject, _ label: String) {
        let token = NotificationCenter.default.addObserver(forName: name, object: object, queue: .main) { _ in
            if recording { events.append(label) }
        }
        observers.append(token)
    }
    observe(NSApplication.didBecomeActiveNotification, app, "active")
    observe(NSApplication.didResignActiveNotification, app, "inactive")
    observe(NSWindow.didBecomeKeyNotification, win, "key")
    observe(NSWindow.didResignKeyNotification, win, "resigned")
    observe(NSControl.textDidEndEditingNotification, fld, "editing-ended")
}
attachObservers(window, field)

class TargetActions: NSObject {
    @objc func increment() {
        count += 1
        if scenario == "activate" {
            app.activate(ignoringOtherApps: true)
            window.makeKeyAndOrderFront(nil)
        }
    }
    @objc func toggled(_ sender: NSButton) {
        checkboxState = sender.state == .on ? 1 : 0
        count += 1
    }
}
let actions = TargetActions()

func populateTargetWindow(_ win: NSWindow, _ fld: NSTextField) {
    let button = NSButton(title: buttonTitle, target: actions, action: #selector(TargetActions.increment))
    button.frame = NSRect(x: 20, y: 62, width: 280, height: 32)
    button.setAccessibilityIdentifier("probe.increment.button")
    win.contentView!.addSubview(button)

    if scenario == "duplicate" {
        let dup1 = NSButton(checkboxWithTitle: duplicateTitle, target: actions, action: #selector(TargetActions.toggled(_:)))
        dup1.frame = NSRect(x: 20, y: 20, width: 135, height: 26)
        win.contentView!.addSubview(dup1)
        let dup2 = NSButton(checkboxWithTitle: duplicateTitle, target: actions, action: #selector(TargetActions.toggled(_:)))
        dup2.frame = NSRect(x: 165, y: 20, width: 135, height: 26)
        win.contentView!.addSubview(dup2)
    } else {
        let cb = NSButton(checkboxWithTitle: checkboxTitle, target: actions, action: #selector(TargetActions.toggled(_:)))
        cb.frame = NSRect(x: 20, y: 20, width: 280, height: 26)
        cb.state = .off
        cb.setAccessibilityIdentifier("probe.sync.checkbox")
        win.contentView!.addSubview(cb)
    }
    attachObservers(win, fld)
    win.orderFrontRegardless()
}

func startTarget() {
    populateTargetWindow(window, field)
    // Return focus only after actually becoming key. The final snapshot alone should look clean.
    _ = NotificationCenter.default.addObserver(forName: NSWindow.didBecomeKeyNotification,
                                               object: window, queue: .main) { _ in
        if scenario == "activate" && count > 0 {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.12) {
                NSRunningApplication(processIdentifier: parentPID)?.activate(options: [])
            }
        }
    }
    DispatchQueue.global().async {
        while let command = readLine() {
            DispatchQueue.main.async {
                if command == "arm" {
                    recording = true
                    print("ready \(count) \(window.windowNumber)")
                } else if command == "replace" {
                    let oldWin = window
                    let origin = oldWin.frame.origin
                    oldWin.orderOut(nil)
                    oldWin.close()
                    let newWin = makeWindow(title: "AX probe — target", xOffset: 170)
                    newWin.setFrameOrigin(origin)
                    let newField = NSTextField(frame: NSRect(x: 20, y: 105, width: 280, height: 26))
                    newWin.contentView!.addSubview(newField)
                    window = newWin
                    field = newField
                    populateTargetWindow(newWin, newField)
                    print("replaced \(newWin.windowNumber)")
                } else if command == "verify" {
                    if scenario != "unknown" { print("observed \(count) \(checkboxState)") }
                } else if command == "audit" {
                    print("\(count) \(field.stringValue.isEmpty) \(events.joined(separator: ","))")
                    exit(0)
                }
                fflush(stdout)
            }
        }
        exit(2)
    }
}

func attribute(_ element: AXUIElement, _ key: String) -> CFTypeRef? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, key as CFString, &value) == .success else { return nil }
    return value
}

func windowIdOf(_ element: AXUIElement) -> CGWindowID? {
    var wid: CGWindowID = 0
    return axGetWindow(element, &wid) == .success && wid > 0 ? wid : nil
}

func findControls(_ element: AXUIElement, role: String, title: String, depth: Int = 0) -> [AXUIElement] {
    var found: [AXUIElement] = []
    if attribute(element, kAXRoleAttribute) as? String == role,
       attribute(element, kAXTitleAttribute) as? String == title {
        found.append(element)
    }
    if depth < 4, let children = attribute(element, kAXChildrenAttribute) as? [AXUIElement] {
        for child in children {
            found.append(contentsOf: findControls(child, role: role, title: title, depth: depth + 1))
        }
    }
    return found
}

let child = Process(), commands = Pipe(), replies = Pipe()
func send(_ command: String) {
    commands.fileHandleForWriting.write(Data((command + "\n").utf8))
}

func fail(_ message: String) -> Never {
    print("\(scenario) FAIL \(message)")
    if child.isRunning { child.terminate() }
    exit(1)
}

func focused() -> Bool {
    app.isActive && window.isKeyWindow && field.currentEditor() != nil &&
        window.firstResponder === field.currentEditor() &&
        NSWorkspace.shared.frontmostApplication?.processIdentifier == getpid()
}

func typeLocal(_ character: String, code: UInt16) {
    guard focused() else { events.append("typing-skipped"); return }
    for kind in [NSEvent.EventType.keyDown, .keyUp] {
        let event = NSEvent.keyEvent(with: kind, location: .zero, modifierFlags: [],
            timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
            context: nil, characters: character, charactersIgnoringModifiers: character,
            isARepeat: false, keyCode: code)!
        app.sendEvent(event)
    }
}

var attempts = 0
var result: AXError?
var moved = false
var sampling: Timer?
var targetAppElem: AXUIElement?
var targetWindowElem: AXUIElement?
var pinnedWindowId: CGWindowID = 0
var control: AXUIElement?
var cancelled = false
var outcome: String?
var reason = ""
var verificationTimedOut = false
var origin = NSPoint.zero

func finish(_ decision: String, why: String) {
    guard outcome == nil else { return }
    outcome = decision
    reason = why
    typeLocal("c", code: 8)
    send("audit")
}

func dispatchOnce() {
    guard !cancelled else { finish("stopped", why: "stopped-before-dispatch"); return }
    guard focused(), events.isEmpty, !moved, let targetAppElem, let targetWindowElem else { fail("preflight failed") }

    // Re-verify unique window identity by CGWindowID right before dispatch.
    let liveWindows = (attribute(targetAppElem, kAXWindowsAttribute) as? [AXUIElement]) ?? []
    let matchingWindows = liveWindows.filter { windowIdOf($0) == pinnedWindowId }
    if matchingWindows.count != 1 || windowIdOf(targetWindowElem) != pinnedWindowId {
        finish("failed", why: "window-replaced")
        return
    }

    // Re-verify unique control identity before dispatch.
    let wantedRole = (scenario == "toggle" || scenario == "duplicate") ? kAXCheckBoxRole : kAXButtonRole
    let wantedTitle = scenario == "duplicate" ? duplicateTitle : (scenario == "toggle" ? checkboxTitle : buttonTitle)
    let matches = findControls(matchingWindows[0], role: wantedRole, title: wantedTitle)
    if matches.count > 1 {
        finish("failed", why: "ambiguous-control")
        return
    }
    guard matches.count == 1 else {
        finish("failed", why: "control-not-found")
        return
    }
    let ctrl = matches[0]
    control = ctrl

    attempts += 1
    DispatchQueue.global().async {
        let status = AXUIElementPerformAction(ctrl, kAXPressAction as CFString)
        DispatchQueue.main.async { result = status }
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) { typeLocal("b", code: 11) }
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.8) {
        if scenario == "toggle" {
            let val = (attribute(ctrl, kAXValueAttribute) as? NSNumber)?.intValue
            finish(val == 1 && result == .success ? "verified" : "unknown",
                   why: val == 1 && result == .success ? "effect-observed" : "verification-unconfirmed")
            return
        }
        send("verify")
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) {
            guard outcome == nil else { return }
            verificationTimedOut = true
            finish("unknown", why: "verification-timeout")
        }
    }
}

func exercise() {
    guard focused() else { fail("foreground setup failed") }
    origin = NSEvent.mouseLocation
    recording = true
    sampling = Timer.scheduledTimer(withTimeInterval: 0.01, repeats: true) { _ in
        if NSEvent.mouseLocation != origin { moved = true }
        if !focused() && !events.contains("focus-lost") { events.append("focus-lost") }
    }
    typeLocal("a", code: 0)
    guard field.stringValue == "a" else { fail("initial typing failed") }
    if scenario == "stop" {
        cancelled = true
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) { dispatchOnce() }
    } else if scenario == "window-replaced" {
        send("replace")
    } else {
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) { dispatchOnce() }
    }
}

func evaluate(_ line: String) {
    if NSEvent.mouseLocation != origin { moved = true }
    sampling?.invalidate()
    recording = false
    let parts = line.split(separator: " ", omittingEmptySubsequences: false)
    guard parts.count == 3, let delta = Int(parts[0]) else { fail("invalid audit") }
    let targetEmpty = parts[1] == "true"
    let targetEvents = parts[2].split(separator: ",")
    let noDispatch = ["stop", "duplicate", "window-replaced"].contains(scenario)
    let expectedText = (noDispatch || events.contains("typing-skipped")) ? "ac" : "abc"
    let matches = field.stringValue == expectedText
    let clean = events.isEmpty && targetEvents.isEmpty
    let detected = events.contains("resigned") && events.contains("key") &&
        targetEvents.contains("key") && targetEvents.contains("resigned")
    let validFocus = scenario == "activate" ? detected : clean
    let isolationPreserved = clean && focused() && matches && targetEmpty && !moved
    let isolationLabel = isolationPreserved ? "preserved" : "lost"
    let expectedOutcome: String = {
        switch scenario {
        case "stop": return "stopped"
        case "unknown": return "unknown"
        case "duplicate", "window-replaced": return "failed"
        default: return "verified"
        }
    }()
    let expectedReason: String = {
        switch scenario {
        case "stop": return "stopped-before-dispatch"
        case "unknown": return "verification-timeout"
        case "duplicate": return "ambiguous-control"
        case "window-replaced": return "window-replaced"
        default: return "effect-observed"
        }
    }()
    let expectedAttempts = noDispatch ? 0 : 1
    let ok = validFocus && focused() && matches && targetEmpty && !moved &&
        attempts == expectedAttempts && delta == expectedAttempts &&
        (noDispatch || result == .success) &&
        verificationTimedOut == (scenario == "unknown") &&
        outcome == expectedOutcome && reason == expectedReason &&
        (scenario == "activate" ? !isolationPreserved : isolationPreserved)
    print("\(scenario) \(ok ? "PASS" : "FAIL") dispatched=\(attempts > 0) attempts=\(attempts) AX=\(result?.rawValue.description ?? "none")",
          "delta=\(delta) outcome=\(outcome ?? "missing") isolation=\(isolationLabel) reason=\(reason)",
          "timedOut=\(verificationTimedOut) foregroundEvents=\(events) targetEvents=\(targetEvents)",
          "finalFocus=\(focused()) foreground=\(matches ? expectedText : "mismatch") targetEmpty=\(targetEmpty) pointerMoved=\(moved)")
    exit(ok ? 0 : 1)
}

func prepare(_ root: AXUIElement) {
    targetAppElem = root
    if let windows = attribute(root, kAXWindowsAttribute) as? [AXUIElement], windows.count == 1,
       let wid = windowIdOf(windows[0]) {
        targetWindowElem = windows[0]
        pinnedWindowId = wid
        app.activate(ignoringOtherApps: true)
        window.makeKeyAndOrderFront(nil)
        window.makeFirstResponder(field)
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) { send("arm") }
    } else {
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) { prepare(root) }
    }
}

func startForeground() {
    child.executableURL = Bundle.main.executableURL!
    child.arguments = ["--target", scenario]
    child.standardInput = commands
    child.standardOutput = replies
    do { try child.run() } catch { fail(error.localizedDescription) }
    DispatchQueue.global().async {
        var buffer = Data()
        while true {
            let chunk = replies.fileHandleForReading.availableData
            if chunk.isEmpty { break }
            buffer.append(chunk)
            while let end = buffer.firstIndex(of: 10) {
                let line = String(decoding: buffer[..<end], as: UTF8.self)
                buffer.removeSubrange(...end)
                DispatchQueue.main.async {
                    if line.hasPrefix("ready 0 ") { exercise() }
                    else if line.hasPrefix("replaced ") {
                        DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) { dispatchOnce() }
                    } else if line.hasPrefix("observed ") {
                        let ok = line.hasPrefix("observed 1 ") && result == .success
                        finish(ok ? "verified" : "unknown", why: ok ? "effect-observed" : "verification-unconfirmed")
                    } else if outcome != nil { evaluate(line) }
                    else { fail("unexpected target state: \(line)") }
                }
            }
        }
        DispatchQueue.main.async { fail("target exited before audit") }
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + 10) { fail(attempts == 0 ? "setup timeout" : "unknown after dispatch, no retry") }
    prepare(AXUIElementCreateApplication(child.processIdentifier))
}

DispatchQueue.main.async { target ? startTarget() : startForeground() }
app.run()
