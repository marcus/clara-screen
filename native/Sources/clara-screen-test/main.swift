// Clara Screen Test: the proof target for screen control. Every event it receives goes to a JSONL log with whether
// the app was in front at the time, so a proof checks what actually arrived rather than what was sent.
//
//   clara-screen-test <log.jsonl> [--front] [--alert] [--open-panel]
//
// --alert opens an app-modal alert ("Modal check", OK and Later) a second after launch, at the modal-panel window
// layer, so a proof can check it is listed and named as blocked_by for input to the main window. --open-panel runs an
// Open panel instead, which AppKit shows from its openAndSavePanelService process.
//
// Layout (window points, top-left origin, 640 x 420 content):
//   "Alpha" and "Beta" buttons, a "Front only" button that logs whether the app was active, a "Front later" button
//   that activates the app 1 s after it is pressed (as DeviceHub did after its Closed press), a text field, a scroll
//   view, a slider, and a magenta canvas with no accessibility that refuses first mouse (left clicks reach it only
//   when the app is in front). The canvas colour is distinctive so a proof can find, or fail to find, the window in
//   a capture of the whole display.
import Cocoa

let args = Array(CommandLine.arguments.dropFirst())
let logPath = args.first { !$0.hasPrefix("--") } ?? NSHomeDirectory() + "/Library/Logs/clara-screen-test.jsonl"
let startFront = args.contains("--front")
let startAlert = args.contains("--alert")
let startOpenPanel = args.contains("--open-panel")
let logLock = NSLock()

func log(_ kind: String, _ detail: [String: Any] = [:]) {
  var d: [String: Any] = ["kind": kind, "t": Date().timeIntervalSince1970, "active": NSApp.isActive, "key": NSApp.keyWindow != nil]
  for (k, v) in detail { d[k] = v }
  guard let data = try? JSONSerialization.data(withJSONObject: d, options: [.sortedKeys]) else { return }
  logLock.withLock {
    let line = data + Data("\n".utf8)
    if let h = FileHandle(forWritingAtPath: logPath) { h.seekToEndOfFile(); h.write(line); try? h.close() }
    else { FileManager.default.createFile(atPath: logPath, contents: line) }
  }
}

final class Canvas: NSView {   // deliberately no accessibility, and refuses first mouse
  override var isFlipped: Bool { true }
  override var acceptsFirstResponder: Bool { true }
  override func acceptsFirstMouse(for event: NSEvent?) -> Bool { false }
  override func draw(_ r: NSRect) { NSColor(srgbRed: 1, green: 0, blue: 1, alpha: 1).setFill(); bounds.fill() }
  func p(_ e: NSEvent) -> [String: Any] { let q = convert(e.locationInWindow, from: nil); return ["x": Int(q.x), "y": Int(q.y)] }
  override func mouseDown(with e: NSEvent) { log("canvas_down", p(e)) }
  override func mouseUp(with e: NSEvent) { log("canvas_up", p(e)) }
  override func mouseDragged(with e: NSEvent) { log("canvas_drag", p(e)) }
  override func rightMouseDown(with e: NSEvent) { log("canvas_right", p(e)) }
  override func scrollWheel(with e: NSEvent) { log("canvas_scroll", ["dy": e.scrollingDeltaY]) }
  override func keyDown(with e: NSEvent) { log("canvas_key", ["chars": e.characters ?? ""]) }
  override func isAccessibilityElement() -> Bool { false }
}

final class Flipped: NSView { override var isFlipped: Bool { true } }

final class Delegate: NSObject, NSApplicationDelegate, NSTextFieldDelegate {
  var window: NSWindow!
  let field = NSTextField(frame: NSRect(x: 20, y: 100, width: 260, height: 24))
  let slider = NSSlider(value: 50, minValue: 0, maxValue: 100, target: nil, action: nil)

  func applicationDidFinishLaunching(_ n: Notification) {
    window = NSWindow(contentRect: NSRect(x: 200, y: 200, width: 640, height: 420),
      styleMask: [.titled, .closable, .resizable, .miniaturizable], backing: .buffered, defer: false)
    window.title = "Clara Screen Test"
    let v = Flipped(frame: NSRect(x: 0, y: 0, width: 640, height: 420))
    v.autoresizingMask = [.width, .height]
    window.contentView = v
    func button(_ title: String, _ x: CGFloat, _ sel: Selector) {
      let b = NSButton(title: title, target: self, action: sel)
      b.frame = NSRect(x: x, y: 20, width: 120, height: 32); v.addSubview(b)
    }
    button("Alpha", 20, #selector(alpha)); button("Beta", 150, #selector(beta)); button("Front only", 280, #selector(frontOnly))
    button("Front later", 410, #selector(frontLater))
    field.placeholderString = "type here"; field.delegate = self; field.setAccessibilityLabel("Entry"); v.addSubview(field)
    slider.frame = NSRect(x: 20, y: 60, width: 260, height: 24); slider.target = self; slider.action = #selector(slid)
    slider.setAccessibilityLabel("Level"); v.addSubview(slider)
    let scroll = NSScrollView(frame: NSRect(x: 20, y: 140, width: 260, height: 260))
    let doc = Flipped(frame: NSRect(x: 0, y: 0, width: 240, height: 2000))
    for i in 0..<40 {
      let l = NSTextField(labelWithString: "Row \(i)"); l.frame = NSRect(x: 8, y: CGFloat(i) * 48 + 8, width: 200, height: 20); doc.addSubview(l)
    }
    scroll.documentView = doc
    scroll.hasVerticalScroller = true; scroll.contentView.postsBoundsChangedNotifications = true
    NotificationCenter.default.addObserver(forName: NSView.boundsDidChangeNotification, object: scroll.contentView, queue: nil) { _ in
      log("scroll", ["y": Int(scroll.contentView.bounds.origin.y)]) }
    v.addSubview(scroll)
    v.addSubview(Canvas(frame: NSRect(x: 320, y: 70, width: 300, height: 330)))
    if startFront { window.makeKeyAndOrderFront(nil); NSApp.activate(ignoringOtherApps: true) }
    else { window.orderBack(nil) }   // start behind everything, never take focus on launch
    log("launch", ["window": window.windowNumber, "pid": Int(getpid())])
    NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .leftMouseUp, .rightMouseDown, .scrollWheel, .keyDown]) { e in
      log("nsevent", ["type": Int(e.type.rawValue), "win": e.windowNumber, "hasWindow": e.window != nil]); return e }
    NotificationCenter.default.addObserver(forName: NSApplication.didBecomeActiveNotification, object: nil, queue: nil) { _ in self.activations += 1; log("became_active") }
    NotificationCenter.default.addObserver(forName: NSApplication.didResignActiveNotification, object: nil, queue: nil) { _ in log("resigned_active") }
    if startAlert || startOpenPanel {
      DispatchQueue.main.asyncAfter(deadline: .now() + 1) { startAlert ? self.modalAlert() : self.openPanel() }
    }
  }
  func modalAlert() {
    let alert = NSAlert()
    alert.messageText = "Modal check"; alert.informativeText = "Input to the main window is blocked until this closes."
    alert.addButton(withTitle: "OK"); alert.addButton(withTitle: "Later")
    log("alert_shown")
    let r = alert.runModal()
    log("alert_closed", ["button": r == .alertFirstButtonReturn ? "OK" : "Later"])
  }
  func openPanel() {
    let panel = NSOpenPanel()
    panel.message = "Clara Screen Test open panel"
    log("open_panel_shown")
    let r = panel.runModal()
    log("open_panel_closed", ["ok": r == .OK, "count": panel.urls.count])
  }
  @objc func alpha() { log("alpha") }
  @objc func beta() { log("beta") }
  @objc func frontOnly() { log("front_only", ["acted": NSApp.isActive]) }
  var activations = 0
  @objc func frontLater() {
    log("front_later")
    DispatchQueue.main.asyncAfter(deadline: .now() + 1) {
      let before = self.activations
      self.window.makeKeyAndOrderFront(nil)
      NSApp.activate(ignoringOtherApps: true)
      // Cooperative activation may refuse a background app; Launch Services does not. Only once: if the helper has
      // already put focus back, coming forward again would be a second grab.
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) {
        var how = "activate"
        if self.activations == before, let id = Bundle.main.bundleIdentifier {
          how = "open"
          let p = Process(); p.executableURL = URL(fileURLWithPath: "/usr/bin/open"); p.arguments = ["-b", id]
          try? p.run(); p.waitUntilExit()
        }
        log("front_later_activated", ["how": how])
      }
    }
  }
  @objc func slid() { log("slider", ["value": Int(slider.doubleValue)]) }
  func controlTextDidChange(_ n: Notification) { log("text", ["value": field.stringValue]) }
  func applicationShouldTerminateAfterLastWindowClosed(_ a: NSApplication) -> Bool { true }
}

let app = NSApplication.shared
let d = Delegate(); app.delegate = d
app.setActivationPolicy(.regular)
app.run()
