// Adapted from native/proof/lab/document/Sentinel.swift for a private child process.
// Local key events go directly to this window.
import Cocoa
import WebKit
import IOKit

let root = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
let bundle = "org.clara.skerry.view"
let workspace = NSWorkspace.shared
let prior = workspace.frontmostApplication
let supervisor = getppid()
let origin = NSEvent.mouseLocation
let started = ProcessInfo.processInfo.systemUptime
let hid = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("IOHIDSystem"))
var owned: Process?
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
    if let target = owned, target.isRunning {
        target.terminate()
        for _ in 0..<50 where target.isRunning {
            RunLoop.current.run(until: Date().addingTimeInterval(0.02))
        }
    }
    if restore, let prior, !prior.isTerminated, workspace.frontmostApplication?.processIdentifier == getpid() {
        _ = prior.activate(options: [])
        for _ in 0..<50 where !prior.isActive {
            RunLoop.current.run(until: Date().addingTimeInterval(0.02))
        }
    }
    let clean = owned?.isRunning != true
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
    guard getppid() == supervisor, ProcessInfo.processInfo.systemUptime - started < 35 else {
        finish("deadline", restore: true)
    }
}

final class Sentinel: NSObject, NSApplicationDelegate {
    let field = NSTextField()
    var window: NSWindow!
    var sent = ""
    var last = ProcessInfo.processInfo.systemUptime
    var startedTyping = false

    func showWitness() {
        // View writes its first observation only after ordering its window.
        // Stay at normal level so a later raise can cover the witness.
        guard prior?.isActive == true else { finish("front", restore: false) }
        guard let bytes = try? Data(contentsOf: root.appendingPathComponent("observations")),
              bytes.contains(10) else { return }
        NSApp.setActivationPolicy(.regular)
        self.window = NSWindow(contentRect: NSRect(x: 160, y: 180, width: 420, height: 100),
                               styleMask: [.titled], backing: .buffered, defer: false)
        self.field.frame = NSRect(x: 10, y: 30, width: 395, height: 28)
        self.window.contentView?.addSubview(self.field)
        self.window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        self.window.makeFirstResponder(self.field)
    }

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
        if !target.isRunning { finish("targetExit", restore: true) }
        if window == nil {
            showWitness()
            return
        }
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
        let child = Process()
        child.executableURL = root.appendingPathComponent("View.app/Contents/MacOS/View")
        child.arguments = [root.path, CommandLine.arguments[2]]
        child.standardOutput = try! FileHandle(forWritingTo: root.appendingPathComponent("observations"))
        do { try child.run() } catch { finish("launch", restore: false) }
        owned = child
        safe()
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

final class View: NSObject, NSApplicationDelegate, WKNavigationDelegate {
    var window: NSWindow!
    var loaded = false
    var busy = false

    func applicationDidFinishLaunching(_ note: Notification) {
        safe()
        let frame = NSRect(x: 45, y: 95, width: 1060, height: 760)
        window = NSWindow(contentRect: frame, styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = "Skerry"
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        if #available(macOS 14, *) { config.preferences.inactiveSchedulingPolicy = .none }
        let page = WKWebView(frame: window.contentView!.bounds, configuration: config)
        window.contentView!.addSubview(page)
        page.navigationDelegate = self
        let site = root.deletingLastPathComponent().appendingPathComponent("site")
        var parts = URLComponents(url: site.appendingPathComponent("index.html"), resolvingAgainstBaseURL: false)!
        let route = try! String(contentsOf: root.appendingPathComponent("route"), encoding: .utf8)
        if !route.isEmpty { parts.fragment = String(route.dropFirst()) }
        page.loadFileURL(parts.url!, allowingReadAccessTo: site)
        window.orderFront(nil)
        record("window", window.windowNumber)
        RunLoop.main.add(Timer(timeInterval: 0.025, repeats: true) { _ in
            safe()
            if NSApp.isActive || self.window.isKeyWindow || self.window.attachedSheet != nil { exit(2) }
        }, forMode: .common)
    }

    func webView(_ page: WKWebView, didFinish navigation: WKNavigation!) {
        if loaded { exit(2) }
        loaded = true
        let observer = try! String(contentsOf: root.deletingLastPathComponent().appendingPathComponent("observe.js"),
                                   encoding: .utf8)
        RunLoop.main.add(Timer(timeInterval: 0.085, repeats: true) { _ in
            if self.busy { return }
            self.busy = true
            page.evaluateJavaScript(observer) { value, error in
                guard error == nil, let data = value as? String else { exit(2) }
                record("snapshot", data)
                self.busy = false
            }
        }, forMode: .common)
    }
}

// Outside leases only hidden cursor pairs may belong to the helper.
if CommandLine.arguments[1] == "inspect" {
    guard let pid = Int(CommandLine.arguments[2]), let front = prior?.processIdentifier,
          let rows = CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]
    else { exit(2) }
    var balance = 0
    for row in rows where row[kCGWindowOwnerPID as String] as? Int == pid {
        guard let box = row[kCGWindowBounds as String] as? [String: Any],
              let w = box["Width"] as? Int, let h = box["Height"] as? Int,
              row[kCGWindowLayer as String] as? Int == 1000, row[kCGWindowIsOnscreen as String] as? Bool != true
        else { exit(2) }
        if w == 26 && h == 28 { balance += 1 }
        else if (10...999).contains(w) && h == 22 { balance -= 1 }
        else { exit(2) }
    }
    guard balance == 0, front > 0 else { exit(2) }
    print(front)
    exit(0)
}

safe()
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let delegate: NSApplicationDelegate = Bundle.main.bundleIdentifier == bundle ? View() : Sentinel()
app.delegate = delegate
app.run()
