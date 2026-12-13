// Adapted from C01 Personal.swift. Local key events go directly to this window.
import Cocoa
import IOKit

let root = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
let source = root.appendingPathComponent(CommandLine.arguments[2])
let preview = source.pathExtension == "pdf"
let name = preview ? "Preview" : "TextEdit"
let bundle = "com.apple." + name
let workspace = NSWorkspace.shared
let prior = workspace.frontmostApplication
let supervisor = getppid()
let origin = NSEvent.mouseLocation
let started = ProcessInfo.processInfo.systemUptime
let hid = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("IOHIDSystem"))
var owned: NSRunningApplication?
var ended = false
var armed = false

func record(_ kind: String, _ value: Any = true) {
    let data = try! JSONSerialization.data(withJSONObject: [
        "kind": kind, "t": Date().timeIntervalSince1970, "value": value
    ])
    FileHandle.standardOutput.write(data + Data("\n".utf8))
}

func finish(_ reason: String, restore: Bool) -> Never {
    ended = true
    armed = false
    if reason != "done" { record("abort", reason) }
    if let target = owned, !target.isTerminated {
        _ = target.forceTerminate()
        for _ in 0..<50 where !target.isTerminated {
            RunLoop.current.run(until: Date().addingTimeInterval(0.02))
        }
    }
    if restore, let prior, !prior.isTerminated, workspace.frontmostApplication?.processIdentifier == getpid() {
        _ = prior.activate(options: [])
        for _ in 0..<50 where !prior.isActive {
            RunLoop.current.run(until: Date().addingTimeInterval(0.02))
        }
    }
    let clean = owned?.isTerminated ?? true
    let restored = prior?.isActive == true
    record("cleanup", ["terminated": clean, "restored": restored])
    exit(reason == "done" && clean && restored ? 0 : 2)
}

func safe() {
    guard let idle = IORegistryEntryCreateCFProperty(hid, "HIDIdleTime" as CFString, nil, 0)?
        .takeRetainedValue() as? NSNumber, idle.doubleValue > 60e9 else { finish("activity", restore: false) }
    guard NSEvent.mouseLocation == origin else { finish("pointer", restore: false) }
    guard let session = CGSessionCopyCurrentDictionary() as? [String: Any],
          session["CGSSessionScreenIsLocked"] as? Bool != true,
          session["kCGSSessionOnConsoleKey"] as? Bool == true else { finish("session", restore: false) }
    guard getppid() == supervisor, ProcessInfo.processInfo.systemUptime - started < 24 else {
        finish("deadline", restore: true)
    }
}

final class Sentinel: NSObject, NSApplicationDelegate {
    let field = NSTextField()
    var window: NSWindow!
    var sent = ""
    var last = ProcessInfo.processInfo.systemUptime
    var startedTyping = false

    func tick() {
        if ended { return }
        safe()
        let now = ProcessInfo.processInfo.systemUptime
        if armed && now - last > 0.35 { finish("heartbeat", restore: true) }
        last = now
        if FileManager.default.fileExists(atPath: root.appendingPathComponent("close").path) {
            if owned != nil { finish("done", restore: true) }
        }
        guard let target = owned else { return }
        if target.isTerminated { finish("targetExit", restore: true) }
        let front = workspace.frontmostApplication?.processIdentifier == getpid()
        guard front, NSApp.isActive, window.isKeyWindow,
              let editor = field.currentEditor(), editor === window.firstResponder else {
            if armed { finish("focus", restore: false) }
            return
        }
        if !armed {
            armed = true
            record("ready", ["pid": Int(getpid()), "window": window.windowNumber,
                             "target": Int(target.processIdentifier)])
        }
        record("pulse")
        guard editor.string == sent else { finish("input", restore: false) }
        if !FileManager.default.fileExists(atPath: root.appendingPathComponent("run").path) {
            if startedTyping { record("exact", sent.count); startedTyping = false }
            return
        }
        startedTyping = true
        let i = sent.count % 4
        let c = ["a","s","d","f"][i]
        let e = NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [],
            timestamp: now, windowNumber: window.windowNumber, context: nil,
            characters: c, charactersIgnoringModifiers: c, isARepeat: false, keyCode: UInt16(i))!
        sent += c
        window.sendEvent(e)
        guard editor.string == sent else { finish("input", restore: false) }
        record("key", sent.count)
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        safe()
        guard prior?.isActive == true,
              NSRunningApplication.runningApplications(withBundleIdentifier: bundle).isEmpty
        else { finish("preexisting", restore: false) }
        let config = NSWorkspace.OpenConfiguration()
        config.createsNewApplicationInstance = true
        config.activates = false
        config.addsToRecentItems = false
        config.promptsUserIfNeeded = false
        config.arguments = ["-ApplePersistenceIgnoreState", "YES"]
        let url = URL(fileURLWithPath: "/System/Applications/" + name + ".app")
        let launch = Date()
        workspace.open([source], withApplicationAt: url, configuration: config) { target, error in
            DispatchQueue.main.async {
                guard let target, error == nil, target.bundleIdentifier == bundle,
                      target.bundleURL?.resolvingSymlinksInPath().path == url.resolvingSymlinksInPath().path,
                      let date = target.launchDate, date >= launch.addingTimeInterval(-1)
                else { finish("launch", restore: false) }
                owned = target
                safe()
                NSApp.setActivationPolicy(.regular)
                self.window = NSWindow(contentRect: NSRect(x: 160, y: 180, width: 420, height: 100),
                                       styleMask: [.titled], backing: .buffered, defer: false)
                self.field.frame = NSRect(x: 10, y: 30, width: 395, height: 28)
                self.window.contentView?.addSubview(self.field)
                self.window.makeKeyAndOrderFront(nil)
                NSApp.activate(ignoringOtherApps: true)
                self.window.makeFirstResponder(self.field)
            }
        }
        NSEvent.addLocalMonitorForEvents(matching: [.keyDown,.leftMouseDown,.rightMouseDown,.scrollWheel]) { _ in
            finish("unexpectedInput", restore: false)
        }
        for event in [NSApplication.didResignActiveNotification, NSWindow.didResignKeyNotification] {
            NotificationCenter.default.addObserver(forName: event, object: nil, queue: nil) { _ in
                if armed { finish("focus", restore: false) }
            }
        }
        workspace.notificationCenter.addObserver(forName: NSWorkspace.didActivateApplicationNotification,
                                                   object: nil, queue: nil) { n in
            if armed && (n.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication)?.processIdentifier != getpid() {
                finish("front", restore: false)
            }
        }
        // Increase sampling for short scoped AX calls. Still require an exact
        // local key inside every measured call, including the shortest.
        let interval = CommandLine.arguments.last == "structured" ? 0.006 : 0.012
        RunLoop.main.add(Timer(timeInterval: interval, repeats: true) { _ in self.tick() }, forMode: .common)
    }
}

safe()
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let delegate = Sentinel()
app.delegate = delegate
app.run()
