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

/// What an app answers when it is asked for its focused element.
public enum FocusReading<E: Equatable>: Equatable {
  case named(E)   // it names this element
  case nothing    // it answers that it has no focused element
  case unread     // the read failed or was not answered: nothing is known about where the keyboard is

  /// What one accessibility read of the focused element says. `code` is the AXError of the read. Only an app that
  /// answers that it has no value counts as naming nothing. A timeout or any other failure is unread, so an app
  /// that is busy or hung never reads as an app with nothing focused.
  public static func read(code: Int32, element: E?) -> FocusReading<E> {
    switch code {
    case AXCode.success: return element.map(FocusReading.named) ?? .unread
    case AXCode.noValue, AXCode.attributeUnsupported: return .nothing
    default: return .unread
    }
  }
}

/// Where an app's keyboard focus is, set against the field a `type` names.
public enum FieldFocus: Equatable {
  case onField     // the app names the field, or something inside it, as its focused element
  case around      // it names something the field is inside (a window, a web area, a group): not where in it
  case elsewhere   // it names another element: keys would go there
  case nothing     // it answers that it has no focused element
  case unread      // it did not answer: where the keyboard is could not be told

  /// `focused` is the app's answer for its focused element, `above` the elements that one is inside and `under` the
  /// elements the field is inside, each nearest first. Only an element off the field's own branch of the tree is
  /// evidence that keys would go somewhere else: an address bar, another input, a list. An app that names the
  /// window or the page the field is in has not said the field lacks the keyboard, and some apps never name
  /// anything finer. A read that failed is not an answer of any kind. A field's own AXFocused is not asked: a web
  /// field reports the page's focus while the address bar has the keyboard, and an Open panel reports it on dozens
  /// of cells.
  ///
  /// `owned` is what the field says is its own although it is not inside it: the option a combo box names as its
  /// active one, the list that holds it. A browser names that option as the focused element while the keyboard
  /// stays in the box, so focus on it, or inside it, is focus on the field. `cut` says that a walk up the tree
  /// stopped at its bound before it reached the top: then nothing shows that the focus is off the field's branch,
  /// and the answer is `around`, never `elsewhere`. No depth may refuse typing.
  ///
  /// `ownedEditor` says that what the app names, in something the field owns, is itself a place to type: the
  /// filter field of a popup the box opened. Keys go into that and not into the field, so it is focus on another
  /// element, whatever ties the two.
  public static func judge<E: Equatable>(field: E, focused: FocusReading<E>, above: [E], under: [E], owned: [E] = [], cut: Bool = false,
                                         ownedEditor: Bool = false) -> FieldFocus {
    switch focused {
    case .unread: return .unread
    case .nothing: return .nothing
    case .named(let focused):
      if focused == field || above.contains(field) { return .onField }
      if owned.contains(focused) || above.contains(where: { owned.contains($0) }) { return ownedEditor ? .elsewhere : .onField }
      return under.contains(focused) || cut ? .around : .elsewhere
    }
  }
}

/// What the looks of one act have learned about a field and the app's focus.
struct FieldWatch<E> {
  /// What the field is inside, nearest first, up to the top of the tree, and whether that walk stopped at its
  /// bound. Read once, and only when the app names something that is neither the field nor inside it.
  var under: (elements: [E], cut: Bool)?
  /// What the field says is its own although it is not inside it (Platform.ownedElements). Read once, at the same
  /// moment.
  var owned: [E]?
  /// The other element the app named as its focus at some look, if it named one.
  var other: E?
  /// At the last look the app named an element inside the field, and not the field or something the field owns.
  /// For a text field that is the keyboard on the field. For anything else (a page, a group, a row) it says only
  /// that the keyboard is somewhere in there, and not on what.
  var inside = false
  /// What the app named at the last look, where that is something the field owns or is inside what it owns, and
  /// the look counted it as the keyboard on the field: the active option of the field's list. What a Return does
  /// there is the list's to say: it may take that option in place of what the field holds.
  var option: E?
}

/// One step toward typing into a named field.
public enum FocusStep: Equatable {
  case type      // send the text
  case axFocus   // write AXFocused on the field
  case click     // click the middle of the field
  case refuse    // nothing shows the keyboard on the field and nothing more can bring it there: nothing is typed

  /// What to do next. `wrote` is nil until AXFocused has been written, then whether the field took it; `clicked` is
  /// whether the field has been clicked for focus; `namedOther` is whether the app has named another element as
  /// its focus at any look of this act.
  ///
  /// A field the app already names as its focus is typed into with nothing written. One that refuses the write, or
  /// takes it while the app goes on naming another element, is clicked once. After that, an app that still names
  /// another element gets no keys. An app that names only something the field is inside cannot confirm anything,
  /// so the write it took, or the click, stands. So it does for an app that says it has no focused element, unless
  /// it named another element earlier: then the keyboard was known to be somewhere else, and silence does not show
  /// that it moved. An app that did not answer is never typed into: a failed read is "could not tell", not "nothing
  /// is focused", and no write or click is sent on it either.
  public static func next(_ focus: FieldFocus, wrote: Bool?, clicked: Bool, namedOther: Bool = false) -> FocusStep {
    switch focus {
    case .onField: return .type
    case .unread: return .refuse
    case .elsewhere, .around, .nothing:
      guard let wrote else { return .axFocus }
      let against = focus == .elsewhere || (focus == .nothing && namedOther)
      if !clicked, against || !wrote { return .click }
      return against ? .refuse : .type
    }
  }
}

// MARK: what the field says afterwards

/// What a text field's value says about text that went into it as key events.
public enum TypedReadback: Equatable {
  /// The field does not hold what was typed. `differs`: it was empty and now holds something else. `grew`: it holds
  /// more than what it had plus what was typed. `lost`: it changed, within that bound, and what was typed does not
  /// account for the change. The number in `grew` and `lost` is that bound, not the length of the text.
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
  /// Text as a web editor that makes a paragraph of each line reads: every line break twice.
  static func paragraphs(_ s: String) -> String { lines(s).replacingOccurrences(of: "\n", with: "\n\n") }
  /// Text as a field may store it: line ends as \n, a no-break space as a space (a web editor keeps a trailing
  /// space that way), and case folded (a combo box completes to its own item's spelling).
  static func loose(_ s: String) -> String {
    lines(s).replacingOccurrences(of: "\u{00A0}", with: " ").lowercased()
  }

  /// Whether `after` is `before` with one run of it replaced by `typed`: what typing does to a field, at the caret
  /// (the run is empty) or over a selection. The text has to account for the change. That it occurs somewhere in
  /// the value is not enough: a field that already held the text would pass with every key dropped. Which run was
  /// selected is not asked, since a page can select on focus after the last look, so one case still passes: keys
  /// lost from the start of the text when the field ended with those very characters.
  public static func accounts(before: String, typed: String, after: String) -> Bool {
    let was = Array(loose(before).utf16), text = Array(loose(typed).utf16), now = Array(loose(after).utf16)
    // after = head + text + tail, where head starts `before` and tail ends it, without the two overlapping.
    let kept = now.count - text.count
    guard kept >= 0, kept <= was.count else { return false }
    var head = 0
    while head < min(was.count, now.count), was[head] == now[head] { head += 1 }
    var tail = 0
    while tail < min(was.count, now.count), was[was.count - 1 - tail] == now[now.count - 1 - tail] { tail += 1 }
    // The text starts at `at`, after that much of the head; what follows it is `kept - at` of the tail.
    let first = max(0, kept - tail), last = min(head, kept)
    guard first <= last else { return false }
    return (first...last).contains { at in now[at..<(at + text.count)].elementsEqual(text) }
  }

  /// Whether `now` is what the field would hold if only the start of `typed` had been typed so far: at the caret,
  /// over the selection, or in place of all it held. The rest may be on its way, or lost.
  public static func arriving(before: String, typed: String, now: String, selected: String?) -> Bool {
    let was = loose(before).utf16.count, text = Array(loose(typed).utf16), length = loose(now).utf16.count
    let kept = [was, was - loose(selected ?? "").utf16.count, 0]
    return kept.contains { left in
      let came = length - left
      guard came > 0, came < text.count else { return false }
      return accounts(before: before, typed: String(decoding: text[..<came], as: UTF16.self), after: now)
    }
  }

  /// Whether keys that left a field reading as it did before can still have arrived. Only by going over a
  /// selection that already was the text. `selected` is the field's selected text as read before the keys; nil
  /// when it could not be read, and then only a field that holds exactly the text (all of it selected and typed
  /// again) counts.
  public static func typedOver(before: String, typed: String, selected: String?) -> Bool {
    loose(selected ?? before) == loose(typed)
  }

  /// What is wrong with a field that changed after `typed` went into it; nil when nothing is known to be. An empty
  /// field must hold exactly the text. A field that held only whitespace (as a composer can expose when empty) must
  /// account for the change (`accounts`), whether that whitespace was replaced or kept beside the text. One that
  /// had non-whitespace text must not have grown by more than the text, since that is a replacement expanding as it
  /// was typed, and, when its role is a one-line field, the text must account for the change (`accounts`): if it
  /// does not, keys were dropped or the field rewrote them. `whole` asks that of a field of any role. It is for a
  /// text the keys carried only because a paste was held back: a paste puts it in whole or not at all, so a text
  /// area that changed and does not hold it is not taken for one that got it.
  public static func mismatch(before: String, typed: String, after: String, role: String, whole: Bool = false) -> Mismatch? {
    let was = lines(before), text = lines(typed), now = lines(after)
    if was.isEmpty { return now == text || now == paragraphs(text) ? nil : .differs }
    if text.contains("\n"), now != was, accounts(before: was, typed: paragraphs(text), after: now) { return nil }
    let most = was.count + text.count
    if now.count > most { return .grew(atMost: most) }
    let blank = was.allSatisfy(\.isWhitespace)
    return (whole || blank || lineRoles.contains(role)) && !accounts(before: was, typed: text, after: now) ? .lost(atMost: most) : nil
  }
}

// MARK: the runner's reads and refusals

extension Runner {
  /// Whether an act gets the keyboard onto its target by the ladder of focusForKeys before any key goes: a `type`
  /// into a text field named by ref. Keys aimed at a ref get no click and no ladder, and neither does a password
  /// field, which this never looks at, nor a row, a web area or a canvas: the focus is written, and the keys go
  /// only when the app then names the element, or the list that a selected row belongs to (Runner.keyboardTo).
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

  /// How far a walk up the tree goes. The tree reader stops at 128 levels, so no ref is deeper than that; the bound
  /// is only there for a tree whose parents loop.
  static var walkBound: Int { 512 }

  /// The elements an element is inside, nearest first, up to the top of the tree or until `stop` says one of them
  /// ends the walk (that one is kept). `cut` is true when the walk stopped at its bound with more above it.
  func holders(of e: P.Element, until stop: (P.Element) -> Bool = { _ in false }) -> (elements: [P.Element], cut: Bool) {
    var out: [P.Element] = [], current = e
    while let parent = platform.parent(current) {
      if out.count == Self.walkBound { return (out, true) }
      out.append(parent)
      if stop(parent) { break }
      current = parent
    }
    return (out, false)
  }

  /// Where the app's keyboard focus is, set against `field`: one look. What the looks of an act learn is kept in
  /// `watch`, so that a later look knows the app named another element at an earlier one.
  ///
  /// The walk goes up from the element the app names, and ends at the field, at something the field owns, or at
  /// the first element the field is inside too: what is above that is above both, and says nothing more.
  func fieldFocus(_ field: P.Element, pid: Int32, _ watch: inout FieldWatch<P.Element>) -> FieldFocus {
    let reading = platform.focusReading(pid: pid)
    watch.inside = false
    watch.option = nil
    guard case .named(let focused) = reading else { return FieldFocus.judge(field: field, focused: reading, above: [], under: []) }
    if focused == field { return .onField }
    let under = watch.under ?? holders(of: field)
    let owned = watch.owned ?? platform.ownedElements(field)
    watch.under = under; watch.owned = owned
    let above: (elements: [P.Element], cut: Bool) = under.elements.contains(focused) ? ([], false)
      : holders(of: focused) { $0 == field || owned.contains($0) || under.elements.contains($0) }
    // What the app names in something the field owns is asked for its role, and only there: a text field of its
    // own takes the keys itself.
    let inOwned = !owned.isEmpty && (owned.contains(focused) || above.elements.contains(where: { owned.contains($0) }))
    let editor = inOwned && platform.info(focused).map { AXTree.textRoles.contains($0.role) } == true
    let focus = FieldFocus.judge(field: field, focused: reading, above: above.elements, under: under.elements, owned: owned,
                                 cut: under.cut || above.cut, ownedEditor: editor)
    if focus == .elsewhere { watch.other = focused }
    watch.inside = focus == .onField && !inOwned
    watch.option = focus == .onField && inOwned ? focused : nil
    return focus
  }

  /// The same, read again for up to 0.3 s while the answer is not one to act on: the app names something that is not
  /// the field (a focus write or a click can take a moment to show), or it names nothing after naming another
  /// element. An app that only ever says it has no focused element is not waited for. One that does not answer is
  /// asked once more and no further: a read that times out takes seconds.
  func settledFieldFocus(_ field: P.Element, pid: Int32, _ watch: inout FieldWatch<P.Element>) -> FieldFocus {
    var focus = fieldFocus(field, pid: pid, &watch), looks = 6, unanswered = 0
    while looks > 0 {
      if focus == .unread {
        unanswered += 1
        if unanswered > 1 { break }
      } else if !(focus == .elsewhere || focus == .around || (focus == .nothing && watch.other != nil)) {
        break
      }
      platform.pause(0.05)
      focus = fieldFocus(field, pid: pid, &watch)
      looks -= 1
    }
    return focus
  }

  /// Whether the element is a one-line field, which always shows what is typed into it. `known` is its description
  /// when the act named it; the element the app has focused is read here.
  func mirrorsTyping(_ e: P.Element, _ known: NodeInfo?) -> Bool {
    TypedReadback.mirrors(role: (known ?? platform.info(e))?.role ?? "")
  }

  /// An element by role and label, never by what is in it. A password field is only ever called that.
  static func called(_ i: NodeInfo) -> String {
    if i.secure { return "a password field" }
    let label = AXTree.displayLabel(i)
    return AXTree.shortRole(i.role) + (label.isEmpty ? "" : " \"\(AXTree.clean(label, 40))\"")
  }

  /// The refusal for a field the keyboard would not come to. No key went. With no click sent either, the same call
  /// is safe to send again. A click is input: once one went (`focus_click`) the refusal is not retryable, says so,
  /// and the caller reads the window first. In the background it is needs_foreground: a real click can move the
  /// focus where a click sent to the window is ignored. In the foreground the real pointer has clicked already, so
  /// the same call would get the same answer, and the reply names the two ways that need no keyboard focus. An app
  /// can name the field a moment after a click that went to its window, later than this waits, so after one the
  /// reply names the same call too, for a caller that has read the window and found the keyboard in the field:
  /// that call then types with nothing more written or clicked. It stays not retryable, since a click went. Typing
  /// without a target is not offered as a way out, since those keys go to whatever the app does name. The element
  /// that kept the focus is named by role and label, never by what is in it. `other` is the element the app named
  /// at an earlier look, for an app that names nothing now: the keyboard was there, and nothing shows that it moved.
  func focusElsewhere(_ w: WindowInfo, _ field: NodeInfo, other: P.Element? = nil, foreground: Bool, clicked: Bool) -> ScreenError {
    let now = platform.focusedElement(pid: w.pid)
    let held = (now ?? other).flatMap { platform.info($0) }.map(Self.called) ?? "another element"
    let what = now == nil && other != nil
      ? "\(w.app) had its keyboard focus on \(held) and does not say that it moved to \(Self.called(field))"
      : "\(w.app) kept its keyboard focus on \(held), not on \(Self.called(field))"
    let next: String
    if foreground { next = "the same call would get the same answer: method ax (inserts through accessibility) and set_value (replaces the value) need no keyboard focus" }
    else if clicked { next = "read the window, then send this again if \(Self.called(field)) has the keyboard by then, or retry with method foreground" }
    else { next = "retry with method foreground" }
    var extra: JSON = ["reason": "focus_elsewhere"]
    if clicked { extra["focus_click"] = true }
    return ScreenError(foreground ? .failed : .needsForeground, "\(what)\(clicked ? ", which was clicked once" : ""), so nothing was typed; \(next)",
                       retryable: !clicked && !foreground, extra: extra)
  }

  /// The refusal for an app that did not answer when it was asked which element has its keyboard focus. A read that
  /// failed is not an app with nothing focused: where the keys would go could not be told, so none went. With no
  /// click sent the same call is safe to send again (at most a focus write went, which the same call repeats), and
  /// the reason is `focus_unknown`. `focus_click` says a click at the field had gone before the app stopped
  /// answering. Then input was sent and what it did is not known: the reason is `delivery_unknown`, the refusal is
  /// not retryable, and the window has to be read first.
  func focusUnread(_ w: WindowInfo, _ field: NodeInfo, clicked: Bool) -> ScreenError {
    var extra: JSON = ["reason": clicked ? "delivery_unknown" : "focus_unknown"]
    if clicked { extra["focus_click"] = true }
    let next = clicked ? "the field was clicked once, so read the window before typing again" : "it may be busy, so send the call again"
    return ScreenError(.failed, "\(w.app) did not answer which element has its keyboard focus, so nothing was typed into \(Self.called(field)); \(next)",
                       retryable: !clicked, extra: extra)
  }

  /// The refusal for a field that would not take the keyboard: it refused the focus write, and it could not be
  /// clicked for it (it has no frame in the window, something that can be pressed is over it, or a password field is
  /// under the point). Nothing was sent, and the same call would get the same answer, so the reply is not retryable
  /// and names the two ways that need no keyboard focus.
  static func focusRefused(_ field: NodeInfo) -> ScreenError {
    ScreenError(.failed, "\(called(field)) refused keyboard focus and could not be clicked for it, so nothing was typed; method ax (inserts through accessibility) and set_value (replaces the value) need no keyboard focus",
                retryable: false, extra: ["reason": "focus_refused"])
  }

  /// Whether the app names a window other than `w` as the one its keys reach. False when it does not say.
  func keysGoToAnotherWindow(_ w: WindowInfo) -> Bool {
    guard let key = platform.focusedWindow(pid: w.pid) ?? keyWindowByLadder(w) else { return false }
    return key != w.id && !platform.ownsFocusedWindow(w)
  }

  /// The refusal for a window that is still not the app's key window after the click that was sent to make it so.
  /// No key went. A click is input, so the refusal says that one went (`focus_click`) and is not retryable. When
  /// the app names another window, the click was seen to change nothing, so another way may be tried. When it no
  /// longer says which window has its keyboard, what the click did is not known.
  func stillNotKey(_ w: WindowInfo, _ still: ScreenError) -> ScreenError {
    var after = still.extra
    after["focus_click"] = true
    if after["reason"] == nil { after["reason"] = keysGoToAnotherWindow(w) ? "focus_elsewhere" : "delivery_unknown" }
    return ScreenError(.needsForeground, "\(still.detail); the field was clicked once, so read the window first", retryable: false, extra: after)
  }

  /// A look during input that was not answered: the app did not say where its keyboard is. That is not a keyboard
  /// that moved, so the reply does not say it did. It says how far the input got, and nothing more is sent.
  static func lookUnanswered(_ w: WindowInfo, _ d: Delivery) -> ScreenError {
    func some(_ n: Int, _ what: String) -> String { "\(n) \(what)\(n == 1 ? "" : "s")" }
    let sent = d.typed > 0 ? some(d.typed, "character") : some(d.combosSent, "key combination")
    return ScreenError(.failed, "\(w.app) did not say which window has its keyboard after \(sent), so the remaining keys were not sent; the keyboard may not have moved, so read the window before sending the rest",
                       retryable: false, extra: ["reason": "focus_unknown"])
  }

  /// Keys of which one makes text, sent with no target, and the look at what has the keyboard was not answered.
  /// No key went. The same call can be sent again, since a busy app answers a moment later.
  static func keysLookUnanswered(_ w: WindowInfo) -> ScreenError {
    ScreenError(.failed, "\(w.app) did not say what has its keyboard focus, so whether a password field has it is not known and no key was sent; it may be busy, so send the call again, or name the element by its ref",
                retryable: true, extra: ["reason": "focus_unknown"])
  }

  /// The same look in the middle of input: after a Tab or a Return of a text, or before a key that makes text and
  /// follows other keys. What went before it stays, and nothing more is sent.
  static func lookAfterAMoveUnanswered(_ w: WindowInfo, _ d: Delivery) -> ScreenError {
    func some(_ n: Int, _ what: String) -> String { "\(n) \(what)\(n == 1 ? "" : "s")" }
    let sent = d.typed > 0 ? some(d.typed, "character") : some(d.combosSent, "key combination")
    return ScreenError(.failed, "\(w.app) did not say what has its keyboard focus after \(sent), so whether a password field has it is not known and the remaining keys were not sent; read the window before sending the rest",
                       retryable: false, extra: ["reason": "focus_unknown"])
  }

  /// Text that went out and does not show in the one-line field it was meant for. It may have happened somewhere,
  /// so nothing sends it again by another path, and the caller reads the window first. After a paste the reply
  /// names the one route that does not paste, for a field that takes keys and no paste. `selectedFirst`: what the
  /// field held was selected before it, as for a value that replaces what the field holds, and how (selectedFirst).
  /// For keys, `movedTo` and `strayedTo` are what a look found (keyboardSeen): the refusal then names where the
  /// text may be in place of "somewhere else".
  static func typedNowhere(pasted: Bool, selectedFirst: FieldSelection? = nil, app: String = "", movedTo: String? = nil,
                           strayedTo: String? = nil) -> ScreenError {
    let seen = pasted ? nil : keyboardSeen(app: app, movedTo: movedTo, strayedTo: strayedTo)
    let what = pasted ? "Edit > Paste was pressed and the field reads as it did before: the text went somewhere else or was not taken"
                      : "the keys were sent and the field reads as it did before: " + (seen.map { "\($0), so the text may have gone there" } ?? "the text went somewhere else or was dropped")
    let next = pasted ? "read the window, and send it again with method event only if the text is nowhere in it"
                      : "read the window before typing again"
    var extra: JSON = ["reason": "delivery_unknown"]
    if pasted { extra["fallback"] = "paste" }
    return ScreenError(.failed, "\(what); \(next)\(Self.selectedFirst(selectedFirst))", retryable: false, extra: extra)
  }

  /// What a refusal for input that does not show adds when what the field held was selected before that input, so
  /// that it names everything that was sent. A Select All goes to whatever has the keyboard. What it selected was
  /// replaced by what followed, if that went there too, and is still selected if it did not, so that the next
  /// key would replace it. A selection made through the field itself is in that field alone.
  static func selectedFirst(_ how: FieldSelection?) -> String {
    switch how {
    case nil: return ""
    case .selectAll?: return "; Select All was pressed first, so what it selected was replaced by what followed or is still selected"
    case .ownRange?: return "; what the field holds was selected first through the field itself, and may still be selected"
    }
  }

  /// The failure for a field that changed and does not hold what was typed. Lengths only, never the text. In the
  /// `grew` and `lost` cases `expected_length` is an upper bound (what the field held plus what was typed), not the
  /// length of the text, which is `typed_length`. `movedTo` is the element the app names as its keyboard focus now,
  /// by role and label, when that is not the field: the keys went on to it, so that is what the reply says in place
  /// of a guess about Text Replacement. `strayedTo` is the element it named at a look while the keys went, when it
  /// names the field again by now.
  static func valueMismatch(expected: String, actual: String, _ wrong: TypedReadback.Mismatch, app: String = "", movedTo: String? = nil,
                            strayedTo: String? = nil) -> ScreenError {
    let e: ScreenError
    switch wrong {
    case .differs: e = valueMismatch(expected: expected, actual: actual)
    case .grew(let most): e = valueMismatch(expected: expected, actual: actual, maxExpected: most)
    case .lost(let most):
      let typed = normalizeLineEnds(expected).count, now = normalizeLineEnds(actual).count
      e = ScreenError(.failed, "the field changed and does not hold the typed text (\(now) chars now, \(typed) typed); keys were dropped, or input formatting or macOS Text Replacement altered them",
                      retryable: false, extra: ["reason": "value_mismatch", "expected_length": most, "actual_length": now, "typed_length": typed])
    }
    guard let seen = keyboardSeen(app: app, movedTo: movedTo, strayedTo: strayedTo), let cut = e.detail.range(of: "; ") else { return e }
    let cause = "\(seen), so part of the text may have gone there; read the window before typing again"
    return ScreenError(e.code, String(e.detail[..<cut.upperBound]) + cause, retryable: e.retryable, extra: e.extra)
  }

  /// Where a look found the keyboard when it was not on the field the text was for, in the words of a refusal:
  /// `movedTo` is the element the app names as its keyboard focus now, `strayedTo` one it named at a look while the
  /// keys went. Each is named by role and label, a password field only as that. Nil when no look named another
  /// element.
  static func keyboardSeen(app: String, movedTo: String?, strayedTo: String?) -> String? {
    guard let other = movedTo ?? strayedTo else { return nil }
    return movedTo != nil ? "\(app) now has its keyboard focus on \(other)" : "\(app) had its keyboard focus on \(other) while the text was typed"
  }

  /// The refusal for a text sent with no element named while the look at what has the keyboard failed: the app did
  /// not say which element has its focus, or what it named does not say what it is. A password field may have the
  /// keyboard, and only a look that was answered says that none has. Nothing was typed, and nothing of the act
  /// went before the look, so the same call may be sent again: it looks again. The way that needs no such look is
  /// named too, which is the field by its ref.
  static func keyboardUnread(_ w: WindowInfo) -> ScreenError {
    ScreenError(.failed, "\(w.app) did not say what has its keyboard focus, so whether a password field has it is not known and nothing was typed; it may be busy, so send the call again, or name the field by its ref",
                retryable: true, extra: ["reason": "focus_unknown"])
  }
}
