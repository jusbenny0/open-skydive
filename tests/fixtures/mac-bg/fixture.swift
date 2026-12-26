import AppKit
import Foundation

// Disposable AppKit fixture for testing desktop/mac-background.mjs on macOS.
// Usage: fixture --role foreground
//        fixture --role target --fg-pid <pid>
let app = NSApplication.shared
app.setActivationPolicy(.regular)

let args = CommandLine.arguments
func argValue(_ flag: String) -> String? {
    guard let idx = args.firstIndex(of: flag), idx + 1 < args.count else { return nil }
    return args[idx + 1]
}
let role = argValue("--role") ?? ""
guard role == "foreground" || role == "target" else {
    fputs("Usage: fixture --role foreground|target [--fg-pid <pid>]\n", stderr)
    exit(2)
}
let fgPid = Int32(argValue("--fg-pid") ?? "") ?? 0

func jsonLine(_ dict: [String: Any]) {
    if let data = try? JSONSerialization.data(withJSONObject: dict, options: []),
       let str = String(data: data, encoding: .utf8) {
        print(str)
        fflush(stdout)
    }
}

var recording = false
var events: [String] = []
var activeObservers: [NSObjectProtocol] = []

func attachObservers(window: NSWindow, field: NSTextField?) {
    for obs in activeObservers { NotificationCenter.default.removeObserver(obs) }
    activeObservers.removeAll()
    func add(_ name: Notification.Name, _ obj: AnyObject, _ label: String) {
        let token = NotificationCenter.default.addObserver(forName: name, object: obj, queue: .main) { _ in
            if recording { events.append(label) }
        }
        activeObservers.append(token)
    }
    add(NSApplication.didBecomeActiveNotification, app, "active")
    add(NSApplication.didResignActiveNotification, app, "inactive")
    add(NSWindow.didBecomeKeyNotification, window, "key")
    add(NSWindow.didResignKeyNotification, window, "resigned")
    if let field {
        add(NSControl.textDidEndEditingNotification, field, "editing-ended")
    }
}

// ---------- FOREGROUND ROLE ----------
func startForeground() {
    let window = NSWindow(
        contentRect: NSRect(x: 0, y: 0, width: 320, height: 110),
        styleMask: [.titled],
        backing: .buffered,
        defer: false
    )
    window.title = "MacBG Fixture — Typing"
    window.center()
    window.setFrameOrigin(NSPoint(x: window.frame.minX - 200, y: window.frame.minY))

    let field = NSTextField(frame: NSRect(x: 20, y: 42, width: 280, height: 28))
    field.setAccessibilityIdentifier("bg.typing.field")
    window.contentView!.addSubview(field)
    attachObservers(window: window, field: field)

    func isFocused() -> Bool {
        app.isActive && window.isKeyWindow && field.currentEditor() != nil &&
            window.firstResponder === field.currentEditor() &&
            NSWorkspace.shared.frontmostApplication?.processIdentifier == getpid()
    }

    func typeLocal(_ ch: String, code: UInt16) {
        guard isFocused() else {
            events.append("typing-skipped")
            return
        }
        for kind in [NSEvent.EventType.keyDown, .keyUp] {
            if let ev = NSEvent.keyEvent(
                with: kind, location: .zero, modifierFlags: [],
                timestamp: ProcessInfo.processInfo.systemUptime,
                windowNumber: window.windowNumber, context: nil,
                characters: ch, charactersIgnoringModifiers: ch,
                isARepeat: false, keyCode: code
            ) {
                app.sendEvent(ev)
            }
        }
    }

    app.activate(ignoringOtherApps: true)
    window.makeKeyAndOrderFront(nil)
    window.makeFirstResponder(field)

    DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) {
        jsonLine([
            "ready": true,
            "role": "foreground",
            "pid": getpid(),
            "windowId": window.windowNumber,
            "focused": isFocused(),
        ])
    }

    DispatchQueue.global().async {
        while let line = readLine() {
            let parts = line.split(separator: " ")
            guard let cmd = parts.first else { continue }
            DispatchQueue.main.async {
                switch cmd {
                case "arm":
                    events.removeAll()
                    field.stringValue = ""
                    window.makeFirstResponder(field)
                    recording = true
                    jsonLine(["armed": true, "focused": isFocused()])
                case "focus":
                    app.activate(ignoringOtherApps: true)
                    window.makeKeyAndOrderFront(nil)
                    window.makeFirstResponder(field)
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) {
                        jsonLine(["focused": isFocused()])
                    }
                case "type":
                    if parts.count >= 3, let code = UInt16(parts[2]) {
                        typeLocal(String(parts[1]), code: code)
                    }
                    jsonLine(["typed": true, "text": field.stringValue, "focused": isFocused()])
                case "audit":
                    recording = false
                    jsonLine([
                        "audit": true,
                        "pid": getpid(),
                        "text": field.stringValue,
                        "focused": isFocused(),
                        "events": events,
                    ])
                case "quit":
                    exit(0)
                default:
                    jsonLine(["error": "unknown-command"])
                }
            }
        }
        exit(0)
    }
}

// ---------- TARGET ROLE ----------
class TargetController: NSObject {
    var mode = "normal" // normal | steal-focus | withhold-verify
    var window: NSWindow!
    var checkbox: NSButton!
    var disclosure: NSButton!
    var button: NSButton!
    var counterLabel: NSTextField!
    var targetField: NSTextField!
    var pressCount = 0
    var duplicatePresses = 0
    var stealObserver: NSObjectProtocol?

    func buildWindow(origin: NSPoint?) -> NSWindow {
        let win = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 340, height: 230),
            styleMask: [.titled],
            backing: .buffered,
            defer: false
        )
        win.title = "MacBG Fixture — Target"
        if let origin {
            win.setFrameOrigin(origin)
        } else {
            win.center()
            win.setFrameOrigin(NSPoint(x: win.frame.minX + 200, y: win.frame.minY))
        }

        let cb = NSButton(checkboxWithTitle: "Enable background sync", target: self, action: #selector(onCheckbox))
        cb.frame = NSRect(x: 20, y: 185, width: 280, height: 24)
        cb.state = .off
        cb.setAccessibilityIdentifier("bg.sync.checkbox")
        win.contentView!.addSubview(cb)

        let disc = NSButton(frame: NSRect(x: 20, y: 152, width: 24, height: 24))
        disc.setButtonType(.pushOnPushOff)
        disc.bezelStyle = .disclosure
        disc.title = "Show details"
        disc.state = .off
        disc.setAccessibilityIdentifier("bg.details.disclosure")
        disc.setAccessibilityTitle("Show details")
        win.contentView!.addSubview(disc)

        let btn = NSButton(title: "Increment counter", target: self, action: #selector(onPress))
        btn.frame = NSRect(x: 20, y: 112, width: 170, height: 30)
        btn.setAccessibilityIdentifier("bg.increment.button")
        win.contentView!.addSubview(btn)

        let lbl = NSTextField(labelWithString: "count=\(pressCount)")
        lbl.frame = NSRect(x: 200, y: 117, width: 120, height: 22)
        lbl.setAccessibilityIdentifier("bg.counter.label")
        win.contentView!.addSubview(lbl)

        let dup1 = NSButton(checkboxWithTitle: "Duplicate option", target: self, action: #selector(onDuplicate))
        dup1.frame = NSRect(x: 20, y: 78, width: 140, height: 22)
        win.contentView!.addSubview(dup1)

        let dup2 = NSButton(checkboxWithTitle: "Duplicate option", target: self, action: #selector(onDuplicate))
        dup2.frame = NSRect(x: 170, y: 78, width: 140, height: 22)
        win.contentView!.addSubview(dup2)

        let tf = NSTextField(frame: NSRect(x: 20, y: 24, width: 300, height: 26))
        tf.setAccessibilityIdentifier("bg.target.field")
        win.contentView!.addSubview(tf)

        self.window = win
        self.checkbox = cb
        self.disclosure = disc
        self.button = btn
        self.counterLabel = lbl
        self.targetField = tf
        attachObservers(window: win, field: tf)

        if let stealObserver { NotificationCenter.default.removeObserver(stealObserver) }
        stealObserver = NotificationCenter.default.addObserver(
            forName: NSWindow.didBecomeKeyNotification,
            object: win,
            queue: .main
        ) { [weak self] _ in
            guard let self, self.mode == "steal-focus", fgPid > 0 else { return }
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.12) {
                NSRunningApplication(processIdentifier: fgPid)?.activate(options: [])
            }
        }

        win.orderFrontRegardless()
        return win
    }

    @objc func onCheckbox() {
        if mode == "steal-focus" {
            app.activate(ignoringOtherApps: true)
            window.makeKeyAndOrderFront(nil)
        }
    }

    @objc func onPress() {
        pressCount += 1
        if mode != "withhold-verify" {
            counterLabel.stringValue = "count=\(pressCount)"
        }
        if mode == "steal-focus" {
            app.activate(ignoringOtherApps: true)
            window.makeKeyAndOrderFront(nil)
        }
    }

    @objc func onDuplicate() {
        duplicatePresses += 1
    }

    func replaceWindow() {
        let oldOrigin = window.frame.origin
        let oldWin = window!
        oldWin.orderOut(nil)
        oldWin.close()
        _ = buildWindow(origin: oldOrigin)
    }

    func auditPayload() -> [String: Any] {
        [
            "audit": true,
            "pid": getpid(),
            "windowId": window.windowNumber,
            "checkbox": checkbox.state == .on ? 1 : 0,
            "disclosure": disclosure.state == .on ? 1 : 0,
            "pressCount": pressCount,
            "label": counterLabel.stringValue,
            "duplicatePresses": duplicatePresses,
            "targetTextEmpty": targetField.stringValue.isEmpty,
            "events": events,
        ]
    }
}

let controller = TargetController()

func startTarget() {
    let win = controller.buildWindow(origin: nil)
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) {
        jsonLine([
            "ready": true,
            "role": "target",
            "pid": getpid(),
            "windowId": win.windowNumber,
        ])
    }

    DispatchQueue.global().async {
        while let line = readLine() {
            let parts = line.split(separator: " ")
            guard let cmd = parts.first else { continue }
            DispatchQueue.main.async {
                switch cmd {
                case "arm":
                    events.removeAll()
                    recording = true
                    jsonLine(["armed": true, "windowId": controller.window.windowNumber])
                case "mode":
                    if parts.count >= 2 { controller.mode = String(parts[1]) }
                    jsonLine(["mode": controller.mode])
                case "reset-checkbox":
                    controller.checkbox.state = .off
                    jsonLine(["checkbox": 0])
                case "replace-window":
                    controller.replaceWindow()
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) {
                        jsonLine(["replaced": true, "windowId": controller.window.windowNumber])
                    }
                case "audit":
                    recording = false
                    jsonLine(controller.auditPayload())
                case "quit":
                    exit(0)
                default:
                    jsonLine(["error": "unknown-command"])
                }
            }
        }
        exit(0)
    }
}

DispatchQueue.main.async {
    if role == "foreground" { startForeground() }
    else { startTarget() }
}
app.run()
