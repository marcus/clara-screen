// Which input method an act uses. Accessibility first, then window-targeted events, and foreground only when the
// caller asks for it: `auto` returns needs_foreground rather than escalating itself.
import Foundation

public enum ActOp: String, CaseIterable {
  case press, action, click, drag, scroll, type, keys, setValue = "set_value", focus
  /// Pointer and keyboard input, which a window in front of the target can take instead; not accessibility writes.
  public var isInput: Bool { [.click, .press, .keys, .type, .drag, .scroll].contains(self) }
}
public enum InputMethod: String { case auto, ax, event, foreground, hid }
public enum Button: String { case left, right }
public enum ScrollUnit: String { case line, pixel }

public struct ActRequest {
  public var op: ActOp
  public var window: UInt32
  public var lease: String?
  public var target: Target?
  public var to: Target?
  public var waypoints: [Target] = []
  public var button: Button = .left
  public var count = 1
  public var mods: [Modifier] = []
  public var text: String?
  public var confirm = false
  /// The caller allows a click on a ref to write keyboard focus into an app that is behind others and to send the
  /// control's key there (the ladder's second way, Runner.climb). The write can bring the app forward for a moment,
  /// and the key goes wherever that app has its keyboard. Without it that way is left out as `not_in_front`.
  public var borrowFocus = false
  public var keys: [Keys.Combo] = []
  /// What the caller asks last, right before a key combination of a `keys` act goes out: before the press of its
  /// menu item, once the item is found, and before its key events. It throws to hold the act, and nothing of that
  /// combination was sent. No request sets it: the clipboard's Copy asks there whether the clipboard is still the
  /// one it saved (Clipboard.copy in the app), since an act can take seconds to get to its press and a copy the
  /// person makes in that time would be taken for the selection.
  public var beforeSend: (() throws -> Void)?
  public var action: String?
  public var dx: Double = 0, dy: Double = 0
  public var unit: ScrollUnit = .line
  public var method: InputMethod = .auto
  /// The caller expects a privacy prompt. Check the live bundle before acting.
  public var consent = false
  var plainClick: Bool { (op == .press || op == .click) && button == .left && count == 1 && mods.isEmpty }
  public var generation: Int?
  public var expectedFacts: JSON?
  public var settle: Double = 0.2
  /// Whether the target may be system chrome (the Dock, the menu bar). False keeps the act to app windows.
  public var systemChrome = true
  /// Whether the act may put its text on the pasteboard to paste it. A `type` or a `set_value` does that on its own
  /// for some text and some fields, and the pasteboard is the person's. False (`paste: false`) is a caller whose
  /// policy does not allow the clipboard: the text then goes by keys wherever it would have been pasted, and the
  /// reply says that a paste was held back (`paste_withheld`). hello says `act_no_paste` for a helper that reads it.
  public var paste = true

  public static let maxText = 10_000
  static let textTooLong = "text is at most \(maxText) characters in one act, for set_value as for type; send a longer text in parts, each a type of its own"
  static let focusNeedsTarget = "focus needs target, or method foreground to bring the window forward"
  static let borrowNeedsAPlainClick = "borrow_focus goes with a plain click or press: the left button, once, with no modifier. It allows keyboard focus and the key that stands in for that press, and a right click, a double click or a click with a modifier has no such key"
  public init(op: ActOp, window: UInt32) { self.op = op; self.window = window }

  public static func parse(_ r: Request) throws -> ActRequest {
    guard let opName = r.string("act"), let op = ActOp(rawValue: opName) else {
      throw ScreenError(.badRequest, "act needs act: one of \(ActOp.allCases.map(\.rawValue).joined(separator: ", "))")
    }
    guard let w = r.windowID("window") else { throw ScreenError(.badRequest, "act needs window, a window number") }
    var a = ActRequest(op: op, window: w)
    a.lease = r.string("lease")
    a.target = Target.parse(r.raw["target"])
    a.to = Target.parse(r.raw["to"])
    // drag: `path` is a list of {ref} or {point}, released at its last entry; `to` and `waypoints` are accepted too.
    if let path = r.raw["path"] as? [Any] {
      let ts = path.compactMap(Target.parse)
      guard ts.count == path.count, !ts.isEmpty else { throw ScreenError(.badRequest, "path is a list of {ref} or {point}") }
      a.waypoints = Array(ts.dropLast()); a.to = ts.last
    } else {
      a.waypoints = (r.raw["waypoints"] as? [Any])?.compactMap { Target.parse($0) ?? parsePoint($0).map(Target.point) } ?? []
    }
    if let b = r.string("button") { guard let v = Button(rawValue: b) else { throw ScreenError(.badRequest, "button is left or right") }; a.button = v }
    // A number sent where one belongs, or a refusal: a boolean or a string never stands in for one.
    for k in ["count", "generation", "dx", "dy", "settle_ms"] where r.raw[k] != nil && r.double(k) == nil {
      throw ScreenError(.badRequest, "\(k) is a finite number")
    }
    if let c = r.int("count") { guard (1...3).contains(c) else { throw ScreenError(.badRequest, "count is 1 to 3") }; a.count = c }
    a.mods = try (r.strings("mods") ?? []).map { s in
      guard let m = Modifier.parse(s) else { throw ScreenError(.badRequest, "unknown modifier \(s)") }
      return m
    }
    a.text = r.string("text")
    if r.raw["confirm"] != nil { a.confirm = try r.require(r.bool("confirm"), "boolean confirm") }
    if r.raw["borrow_focus"] != nil { a.borrowFocus = try r.require(r.bool("borrow_focus"), "boolean borrow_focus") }
    if r.raw["keys"] != nil { a.keys = try Keys.parseSequence(r.raw["keys"]) }
    else if op == .keys, let key = a.text {
      // One key name in `text` with `mods`, as core sends it.
      let c = try Keys.parseCombo(key == "+" ? "plus" : key)
      var mods = c.mods
      for m in a.mods where !mods.contains(m) { mods.append(m) }
      a.keys = [Keys.Combo(mods: mods, keyCode: c.keyCode, char: c.char)]
    }
    a.action = r.string("name")
    a.dx = r.double("dx") ?? 0; a.dy = r.double("dy") ?? 0
    guard a.dx.isFinite, a.dy.isFinite, abs(a.dx) <= 10_000, abs(a.dy) <= 10_000 else { throw ScreenError(.badRequest, "dx and dy are at most 10000") }
    // The limit is on the text of any act, set_value's too, so the way on for a longer text is parts, each typed.
    if let t = a.text, t.count > Self.maxText { throw ScreenError(.badRequest, Self.textTooLong) }
    if let u = r.string("unit") { guard let v = ScrollUnit(rawValue: u) else { throw ScreenError(.badRequest, "unit is line or pixel") }; a.unit = v }
    if let m = r.string("method") { guard let v = InputMethod(rawValue: m) else { throw ScreenError(.badRequest, "method is auto, ax, event, foreground or hid") }; a.method = v }
    a.consent = try r.flag("consent", default: false)
    a.generation = r.int("generation")
    if r.raw["expected_facts"] != nil {
      a.expectedFacts = try r.require(r.object("expected_facts"), "target facts")
    }
    a.systemChrome = try r.systemChrome()
    // Anything but a boolean is refused: a value that cannot be read must not pass for "may paste".
    a.paste = try r.flag("paste", default: true)
    if let s = r.double("settle_ms") {
      guard s >= 0 else { throw ScreenError(.badRequest, "settle_ms is 0 or more") }
      a.settle = min(2, s / 1000)
    }
    try a.validate()
    return a
  }

  func validate() throws {
    func need(_ ok: Bool, _ msg: String) throws { if !ok { throw ScreenError(.badRequest, msg) } }
    switch op {
    case .press: try need(target != nil, "press needs target")
    case .focus: try need(target != nil || method == .foreground, Self.focusNeedsTarget)
    case .action:
      try need(target != nil && action != nil, "action needs target {ref} and name")
      if action.flatMap(Semantic.parse) == .choose { _ = try OptionFlow.wanted(text) }
    case .setValue: try need(target != nil && text != nil, "set_value needs target and text")
    case .click, .scroll: try need(target != nil, "\(op.rawValue) needs target")
    case .drag: try need(target != nil && to != nil, "drag needs target and to")
    case .type: try need(text != nil, "type needs text")
    case .keys: try need(!keys.isEmpty, "keys needs keys")
    }
    if case .point = target, [.action, .setValue, .focus].contains(op) { throw ScreenError(.badRequest, "\(op.rawValue) needs an element ref, not a point") }
    if method == .hid { try need(plainClick, "method hid needs a single left click or press without modifiers") }
    if confirm {
      guard op == .type || op == .setValue, case .ref = target else { throw ScreenError(.badRequest, "confirm needs type or set_value on an element ref") }
    }
    if borrowFocus {
      // The one place that asks for it is the key way of a click on a ref. Method event sends a pointer event and
      // method foreground has the front already, so neither has anything to borrow.
      guard op == .click || op == .press, case .ref = target, method == .auto || method == .ax else {
        throw ScreenError(.badRequest, "borrow_focus goes with a click or press on an element ref, under method auto or ax")
      }
      // The key it allows stands in for a plain press. A click with the right button, a second click or a modifier
      // held goes as it always has, by no ladder (Runner.webClick), so there the word would allow nothing.
      guard button == .left, count == 1, mods.isEmpty else { throw ScreenError(.badRequest, Self.borrowNeedsAPlainClick) }
    }
    if op == .scroll, dx == 0, dy == 0 { throw ScreenError(.badRequest, "scroll needs dx or dy") }
  }
}

/// What the runner will do. `pickThenEvents`: try the accessibility element under a point, then events.
public enum Plan: Equatable {
  case axPress, axShowMenu, axAction, axSetValue, axFocus, axInsertText, axCancelMenu
  case pickThenEvents, events, focusThenEvents, foreground
  /// A plain left click on a ref inside web content: the runner walks ClickLadder's rungs instead of one method.
  case webClick
}

public enum Methods {
  public static func choose(_ a: ActRequest, actions: [String]) throws -> Plan {
    let isRef: Bool = { if case .ref = a.target { return true }; return false }()
    let isPoint: Bool = { if case .point = a.target { return true }; return false }()
    switch a.op {
    case .action: return .axAction
    case .setValue: return .axSetValue
    case .focus:
      // Without a target it brings the whole window forward, which only the foreground method may do.
      if a.target == nil {
        guard a.method == .foreground else { throw ScreenError(.badRequest, ActRequest.focusNeedsTarget) }
        return .foreground
      }
      return .axFocus
    case .press, .click:
      if a.method == .foreground { return .foreground }
      let plainLeft = a.button == .left && a.count == 1 && a.mods.isEmpty
      let plainRight = a.button == .right && a.count == 1 && a.mods.isEmpty
      if a.method == .event || a.method == .hid { return .events }
      // A right click is a window-targeted right-click event unless method ax asks for AXShowMenu: in TextEdit
      // AXShowMenu opened a modal context menu that stole focus, while the event works in the background.
      if isRef {
        if plainLeft || a.op == .press, actions.contains("AXPress") { return .axPress }
        if plainRight, a.method == .ax, actions.contains("AXShowMenu") { return .axShowMenu }
        if a.method == .ax { throw ScreenError(.failed, "the element has no accessibility action for this click", extra: ["reason": "unsupported_action"]) }
        return .events
      }
      if isPoint, plainLeft || (plainRight && a.method == .ax) { return .pickThenEvents }
      if a.method == .ax {
        throw ScreenError(.failed, "no accessibility form for this click; use a ref or method auto", retryable: false, extra: ["reason": "unsupported_action"])
      }
      return .events
    case .drag:
      if a.method == .foreground { return .foreground }
      // Phase 0: background drags never dragged in any app (press and release arrive, moves do not).
      if a.method == .event { return .events }
      throw ScreenError(.needsForeground, "drags only work in the foreground; retry with method foreground")
    case .scroll:
      if a.method == .foreground { return .foreground }
      if a.method == .ax { throw ScreenError(.badRequest, "scroll has no accessibility form") }
      return .events
    case .type:
      if a.method == .foreground { return .foreground }
      if a.method == .ax {
        guard isRef else { throw ScreenError(.badRequest, "method ax types into a ref") }
        return .axInsertText
      }
      return isRef ? .focusThenEvents : .events
    case .keys:
      if a.method == .foreground { return .foreground }
      if a.method == .ax { throw ScreenError(.badRequest, "keys have no accessibility form") }
      return isRef ? .focusThenEvents : .events
    }
  }
}

/// Before-and-after comparison of small captures, for point clicks a view may have swallowed.
public enum Effect: String {
  case changed, noEffect = "no_effect", unknown

  /// The side, in pixels, of the colour capture around a clicked point, and its length as RGB bytes.
  public static let rgbRegionSide = 48
  public static let rgbRegionBytes = rgbRegionSide * rgbRegionSide * 3

  /// Changed when more than `fraction` of pixels moved by more than `delta` levels. Sizes must match.
  public static func differs(_ a: [UInt8], _ b: [UInt8], delta: Int = 24, fraction: Double = 0.002) -> Bool? {
    guard !a.isEmpty, a.count == b.count else { return nil }
    var n = 0
    for i in a.indices where abs(Int(a[i]) - Int(b[i])) > delta { n += 1 }
    return Double(n) / Double(a.count) > fraction
  }

  /// The same for RGB bytes, three to a pixel: a pixel moved when any channel did by more than `delta`. A thin
  /// coloured outline (a selected cell's 1 pt border) changes hue far more than brightness, which grayscale averages
  /// away. Sizes must match and hold whole pixels.
  public static func differsRGB(_ a: [UInt8], _ b: [UInt8], delta: Int = 16, fraction: Double = 0.002) -> Bool? {
    guard !a.isEmpty, a.count == b.count, a.count % 3 == 0 else { return nil }
    var n = 0
    for i in stride(from: 0, to: a.count, by: 3)
    where max(abs(Int(a[i]) - Int(b[i])), abs(Int(a[i + 1]) - Int(b[i + 1])), abs(Int(a[i + 2]) - Int(b[i + 2]))) > delta { n += 1 }
    return Double(n) / Double(a.count / 3) > fraction
  }
}

/// Window frames use display points throughout, including displays above or left of the main display.
public enum FrameWrite: Equatable {
  case position(CGPoint), size(CGSize)
}

extension Request {
  func requestedFrame(from before: CGRect, displays: DisplayMap, cocoaVisibleFrames: [UInt32: CGRect] = [:]) throws -> CGRect {
    let fields = ["x", "y", "width", "height", "display"]
    guard fields.contains(where: { raw[$0] != nil }) else {
      throw ScreenError(.badRequest, "window_frame needs x, y, width, height or display")
    }
    for k in fields.dropLast() where raw[k] != nil {
      guard let n = double(k), abs(n) <= Double(Int32.max), (k == "x" || k == "y" || n > 0) else {
        throw ScreenError(.badRequest, "\(k) must be in display points, with positive dimensions")
      }
    }
    // AX places windows on whole points. Use the same target for writes and readback.
    var frame = CGRect(x: double("x")?.rounded() ?? before.minX, y: double("y")?.rounded() ?? before.minY,
                       width: double("width").map { max(1, $0.rounded()) } ?? before.width,
                       height: double("height").map { max(1, $0.rounded()) } ?? before.height)
    let explicit = raw["display"] != nil
    let display: Display
    if explicit {
      let selected: Display?
      switch string("display") {
      case "main": selected = displays.main
      case "secondary": selected = displays.displays.first { !$0.main }
      default: selected = windowID("display").flatMap(displays.display(id:))
      }
      guard let selected else { throw ScreenError(.badRequest, "display must be main, secondary or an active numeric display id") }
      display = selected
    } else {
      guard let containing = displays.displays.first(where: { $0.frame.contains(frame.origin) }) else { return frame }
      display = containing
    }
    var bounds = display.frame
    if let visible = cocoaVisibleFrames[display.id] {
      // The main-display y flip is its own inverse, including for screens above the main one.
      let usable = displays.cocoa(visible).intersection(bounds)
      if !usable.isEmpty { bounds = usable }
    }
    // A move alone must not resize a window. Keep the title bar accessible even if it is larger than the display.
    if explicit {
      let x = raw["x"] == nil ? (bounds.midX - frame.width / 2).rounded() : frame.minX
      let y = raw["y"] == nil ? (bounds.midY - frame.height / 2).rounded() : frame.minY
      frame.origin.x = max(bounds.minX, min(x, bounds.maxX - frame.width))
      frame.origin.y = max(bounds.minY, min(y, bounds.maxY - frame.height))
    } else if raw["y"] != nil {
      // Without --display, honor explicit global coordinates (including cross-display spans) and only clear the menu bar.
      frame.origin.y = max(bounds.minY, frame.minY)
    }
    return frame
  }
}
