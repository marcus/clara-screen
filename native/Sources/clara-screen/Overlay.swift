// What the user sees: each driving agent's cursor in its colour with a pill naming the action, an outline around each
// held window, a border round every display while the foreground lease is held, and a banner while stopped.
// The helper excludes its own app from captures, so agents never see any of it. Every overlay window also sets
// sharingType = .none, except that a person can have the cursors in their own recordings (PreferencesState.inRecordings).
import AppKit
import ScreenCore

func colour(_ hex: String) -> NSColor {
  var s = hex.trimmingCharacters(in: .whitespaces)
  if s.hasPrefix("#") { s.removeFirst() }
  guard s.count == 6, let v = UInt32(s, radix: 16) else { return .systemPink }
  return NSColor(srgbRed: CGFloat((v >> 16) & 0xff) / 255, green: CGFloat((v >> 8) & 0xff) / 255, blue: CGFloat(v & 0xff) / 255, alpha: 1)
}

private func panel(_ rect: NSRect, clickThrough: Bool, level: NSWindow.Level) -> NSPanel {
  let p = NSPanel(contentRect: rect, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
  p.isOpaque = false; p.backgroundColor = .clear; p.hasShadow = false
  p.ignoresMouseEvents = clickThrough
  // Known to the code that places the user's clicks, which runs off the main thread (Windows.clickedPid).
  if clickThrough { Windows.notePassThrough(p.windowNumber) }
  p.level = level
  p.sharingType = .none
  p.isReleasedWhenClosed = false
  p.hidesOnDeactivate = false
  p.becomesKeyOnlyIfNeeded = true
  p.collectionBehavior = [.canJoinAllSpaces, .stationary, .fullScreenAuxiliary, .ignoresCycle]
  return p
}

final class ArrowView: NSView {
  var fill: NSColor = .systemPink { didSet { needsDisplay = true } }
  override var isFlipped: Bool { true }
  override func draw(_ r: NSRect) {
    let p = NSBezierPath()
    p.move(to: NSPoint(x: 3, y: 2)); p.line(to: NSPoint(x: 3, y: 21)); p.line(to: NSPoint(x: 8, y: 16.5))
    p.line(to: NSPoint(x: 11.5, y: 24)); p.line(to: NSPoint(x: 14.5, y: 22.5)); p.line(to: NSPoint(x: 11, y: 15.5))
    p.line(to: NSPoint(x: 17.5, y: 15.5)); p.close()
    p.lineJoinStyle = .round
    NSColor.white.setStroke(); p.lineWidth = 2.5; p.stroke()
    fill.setFill(); p.fill()
  }
}

final class BorderView: NSView {
  var stroke: NSColor = .systemPink { didSet { needsDisplay = true } }
  var width: CGFloat = 3
  var radius: CGFloat = 10
  override func draw(_ r: NSRect) {
    let p = NSBezierPath(roundedRect: bounds.insetBy(dx: width / 2, dy: width / 2), xRadius: radius, yRadius: radius)
    stroke.withAlphaComponent(0.9).setStroke(); p.lineWidth = width; p.stroke()
  }
}

final class PillView: NSView {
  let text = NSTextField(labelWithString: "")
  let close: NSButton
  var onClose: () -> Void = {}
  var tint: NSColor = .systemPink { didSet { layer?.backgroundColor = tint.withAlphaComponent(0.92).cgColor } }
  override init(frame: NSRect) {
    close = NSButton(title: "✕", target: nil, action: nil)
    super.init(frame: frame)
    wantsLayer = true; layer?.cornerRadius = 11
    text.textColor = .white; text.font = .systemFont(ofSize: 12, weight: .medium); text.lineBreakMode = .byTruncatingTail
    close.isBordered = false; close.contentTintColor = .white; close.font = .systemFont(ofSize: 11, weight: .bold)
    close.attributedTitle = NSAttributedString(string: "✕", attributes: [.foregroundColor: NSColor.white, .font: NSFont.systemFont(ofSize: 11, weight: .bold)])
    close.target = self; close.action = #selector(closeTapped); close.toolTip = "Stop this agent"
    addSubview(text); addSubview(close)
  }
  required init?(coder: NSCoder) { nil }
  @objc func closeTapped() { onClose() }
  func set(_ s: String) -> NSSize {
    text.stringValue = s
    let w = min(360, ceil(text.intrinsicContentSize.width) + 40)
    text.frame = NSRect(x: 10, y: 3, width: w - 36, height: 16)
    close.frame = NSRect(x: w - 24, y: 2, width: 20, height: 18)
    return NSSize(width: w, height: 22)
  }
}

/// The foreground prompt: who is asking and why, with Allow once, Allow 60s and Deny. It sits in a non-activating
/// panel, so its buttons take a click without the helper becoming the active app or the panel taking the keyboard.
final class HandoffView: NSView {
  static let height: CGFloat = 38
  private let dot = NSView()
  private let text = NSTextField(labelWithString: "")
  private var buttons: [NSButton] = []
  var onDecision: (ForegroundDecision) -> Void = { _ in }

  init(message: String, tint: NSColor?, buttons titles: [String]) {
    super.init(frame: .zero)
    wantsLayer = true
    appearance = NSAppearance(named: .darkAqua)   // light buttons on the dark pill, whatever the system setting
    layer?.backgroundColor = NSColor.black.withAlphaComponent(0.86).cgColor
    layer?.cornerRadius = Self.height / 2
    text.stringValue = message
    text.textColor = .white; text.font = .systemFont(ofSize: 13, weight: .medium); text.lineBreakMode = .byTruncatingTail
    addSubview(text)
    var x: CGFloat = 16
    if let tint {
      dot.wantsLayer = true; dot.layer?.backgroundColor = tint.cgColor; dot.layer?.cornerRadius = 5
      dot.frame = NSRect(x: x, y: (Self.height - 10) / 2, width: 10, height: 10)
      addSubview(dot)
      x += 18
    }
    // The text gives way first: the buttons always fit.
    let made = titles.enumerated().map { i, title -> NSButton in
      let b = NSButton(title: title, target: self, action: #selector(tapped(_:)))
      b.bezelStyle = .rounded; b.controlSize = .regular; b.tag = i
      b.sizeToFit()
      return b
    }
    let buttonsWidth = made.reduce(CGFloat(0)) { $0 + $1.frame.width + 6 }
    let room = (NSScreen.main?.visibleFrame.width ?? 1200) - 80
    let textWidth = max(120, min(ceil(text.intrinsicContentSize.width) + 4, min(520, room - x - buttonsWidth - 26)))
    text.frame = NSRect(x: x, y: (Self.height - 17) / 2, width: textWidth, height: 17)
    x += textWidth + (made.isEmpty ? 0 : 12)
    for b in made {
      b.frame.origin = NSPoint(x: x, y: (Self.height - b.frame.height) / 2)
      addSubview(b)
      x += b.frame.width + 6
    }
    buttons = made
    frame = NSRect(x: 0, y: 0, width: x + (made.isEmpty ? 16 : 8), height: Self.height)
  }
  required init?(coder: NSCoder) { nil }

  @objc private func tapped(_ sender: NSButton) {
    switch sender.tag {
    case 0: onDecision(.allowOnce)
    case 1: onDecision(.allowTimed(60))
    default: onDecision(.deny)
    }
  }
}

final class Overlay {
  private var cursorVisible: Bool { UserDefaults.standard.object(forKey: PreferencesState.cursorVisible) as? Bool ?? true }
  private var lingerSeconds: TimeInterval {
    CursorPath.lingerSeconds(UserDefaults.standard.object(forKey: PreferencesState.cursorLingerSeconds) as? Double)
  }
  private var outlinesVisible: Bool { UserDefaults.standard.object(forKey: PreferencesState.windowOutlinesVisible) as? Bool ?? true }
  private var cursorSharing: NSWindow.SharingType { UserDefaults.standard.bool(forKey: PreferencesState.inRecordings) ? .readOnly : .none }
  private typealias Preferences = (cursorVisible: Bool, lingerSeconds: TimeInterval, outlinesVisible: Bool, cursorSharing: NSWindow.SharingType)
  private var preferences: Preferences { (cursorVisible, lingerSeconds, outlinesVisible, cursorSharing) }
  private var lastPreferences: Preferences?
  private var isStopped = false
  private var preferencesObserver: NSObjectProtocol?

  init() {
    // A parked cursor can outlive its lease. Compare subsequent changes on the main queue.
    lastPreferences = preferences
    preferencesObserver = NotificationCenter.default.addObserver(
      forName: UserDefaults.didChangeNotification, object: UserDefaults.standard, queue: nil
    ) { [weak self] _ in self?.restack(ifPreferencesChanged: true) }
  }

  deinit {
    if let preferencesObserver { NotificationCenter.default.removeObserver(preferencesObserver) }
  }

  struct AgentViews { var cursor: NSPanel; var arrow: ArrowView; var pill: NSPanel; var pillView: PillView; var at: CGPoint; var token = 0
    /// When the cursor was last shown for an action; nil until it has a position worth remembering.
    var lastActiveAt: Date?
    var name = ""
    var activity = CursorActivity()
    var transition: DispatchWorkItem?

    mutating func begin(_ agent: Agent, label: String?) {
      transition?.cancel(); transition = nil
      lastActiveAt = Date()
      activity.begin()
      name = agent.name
      setPill(label.map { "\(agent.name): \($0)" } ?? agent.name)
    }

    func setPill(_ text: String) {
      let size = pillView.set(text)
      pill.setContentSize(size); pillView.frame.size = size
    }
  }
  private var agents: [String: AgentViews] = [:]
  private var outlines: [String: (panel: NSPanel, view: BorderView, window: UInt32)] = [:]
  private var fgBorders: [NSPanel] = []
  private var banner: NSPanel?
  /// The foreground prompt while it is up, with its frame in global points (top-left origin) for the input tap.
  private var prompt: (panel: NSPanel, frame: CGRect, token: Int)?
  private var toast: (panel: NSPanel, token: Int)?
  private var handoffSeq = 0
  var onStopAgent: (String) -> Void = { _ in }
  var onRearm: () -> Void = {}

  private func displays() -> DisplayMap { Displays.current() }

  private func views(for a: Agent) -> AgentViews {
    if let v = agents[a.id] {
      if !a.colour.isEmpty { v.arrow.fill = colour(a.colour); v.pillView.tint = colour(a.colour); agents[a.id] = v }
      return v
    }
    let c = panel(NSRect(x: 0, y: 0, width: 26, height: 28), clickThrough: true, level: .screenSaver)
    let arrow = ArrowView(frame: NSRect(x: 0, y: 0, width: 26, height: 28))
    arrow.fill = colour(a.colour); c.contentView = arrow
    let p = panel(NSRect(x: 0, y: 0, width: 200, height: 22), clickThrough: false, level: .screenSaver)
    let pv = PillView(frame: NSRect(x: 0, y: 0, width: 200, height: 22)); pv.tint = colour(a.colour)
    let id = a.id
    pv.onClose = { [weak self] in self?.onStopAgent(id) }
    p.contentView = pv
    c.sharingType = cursorSharing; p.sharingType = cursorSharing
    let v = AgentViews(cursor: c, arrow: arrow, pill: p, pillView: pv, at: .zero)
    agents[a.id] = v
    return v
  }

  private func place(_ v: AgentViews, at g: CGPoint) {
    let map = displays()
    let tip = map.cocoa(g)
    v.cursor.setFrameOrigin(NSPoint(x: tip.x - 3, y: tip.y - 28 + 2))
    v.pill.setFrameOrigin(Self.pillOrigin(tip: tip, size: v.pill.frame.size))
  }

  /// The pill below and right of the cursor, kept inside its screen's visible frame (clear of the menu bar and Dock),
  /// flipping to the cursor's left or above it at an edge. Follows vercel-labs/agent-desktop (Apache-2.0),
  /// cursor_overlay_display_bridge.m.
  static func pillOrigin(tip: NSPoint, size: NSSize) -> NSPoint {
    var o = NSPoint(x: tip.x + 16, y: tip.y - 28 - 14)
    let screen = NSScreen.screens.first { NSMouseInRect(tip, $0.frame, false) }
      ?? NSScreen.screens.min { hypot($0.frame.midX - tip.x, $0.frame.midY - tip.y) < hypot($1.frame.midX - tip.x, $1.frame.midY - tip.y) }
    guard let vf = screen?.visibleFrame, vf.width >= size.width, vf.height >= size.height else { return o }
    if o.x + size.width > vf.maxX { o.x = tip.x - 8 - size.width }
    if o.y < vf.minY { o.y = tip.y + 8 }
    o.x = min(max(o.x, vf.minX), vf.maxX - size.width)
    o.y = min(max(o.y, vf.minY), vf.maxY - size.height)
    return o
  }

  /// Reduce Motion: the cursor jumps instead of gliding.
  static var reduceMotion: Bool { NSWorkspace.shared.accessibilityDisplayShouldReduceMotion }

  private func plan(_ v: AgentViews, target: CGPoint?, window: WindowInfo) -> CursorPath.Move {
    CursorPath.plan(target: target, window: window.frame, last: v.lastActiveAt == nil ? nil : v.at,
                    age: v.lastActiveAt.map { Date().timeIntervalSince($0) }, visible: v.cursor.isVisible)
  }

  /// Shows the agent's cursor and pill for an action and returns how long the caller waits before acting. With a
  /// target the cursor glides there along a curve from where it last was; with none (typing, keys) it stays parked.
  /// CursorPath decides the start, so a cursor hidden between calls carries on from its last place.
  func glide(agent: Agent, window: WindowInfo, to target: CGPoint?, label: String) -> Double {
    onMain {
      guard cursorVisible, !isStopped else { dismiss(agent.id); return 0 }
      var v = views(for: agent)
      let move = plan(v, target: target, window: window)
      v.begin(agent, label: label)
      v.token += 1
      let token = v.token
      v.at = move.to
      agents[agent.id] = v
      if Self.reduceMotion || move.duration <= 0 {
        place(v, at: move.to)
        v.cursor.orderFrontRegardless(); v.pill.orderFrontRegardless()
        return 0
      }
      place(v, at: move.from)
      v.cursor.orderFrontRegardless(); v.pill.orderFrontRegardless()
      let start = Date()
      Timer.scheduledTimer(withTimeInterval: 1.0 / 60, repeats: true) { [weak self] t in
        guard let self, let cur = self.agents[agent.id], cur.token == token else { t.invalidate(); return }
        let k = min(1, Date().timeIntervalSince(start) / move.duration)
        self.place(cur, at: Glide.point(from: move.from, to: move.to, t: Glide.easeInOut(CGFloat(k))))
        if k >= 1 { t.invalidate() }
      }
      return move.duration
    }
  }

  func cursor(agent: Agent, window: WindowInfo?, label: String?, visible: Bool) {
    DispatchQueue.main.async { [self] in
      guard visible, cursorVisible, !isStopped else { dismiss(agent.id); return }
      var v = views(for: agent)
      if let window, !v.cursor.isVisible {
        v.token += 1   // ends a glide still running from before it was hidden
        v.at = plan(v, target: nil, window: window).to
      }
      v.begin(agent, label: label)
      agents[agent.id] = v
      place(v, at: v.at)
      v.cursor.orderFrontRegardless(); v.pill.orderFrontRegardless()
    }
  }

  /// A read never creates views. The pending transition checks the updated
  /// deadline when it fires, so high-rate pointer steps need no new timers.
  func touch(agent id: String) {
    DispatchQueue.main.async { [self] in
      guard var v = agents[id], v.cursor.isVisible else { return }
      guard cursorVisible else { dismiss(id); return }
      v.activity.touch(at: ProcessInfo.processInfo.systemUptime)
      v.lastActiveAt = Date()
      agents[id] = v
    }
  }

  func hide(agent id: String, linger: Bool = true) {
    if !linger && Thread.isMainThread { dismiss(id); return }
    DispatchQueue.main.async { [self] in
      guard linger, var v = agents[id], v.cursor.isVisible else { dismiss(id); return }
      v.activity.park(at: ProcessInfo.processInfo.systemUptime)
      agents[id] = v
      updateCursor(id)
    }
  }

  /// End any glide and pending transition, retaining only the remembered position.
  private func dismiss(_ id: String) {
    guard var v = agents[id] else { return }
    v.transition?.cancel(); v.transition = nil
    v.activity.stop(); v.token += 1
    agents[id] = v
    v.cursor.orderOut(nil); v.pill.orderOut(nil)
  }

  private func updateCursor(_ id: String) {
    guard var v = agents[id] else { return }
    guard cursorVisible else { dismiss(id); return }
    v.transition?.cancel()
    let previous = v.activity.phase
    let delay = v.activity.advance(at: ProcessInfo.processInfo.systemUptime, linger: lingerSeconds)
    if v.activity.phase == .hidden { dismiss(id); return }
    if previous != v.activity.phase {
      v.setPill(v.name)
      place(v, at: v.at)
    }
    if let delay {
      let work = DispatchWorkItem { [weak self] in self?.updateCursor(id) }
      v.transition = work
      DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
    }
    agents[id] = v
  }

  var visibleAgents: [String] { onMain { agents.filter { $0.value.cursor.isVisible }.map(\.key) } }

  // MARK: window outlines

  func outline(lease: String, agent: Agent, window: WindowInfo) {
    DispatchQueue.main.async { [self] in
      guard !isStopped else { return }
      let rect = displays().cocoa(window.frame.insetBy(dx: -4, dy: -4))
      var o = outlines[lease]
      if o == nil {
        let p = panel(rect, clickThrough: true, level: .normal)
        p.collectionBehavior = [.ignoresCycle, .transient]
        let v = BorderView(frame: NSRect(origin: .zero, size: rect.size)); v.autoresizingMask = [.width, .height]
        p.contentView = v
        o = (p, v, window.id)
      }
      guard let o else { return }
      o.view.stroke = colour(agent.colour)
      o.panel.setFrame(rect, display: true)
      if window.onscreen && outlinesVisible { o.panel.order(.above, relativeTo: Int(window.id)) } else { o.panel.orderOut(nil) }
      outlines[lease] = o
    }
  }

  /// Keep each outline directly above its window. Its window can change places without moving (the user clicks it, or
  /// macOS orders it front on a click), and an outline ordered once at lease time would end up hidden behind it.
  func restack(ifPreferencesChanged preferencesOnly: Bool = false) {
    DispatchQueue.main.async { [self] in
      // Defaults notifications include unrelated writes. Lease ticks still check window order.
      let current = preferences
      if preferencesOnly, let lastPreferences, current == lastPreferences { return }
      let lingerChanged = lastPreferences?.lingerSeconds != current.lingerSeconds
      lastPreferences = current
      for v in agents.values where v.cursor.sharingType != current.cursorSharing {
        v.cursor.sharingType = current.cursorSharing; v.pill.sharingType = current.cursorSharing
      }
      if !current.cursorVisible {
        for (id, v) in agents where v.cursor.isVisible { dismiss(id) }
      } else if lingerChanged {
        for (id, v) in agents where v.transition != nil { updateCursor(id) }
      }
      guard current.outlinesVisible else {
        for o in outlines.values where o.panel.isVisible { o.panel.orderOut(nil) }
        return
      }
      guard !outlines.isEmpty,
            let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { return }
      let order = list.compactMap { ($0[kCGWindowNumber as String] as? NSNumber)?.intValue }
      for o in outlines.values {
        // A window hidden, minimised or on another Space takes its outline with it, and gets it back on return.
        guard let ti = order.firstIndex(of: Int(o.window)) else { if o.panel.isVisible { o.panel.orderOut(nil) }; continue }
        if !o.panel.isVisible || order.firstIndex(of: o.panel.windowNumber) != ti - 1 { o.panel.order(.above, relativeTo: Int(o.window)) }
      }
    }
  }

  func removeOutline(lease: String) {
    DispatchQueue.main.async { [self] in outlines.removeValue(forKey: lease)?.panel.orderOut(nil) }
  }

  // MARK: foreground lease border and the stopped banner

  func foregroundBorder(_ agent: Agent?) {
    DispatchQueue.main.async { [self] in
      fgBorders.forEach { $0.orderOut(nil) }; fgBorders = []
      guard let agent else { return }
      let map = displays()
      for d in map.displays {
        let p = panel(map.cocoa(d.frame), clickThrough: true, level: .screenSaver)
        let v = BorderView(frame: NSRect(origin: .zero, size: d.frame.size)); v.width = 6; v.radius = 0; v.stroke = colour(agent.colour)
        p.contentView = v; p.orderFrontRegardless()
        fgBorders.append(p)
      }
    }
  }

  func stopped(_ on: Bool) {
    DispatchQueue.main.async { [self] in
      isStopped = on
      if !on { banner?.orderOut(nil); return }
      for id in agents.keys { dismiss(id) }
      outlines.values.forEach { $0.panel.orderOut(nil) }; outlines = [:]
      fgBorders.forEach { $0.orderOut(nil) }; fgBorders = []
      let map = displays()
      guard let main = map.main else { return }
      let w: CGFloat = 330, h: CGFloat = 30
      let rect = map.cocoa(CGRect(x: main.frame.midX - w / 2, y: main.frame.minY + 40, width: w, height: h))
      let p = banner ?? panel(rect, clickThrough: false, level: .screenSaver)
      let v = NSView(frame: NSRect(x: 0, y: 0, width: w, height: h)); v.wantsLayer = true
      v.layer?.backgroundColor = NSColor.black.withAlphaComponent(0.8).cgColor; v.layer?.cornerRadius = 15
      let t = NSTextField(labelWithString: "Screen control stopped"); t.textColor = .white; t.font = .systemFont(ofSize: 12, weight: .medium)
      t.frame = NSRect(x: 14, y: 7, width: 200, height: 16)
      let b = NSButton(title: "Re-arm", target: self, action: #selector(rearmTapped)); b.bezelStyle = .inline
      b.frame = NSRect(x: w - 80, y: 4, width: 70, height: 22)
      v.addSubview(t); v.addSubview(b)
      p.contentView = v; p.setFrame(rect, display: true); p.orderFrontRegardless()
      banner = p
    }
  }
  @objc private func rearmTapped() { onRearm() }

  // MARK: foreground handoff

  /// Top centre of the main display, just under the menu bar, in global points.
  private func handoffRect(_ size: NSSize, map: DisplayMap) -> CGRect? {
    guard let main = map.main else { return nil }
    return CGRect(x: main.frame.midX - size.width / 2, y: main.frame.minY + 40, width: size.width, height: size.height)
  }

  /// Asks the user whether the agent may take the foreground, and waits on the caller's thread for up to `timeout`
  /// seconds. The prompt is a non-activating panel ordered front without activation: the current app keeps
  /// the keyboard. The prompt closes on a button click or timeout.
  func requestForegroundApproval(agent: Agent, reason: String?, timeout: TimeInterval) -> ForegroundDecision {
    // The answer comes from the main thread, which cannot both show the prompt and wait for it.
    if Thread.isMainThread { return .timeout }
    let done = DispatchSemaphore(value: 0)
    let lock = NSLock()
    var answer: ForegroundDecision?
    var token = 0
    DispatchQueue.main.async { [self] in
      closeToast()
      handoffSeq += 1
      let mine = handoffSeq
      lock.withLock { token = mine }
      let message = "\(agent.name) wants foreground" + (reason.map { ": \($0)" } ?? "")
      let view = HandoffView(message: message, tint: agent.colour.isEmpty ? nil : colour(agent.colour), buttons: ["Allow once", "Allow 60s", "Deny"])
      let map = displays()
      guard let rect = handoffRect(view.frame.size, map: map) else { done.signal(); return }
      let p = panel(map.cocoa(rect), clickThrough: false, level: .screenSaver)
      p.hasShadow = true
      view.onDecision = { d in
        lock.withLock { if answer == nil { answer = d } }
        done.signal()
      }
      p.contentView = view
      prompt?.panel.orderOut(nil)
      prompt = (p, rect, mine)
      p.orderFrontRegardless()
    }
    _ = done.wait(timeout: .now() + max(0, timeout))
    let (decision, mine) = lock.withLock { () -> (ForegroundDecision, Int) in
      let d = answer ?? .timeout
      answer = d   // a click after time ran out changes nothing
      return (d, token)
    }
    DispatchQueue.main.async { [self] in
      // `mine` is 0 when time ran out before the prompt was ever shown; it shows and closes in the same turn then.
      if let p = prompt, mine == 0 || p.token == mine { p.panel.orderOut(nil); prompt = nil }
    }
    return decision
  }

  /// Whether a global point is on the foreground prompt. Main thread (the input tap's).
  func promptContains(_ p: CGPoint) -> Bool { prompt?.frame.contains(p) ?? false }

  /// A short click-through note where the prompt was, gone after 2.5 seconds: the agent is done and focus is back.
  func notifyForegroundDone(agent: Agent, reason: String?) {
    DispatchQueue.main.async { [self] in
      closeToast()
      handoffSeq += 1
      let mine = handoffSeq
      let view = HandoffView(message: "\(agent.name) finished. You have focus back.", tint: agent.colour.isEmpty ? nil : colour(agent.colour), buttons: [])
      let map = displays()
      guard let rect = handoffRect(view.frame.size, map: map) else { return }
      let p = panel(map.cocoa(rect), clickThrough: true, level: .screenSaver)
      p.contentView = view
      toast = (p, mine)
      // While the prompt is up for another request, the note would sit on top of it.
      if prompt == nil { p.orderFrontRegardless() }
      DispatchQueue.main.asyncAfter(deadline: .now() + 2.5) { [weak self] in
        guard let self, let t = self.toast, t.token == mine else { return }
        if Self.reduceMotion { self.closeToast(); return }
        NSAnimationContext.runAnimationGroup({ c in c.duration = 0.3; t.panel.animator().alphaValue = 0 }) { [weak self] in
          if self?.toast?.token == mine { self?.closeToast() }
        }
      }
    }
  }

  private func closeToast() { toast?.panel.orderOut(nil); toast = nil }
}
