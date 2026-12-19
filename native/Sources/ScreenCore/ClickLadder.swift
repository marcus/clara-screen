// A plain left click on a ref inside web content: which ways to try, in which order, and when to stop.
// One way is often not enough there: the text inside a link offers no press of its own, a menu button can take a
// press and stay closed, and a page in a background window can drop a pointer event. The rule for going on is
// about not doing a thing twice: a click goes out once unless what came back says that it did nothing. "Still
// reads closed" does not say that: a page can toggle and leave the attribute stale, answer late, or do something
// else altogether. So after a way that was delivered another one is sent only when nothing at all was seen to
// change for a second (the control, the keyboard focus, the app's windows and menus, the picture of the window),
// and one further way at most.
import CoreGraphics
import Foundation

public enum ClickLadder {
  /// One way of clicking. The raw value is the reply's name for it (`method_used`, `tried`).
  public enum Rung: String, Equatable, CaseIterable {
    /// AXPress on the element, or on the nearest pressable element above it.
    case press = "ax"
    /// Keyboard focus on the control, then the key that activates it.
    case focusKey = "ax_focus_key"
    /// A window-targeted pointer click at the element's middle.
    case pointer = "event"

    /// The rung in a sentence.
    public var words: String {
      switch self {
      case .press: "a press"
      case .focusKey: "focus plus its key"
      case .pointer: "a pointer event"
      }
    }
  }

  public struct Facts: Equatable {
    public var method: InputMethod
    /// The element offers AXPress, or an element just above it does (pressableAncestor).
    public var pressable: Bool
    /// A key activates the control once it has keyboard focus (activationKey).
    public var keyed: Bool
    public init(method: InputMethod = .auto, pressable: Bool = false, keyed: Bool = false) {
      self.method = method; self.pressable = pressable; self.keyed = keyed
    }
  }

  /// The ways to try, in order. Accessibility first: a press where one is offered, then focus plus the role's key.
  /// A pointer event comes last and never under method ax; method event is the pointer event alone. Empty when the
  /// method leaves nothing to try.
  public static func plan(_ f: Facts) -> [Rung] {
    switch f.method {
    case .foreground, .hid: return []
    case .event: return [.pointer]
    case .auto, .ax:
      var rungs: [Rung] = []
      if f.pressable { rungs.append(.press) }
      if f.keyed { rungs.append(.focusKey) }
      if f.method == .auto { rungs.append(.pointer) }
      return rungs
    }
  }

  /// Why a rung could not be tried. Nothing that activates the control was sent for it. The raw value is the reply's.
  public enum Skip: String, Equatable {
    /// The app is not in front, and keyboard focus is written into an app behind others only when the request
    /// allows it (`borrow_focus`): the write can bring it forward.
    case notInFront = "not_in_front"
    /// The control refused keyboard focus.
    case focusRefused = "focus_refused"
    /// Keyboard focus is not on the control itself: it stayed where it was, or a part of the control holds it.
    case focusElsewhere = "focus_elsewhere"
    /// The app did not answer where its keyboard focus is, so no focus was written and no key was sent: what is not
    /// known to be elsewhere is not known to be on the control either.
    case focusUnknown = "focus_unknown"
    /// Keyboard focus is in a password field.
    case secureFocus = "secure_focus"
    /// Keys would go to another window of the app.
    case notKeyWindow = "not_key_window"
    /// The element has no position in the window.
    case noPosition = "no_position"
    /// The element's middle is outside the window.
    case outsideWindow = "outside_window"
    /// The element is out of view: its middle is inside the window, and a scroll area above it does not show it.
    /// Said where the look under that place names nothing else (`secureField` and `covered` come first).
    case offscreen
    /// A password field is under the element's middle.
    case secureField = "secure_field"
    /// Another control is under the element's middle.
    case covered
    /// The element is in a page of a WebKit browser that is not in front, where AppKit drops background single
    /// left-clicks before WebKit sees them (WKWebView refuses first mouse).
    case firstMouse = "first_mouse"
  }

  /// What was seen after a rung that was delivered.
  public enum Seen: Equatable {
    /// The control says it is open now.
    case opened
    /// The control still says it is closed, and something else was seen to change: the rung took, or may have.
    /// Nothing more is sent.
    case changed([Basis])
    /// The control still says it is closed and took the keyboard focus, and nothing else was seen to change. Taking
    /// the focus is part of being pressed, so it does not show what the rung did. It is a change all the same:
    /// nothing more is sent.
    case focused
    /// The control still says it is closed, nothing else was seen to change, and the picture of the window could
    /// not be read. What cannot be read is not known to be the same, so nothing more is sent.
    case unread
    /// The control said it was closed and still says so, and nothing at all was seen to change: as far as
    /// anything shows, the rung did nothing.
    case nothing
    /// The control does not say whether it is open, so nothing is known either way.
    case unjudged
  }

  /// What changed besides the picture between the moment before a rung was sent and a look after it: the control's
  /// own value, selection or enabled state, the app's keyboard focus, the app's windows on screen, and the windows
  /// above the app layer. `above` names the last: a menu of the app's for this window, or some other panel or
  /// pop-up that came or went.
  public static func signs(state: Bool, focus: Bool, windows: Bool, above: Basis? = nil) -> [Basis] {
    (state ? [.state] : []) + (focus ? [.focus] : []) + (windows ? [.windows] : []) + (above.map { [$0] } ?? [])
  }

  /// One look at a control that said it was closed, or nil to look again. `expanded` is what it reads now: nil when
  /// it no longer says (gone, or replaced by what it opened). `changed` is what else changed since the rung was
  /// sent (signs), and `picture` what the window's picture says at this look, nil when none was taken. `onControl`
  /// is whether the keyboard focus that moved went to the control itself: that alone does not end the watch, since
  /// a control takes the focus before its page has answered, but it rules out that nothing changed. Only the last
  /// look can say that nothing changed, and only with a picture that reads the same.
  public static func look(expanded: Bool?, changed: [Basis], onControl: Bool = false, picture: Effect.Picture?, last: Bool) -> Seen? {
    switch expanded {
    case true?: return .opened
    case nil: return .unjudged
    case false?: break
    }
    var changed = changed
    if picture == .near { changed.append(.pixels) }
    if picture == .window { changed.append(.windowPixels) }
    let onlyTookFocus = onControl && changed == [.focus]
    if !changed.isEmpty, !onlyTookFocus { return .changed(changed) }
    guard last else { return nil }
    if onlyTookFocus { return .focused }
    return picture == .same ? .nothing : .unread
  }

  /// How long a control is watched after a rung before another one is sent: `looks` looks, `lookGap` apart, one
  /// second in all. A page that is busy answers a press late, and a rung sent on top of that answer does the thing
  /// twice. The watch ends at the first change, so only a rung that did nothing pays for all of it.
  public static let looks = 20
  public static let lookGap = 0.05
  /// The picture of the window costs a capture, so it is taken at every fourth look and at the last.
  public static let pictureEvery = 4
  public static func takesPicture(look: Int) -> Bool { look % pictureEvery == 0 || look >= looks }
  /// A delivery and one further rung at most, in one click.
  public static let deliveries = 2
  /// How far up an element is followed: to the page it sits in, or to a ref it may be part of.
  public static let depth = 64

  /// What one rung came to.
  public enum RungResult: Equatable {
    case skipped(Skip)
    /// Sent, and the app certainly did not take it (an AXPress the element does not support).
    case refused
    /// Sent, and it may have happened: an error after sending, or no answer in time. For the way that writes keyboard
    /// focus it is the write whose result could not be read: the app did not answer where its keyboard focus is after
    /// it, so the key was not sent, and the write may have been the click.
    case uncertain
    case delivered(Seen)

    /// The reply's word for it. A rung that was delivered is `opened`, `no_change` (nothing was seen to change) or
    /// plain `delivered` (something else changed, or nothing says).
    public var word: String {
      switch self {
      case .skipped(let why): why.rawValue
      case .refused: "refused"
      case .uncertain: "uncertain"
      case .delivered(.opened): "opened"
      case .delivered(.nothing): "no_change"
      case .delivered: "delivered"
      }
    }
    /// Whether the app took it. Nil where that is not known.
    public var delivered: Bool? {
      switch self {
      case .skipped, .refused: false
      case .uncertain: nil
      case .delivered: true
      }
    }
  }

  public struct Tried: Equatable {
    public var rung: Rung
    public var result: RungResult
    public init(_ rung: Rung, _ result: RungResult) { self.rung = rung; self.result = result }
    public var json: JSON {
      var j: JSON = ["method": rung.rawValue, "result": result.word]
      if let delivered = result.delivered { j["delivered"] = delivered }
      return j
    }
  }

  public enum End: Equatable {
    /// A rung was delivered and is not known to have missed: the click's answer is that rung's.
    case delivered(Rung, Seen)
    /// A rung may have acted. Nothing more is sent, and the verdict is uncertain.
    case uncertain(Rung)
    /// Every rung that may be sent was, the control still says it is closed, and nothing was seen to change after
    /// any of them. The rung is the last one that was delivered.
    case stillClosed(Rung)
    /// No rung could be sent, or the app refused each one outright: the click did nothing.
    case nothingSent
  }

  public struct Outcome: Equatable {
    public var end: End
    /// Every rung tried, in order, the last one included.
    public var tried: [Tried]
    public init(end: End, tried: [Tried]) { self.end = end; self.tried = tried }

    /// What was tried before the rung that answers, for a reply's `tried`; empty when the first rung answered.
    public var earlier: [Tried] {
      switch end {
      case .delivered, .uncertain: Array(tried.dropLast())
      case .stillClosed, .nothingSent: tried
      }
    }
    /// Whether the pointer event answered after an accessibility rung was tried first: the reply's `fallback`.
    public var pointerIsFallback: Bool {
      guard case .delivered(.pointer, _) = end else { return false }
      return !earlier.isEmpty
    }
  }

  /// Walks the rungs. `attempt` sends one and says what came of it. The walk goes on past a rung that was not
  /// taken: one that could not be sent, or one the app refused outright. Past a rung that was delivered it goes on
  /// only when nothing at all was seen to change, and then once: after `deliveries` of them it ends. A delivered
  /// rung after which anything changed, or that cannot be judged, ends it (pressing again another way could do the
  /// thing twice), and so does an uncertain one.
  public static func walk(_ rungs: [Rung], attempt: (Rung) throws -> RungResult) rethrows -> Outcome {
    var tried: [Tried] = []
    var closedAfter: Rung?
    var delivered = 0
    for rung in rungs where delivered < deliveries {
      let result = try attempt(rung)
      tried.append(Tried(rung, result))
      switch result {
      case .skipped, .refused: continue
      case .uncertain: return Outcome(end: .uncertain(rung), tried: tried)
      case .delivered(.nothing): closedAfter = rung; delivered += 1
      case .delivered(let seen): return Outcome(end: .delivered(rung, seen), tried: tried)
      }
    }
    return Outcome(end: closedAfter.map(End.stillClosed) ?? .nothingSent, tried: tried)
  }

  /// Roles that are a place to type, whatever else they offer.
  static let typingRoles: Set<String> = ["AXTextField", "AXTextArea", "AXSearchField", "AXSecureTextField"]

  /// A field that text goes into: a text field by its role, or a combo box that lists a text selection of its own.
  /// One that takes text does. One that only offers a list does not (Chromium), or cannot be told apart (WebKit
  /// lists one for every combo box), and then it counts as a field.
  public static func isField(role: String, subrole: String = "", listsSelection: @autoclosure () -> Bool) -> Bool {
    if typingRoles.contains(role) || subrole == "AXSearchField" { return true }
    return role == "AXComboBox" && listsSelection()
  }

  /// A place to type: a click puts the caret in it, so keyboard focus is all a click does there, and no key stands
  /// for one. A field, or a combo box around its field.
  public static func takesCaret(role: String, subrole: String = "", listsSelection: @autoclosure () -> Bool,
                                holdsField: @autoclosure () -> Bool) -> Bool {
    isField(role: role, subrole: subrole, listsSelection: listsSelection()) || (role == "AXComboBox" && holdsField())
  }

  /// Roles a click opens and closes: a button, a pop-up, a disclosure, a combo box. A row or a tree item also
  /// says whether it is open, and a click on one selects it. A link is followed.
  static let openingRoles: Set<String> = ["AXButton", "AXPopUpButton", "AXMenuButton", "AXDisclosureTriangle", "AXComboBox"]

  /// Whether "still closed" after a click on this control means the click missed. Only for a control that says
  /// whether it is open (it lists AXExpanded and read closed before the click), and only where opening is what a
  /// click is for: not a row, and not a search field that lists AXExpanded for its suggestions.
  public static func opens(role: String, expanded: Bool?, takesCaret: Bool, listsExpanded: @autoclosure () -> Bool) -> Bool {
    expanded == false && openingRoles.contains(role) && !takesCaret && listsExpanded()
  }

  /// The key that activates what has keyboard focus, by role. Return only on a link, where it follows the link:
  /// Return inside a form could submit the form. Nothing for a place to type, where a key would type or move the
  /// choice, or for a role with no key of its own (text, an image, a group), where Space would scroll the page.
  public static func activationKey(role: String, subrole: String = "", takesCaret: Bool = false) -> String? {
    if takesCaret { return nil }
    switch role {
    case "AXLink": return "return"
    case "AXComboBox": return "down"
    case "AXPopUpButton", "AXMenuButton", "AXButton", "AXCheckBox", "AXRadioButton", "AXSwitch", "AXDisclosureTriangle":
      return "space"
    default:
      return subrole == "AXSwitch" || subrole == "AXToggle" ? "space" : nil
    }
  }

  /// How far above a ref a pressable element is looked for.
  public static let ancestorLevels = 4
  /// The page, its scroll area and the window are never pressed for something inside them.
  public static let pageRoles: Set<String> = ["AXWebArea", "AXScrollArea", "AXWindow", "AXApplication"]
  /// Roles whose press means one thing wherever it lands in them: a text or an icon inside one is part of it.
  static let controlRoles: Set<String> = [
    "AXLink", "AXButton", "AXCheckBox", "AXRadioButton", "AXSwitch", "AXMenuItem", "AXMenuButton", "AXPopUpButton",
    "AXComboBox", "AXDisclosureTriangle",
  ]
  static let controlSubroles: Set<String> = ["AXSwitch", "AXToggle", "AXTabButton"]

  /// The nearest element above a ref whose press stands for a click on the ref: the link around a text, the button
  /// around an icon. `above` is the ref's ancestors, nearest first. It must offer AXPress, be enabled and cover the
  /// ref's middle. A control qualifies as it is. Anything else (a group, a row, a list with one click handler for all
  /// its rows) is pressed at its own middle, so it qualifies only when that point is inside the ref. The search
  /// stops at the page, and at a disabled element that would otherwise qualify, so nothing above one is pressed in
  /// its place.
  public static func pressableAncestor(of ref: CGRect?, above: [NodeInfo]) -> Int? {
    guard let ref else { return nil }
    let middle = CGPoint(x: ref.midX, y: ref.midY)
    for (i, node) in above.prefix(ancestorLevels).enumerated() {
      if pageRoles.contains(node.role) { return nil }
      guard node.actions.contains("AXPress"), let frame = node.frame, frame.insetBy(dx: -1, dy: -1).contains(middle) else { continue }
      let control = controlRoles.contains(node.role) || controlSubroles.contains(node.subrole)
      guard control || ref.insetBy(dx: -1, dy: -1).contains(CGPoint(x: frame.midX, y: frame.midY)) else { continue }
      return node.enabled ? i : nil
    }
    return nil
  }
}
