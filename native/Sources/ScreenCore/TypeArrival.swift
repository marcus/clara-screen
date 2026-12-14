// Typing that arrives. The decisions the runner makes around key events, kept pure: which window an app's keys will
// reach when it names no focused window, when a long run of characters looks at the keyboard again, what to do next
// to get the keyboard onto the field a `type` names, and what that field's value says once the keys have gone. The
// runner reads the app through `Platform` and acts on the answers; nothing here touches a desktop, so all of it is
// unit tested.
import Foundation

// MARK: where keys land

/// The window something is in, as far as the app says: none (the app has no such thing), a window number, or unknown
/// (there is one and no number for it, or the read failed).
public enum WindowReading: Equatable {
  case none, id(UInt32), unknown

  /// What one accessibility read of a window says. `code` is the AXError of the read and `window` the number of what
  /// it returned, nil when the window server has none for it. Only an app that answers that it has no value counts
  /// as none: a timeout or any other failure is unknown, so an app that is hung never reads as an app with nothing
  /// focused.
  public static func read(code: Int32, window: UInt32?) -> WindowReading {
    switch code {
    case AXCode.success: return window.map(WindowReading.id) ?? .unknown
    case AXCode.noValue, AXCode.attributeUnsupported: return .none
    default: return .unknown
    }
  }
}

/// What an app says about its keyboard focus, by window: the window of its focused element, its focused window, its
/// main window, and its windows on screen.
public struct KeyFocus: Equatable {
  public var element: WindowReading
  public var focused: WindowReading
  public var main: WindowReading
  public var onScreen: [UInt32]
  public init(element: WindowReading, focused: WindowReading, main: WindowReading, onScreen: [UInt32]) {
    self.element = element; self.focused = focused; self.main = main; self.onScreen = onScreen
  }
  /// An app that cannot be read: nothing is assumed about where its keys go.
  public static let unreadable = KeyFocus(element: .unknown, focused: .unknown, main: .unknown, onScreen: [])
}

/// Where keys posted to an app would land, judged by window number alone.
public enum KeyTarget: Equatable {
  case here                    // the window that was named
  case elsewhere(UInt32)       // another window of the app
  case unknown                 // the app does not say, and it has other windows the keys could reach

  /// Keys go to the app's focused element. Its window decides when it has a number; if not, the app's focused
  /// window. Something that is there and will not say which window it is in is never passed over for a weaker sign:
  /// a focused window without a number is unknown, whatever the main window is. The main window counts only when
  /// the app names no focused element and no focused window. And when the app names nothing at all, the answer is
  /// `here` only if the named window is its only window on screen, so there is no other window to reach.
  public static func resolve(target: UInt32, _ f: KeyFocus) -> KeyTarget {
    func verdict(_ id: UInt32) -> KeyTarget { id == target ? .here : .elsewhere(id) }
    if case .id(let id) = f.element { return verdict(id) }
    switch f.focused {
    case .id(let id): return verdict(id)
    case .unknown: return .unknown
    case .none: break
    }
    guard f.element == .none else { return .unknown }
    if case .id(let id) = f.main { return verdict(id) }
    return f.main == .none && f.onScreen == [target] ? .here : .unknown
  }
}

/// When a run of typed characters looks again at where the keyboard is.
public enum TypingWatch {
  /// Characters between looks. Another window of the app that takes the keyboard midway (a dialog that opens, a
  /// window another agent brought forward) gets at most this many of them, about 40 ms of typing, before the rest
  /// is held back.
  public static let every = 8

  /// Whether to look before the character at `index`. The first one is checked by the caller before anything goes.
  /// After that: always after a Tab or Return, which move the focus, and otherwise every `every` characters.
  public static func looks(before index: Int, afterFocusMove: Bool) -> Bool {
    afterFocusMove || (index > 0 && index % every == 0)
  }
}

// MARK: focus on the field

/// Where an app's keyboard focus is, set against the field a `type` names.
public enum FieldFocus: Equatable {
  case onField     // the app names the field, or something inside it, as its focused element
  case around      // it names something the field is inside (a window, a web area, a group): not where in it
  case elsewhere   // it names another element: keys would go there
  case unknown     // it names no focused element

  /// `focused` is the app's focused element, `above` the elements it is inside and `under` the elements the field
  /// is inside, each nearest first. Only an element off the field's own branch of the tree is evidence that keys
  /// would go somewhere else: an address bar, another input, a list. An app that names the window or the page the
  /// field is in has not said the field lacks the keyboard, and some apps never name anything finer. A field's own
  /// AXFocused is not asked: a web field reports the page's focus while the address bar has the keyboard, and an Open
  /// panel reports it on dozens of cells.
  public static func judge<E: Equatable>(field: E, focused: E?, above: [E], under: [E]) -> FieldFocus {
    guard let focused else { return .unknown }
    if focused == field || above.contains(field) { return .onField }
    return under.contains(focused) ? .around : .elsewhere
  }
}

/// One step toward typing into a named field.
public enum FocusStep: Equatable {
  case type      // send the text
  case axFocus   // write AXFocused on the field
  case click     // click the middle of the field
  case refuse    // the keyboard is somewhere else and nothing more can bring it here: nothing is typed

  /// What to do next. `wrote` is nil until AXFocused has been written, then whether the field took it; `clicked` is
  /// whether the field has been clicked for focus. A field the app already names as its focus is typed into with
  /// nothing written. One that refuses the write, or takes it while the app goes on naming another element, is
  /// clicked once. After that, an app that still names another element gets no keys. An app that names no focused
  /// element, or only something the field is inside, cannot confirm anything, so the write it took, or the click,
  /// stands.
  public static func next(_ focus: FieldFocus, wrote: Bool?, clicked: Bool) -> FocusStep {
    if focus == .onField { return .type }
    guard let wrote else { return .axFocus }
    if !clicked, focus == .elsewhere || !wrote { return .click }
    return focus == .elsewhere ? .refuse : .type
  }
}

// MARK: what the field says afterwards

/// What a text field's value says about text that went into it as key events.
public enum TypedReadback: Equatable {
  /// The field does not hold what was typed. `differs`: it was empty and now holds something else. `grew`: it holds
  /// more than what it had plus what was typed. `lost`: it changed, within that bound, without the typed text in it.
  public enum Mismatch: Equatable { case differs, grew(atMost: Int), lost(atMost: Int) }

  /// Roles whose value is one line of what was put into them. A text area can be a terminal, a code editor that
  /// keeps its text out of the accessibility value, or an editor in a mode that runs keys as commands: its value
  /// need not repeat what was typed, so it is held to the growth bound only.
  static let lineRoles: Set<String> = ["AXTextField", "AXSearchField", "AXComboBox"]

  /// Whether a field of this role always shows what is typed into it, so that one which reads as it did before did
  /// not get the text. The silence of any other text element says nothing about the keys.
  public static func mirrors(role: String) -> Bool { lineRoles.contains(role) }

  static func lines(_ s: String) -> String {
    s.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
  }
  /// Text as a field may store it: line ends as \n, a no-break space as a space (a web editor keeps a trailing
  /// space that way), and case folded (a combo box completes to its own item's spelling).
  static func loose(_ s: String) -> String {
    lines(s).replacingOccurrences(of: "\u{00A0}", with: " ").lowercased()
  }

  /// Whether `value` has `typed` in it.
  public static func holds(_ value: String, _ typed: String) -> Bool { loose(value).contains(loose(typed)) }

  /// What is wrong with a field that changed after `typed` went into it; nil when nothing is known to be. An empty
  /// field must hold exactly the text. One that had text (where the caret was is not known) must not have grown by
  /// more than the text, since that is a replacement expanding as it was typed, and, when its role is a one-line
  /// field, must have the text in it somewhere: without it, keys were dropped or the field rewrote them.
  public static func mismatch(before: String, typed: String, after: String, role: String) -> Mismatch? {
    let was = lines(before), text = lines(typed), now = lines(after)
    if was.isEmpty { return now == text ? nil : .differs }
    let most = was.count + text.count
    if now.count > most { return .grew(atMost: most) }
    return lineRoles.contains(role) && !holds(now, text) ? .lost(atMost: most) : nil
  }
}

// MARK: the runner's reads and refusals

extension Runner {
  /// Whether an act gets the keyboard confirmed on its target before any key goes: a `type` into a text field named
  /// by ref. Keys aimed at a ref keep the old rule. So does a password field, whose rule is not decided here and
  /// which this never looks at, and a row, a web area or a canvas, where the keys act on whatever holds the element.
  static func confirmsFocus(_ a: ActRequest, _ info: NodeInfo?) -> Bool {
    guard a.op == .type, let info else { return false }
    return !info.secure && AXTree.textRoles.contains(info.role)
  }

  /// The window an app's keys will reach when it names no focused window; nil when that cannot be told.
  func keyWindowByLadder(_ w: WindowInfo) -> UInt32? {
    switch KeyTarget.resolve(target: w.id, platform.keyFocus(pid: w.pid)) {
    case .here: return w.id
    case .elsewhere(let other): return other
    case .unknown: return nil
    }
  }

  /// The elements an element is inside, nearest first, at most `most` of them.
  func holders(of e: P.Element, upTo most: Int) -> [P.Element] {
    var out: [P.Element] = [], current = e
    while out.count < most, let parent = platform.parent(current) {
      out.append(parent)
      current = parent
    }
    return out
  }

  /// Where the app's keyboard focus is, set against `field`. `under` is what the field is inside, read once an act
  /// and only when the app names something that is neither the field nor inside it.
  func fieldFocus(_ field: P.Element, pid: Int32, under: inout [P.Element]?) -> FieldFocus {
    guard let focused = platform.focusedElement(pid: pid) else { return .unknown }
    if focused == field { return .onField }
    let above = holders(of: focused, upTo: 8)
    if !above.contains(field), under == nil { under = holders(of: field, upTo: 64) }
    return FieldFocus.judge(field: field, focused: focused, above: above, under: under ?? [])
  }

  /// The same, read again for up to 0.3 s while the app names something that is not the field: a focus write or a
  /// click can take a moment to show. An app that names no focused element is not waited for.
  func settledFieldFocus(_ field: P.Element, pid: Int32, under: inout [P.Element]?) -> FieldFocus {
    var focus = fieldFocus(field, pid: pid, under: &under), looks = 6
    while focus == .elsewhere || focus == .around, looks > 0 {
      platform.pause(0.05)
      focus = fieldFocus(field, pid: pid, under: &under)
      looks -= 1
    }
    return focus
  }

  /// Whether the element is a one-line field, which always shows what is typed into it. `known` is its description
  /// when the act named it; the element the app has focused is read here.
  func mirrorsTyping(_ e: P.Element, _ known: NodeInfo?) -> Bool {
    TypedReadback.mirrors(role: (known ?? platform.info(e))?.role ?? "")
  }

  /// The refusal for a field the keyboard would not come to. No key went, so the same call is safe to send again;
  /// `focus_click` says a click at the field did go. In the background it is needs_foreground: a real click can move
  /// the focus where a click sent to the window is ignored. Typing without a target is not offered as the way out,
  /// since those keys go to whatever the app does name. The element that kept the focus is named by role and label,
  /// never by what is in it.
  func focusElsewhere(_ w: WindowInfo, _ field: NodeInfo, foreground: Bool, clicked: Bool) -> ScreenError {
    func name(_ i: NodeInfo) -> String {
      if i.secure { return "a password field" }
      let label = AXTree.displayLabel(i)
      return AXTree.shortRole(i.role) + (label.isEmpty ? "" : " \"\(AXTree.clean(label, 40))\"")
    }
    let held = platform.focusedElement(pid: w.pid).flatMap { platform.info($0) }.map(name) ?? "another element"
    let next = foreground ? "read the window before typing again" : "retry with method foreground"
    var extra: JSON = ["reason": "focus_elsewhere"]
    if clicked { extra["focus_click"] = true }
    return ScreenError(foreground ? .failed : .needsForeground,
                       "\(w.app) kept its keyboard focus on \(held), not on \(name(field)), so nothing was typed; \(next)",
                       retryable: true, extra: extra)
  }

  /// Text that went out and does not show in the one-line field it was meant for. It may have happened somewhere,
  /// so nothing sends it again by another path, and the caller reads the window first. After a paste the reply
  /// names the one route that does not paste, for a field that takes keys and no paste.
  static func typedNowhere(pasted: Bool) -> ScreenError {
    let what = pasted ? "Edit > Paste was pressed and the field reads as it did before: the text went somewhere else or was not taken"
                      : "the keys were sent and the field reads as it did before: the text went somewhere else or was dropped"
    let next = pasted ? "read the window, and send it again with method event only if the text is nowhere in it"
                      : "read the window before typing again"
    var extra: JSON = ["reason": "delivery_unknown"]
    if pasted { extra["fallback"] = "paste" }
    return ScreenError(.failed, "\(what); \(next)", retryable: false, extra: extra)
  }

  /// The failure for a field that changed and does not hold what was typed. Lengths only, never the text.
  static func valueMismatch(expected: String, actual: String, _ wrong: TypedReadback.Mismatch) -> ScreenError {
    switch wrong {
    case .differs: return valueMismatch(expected: expected, actual: actual)
    case .grew(let most): return valueMismatch(expected: expected, actual: actual, maxExpected: most)
    case .lost(let most):
      let typed = normalizeLineEnds(expected).count, now = normalizeLineEnds(actual).count
      return ScreenError(.failed, "the field changed and does not hold the typed text (\(now) chars now, \(typed) typed); keys were dropped, or input formatting or macOS Text Replacement altered them",
                         retryable: false, extra: ["reason": "value_mismatch", "expected_length": most, "actual_length": now, "typed_length": typed])
    }
  }
}
