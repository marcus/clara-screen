// A value put into a field with set_value, and whether the field that was aimed at holds it afterwards. Pure
// decisions: what a read-back says, which ways a value can go for a role and a method, and where a write went when
// its own field did not get it. The runner's glue is `setValue` in Runner.swift.
import Foundation

// MARK: what the field says afterwards

/// How a value read from a control compares with the text it was given.
public enum ValueMatch {
  static func isToggle(role: String, subrole: String) -> Bool {
    ValueCoercion.toggleRoles.contains(role) || subrole == "AXSwitch" || subrole == "AXToggle"
  }

  /// Whether a control of this role has a value that can be set against a text: a field's text, a slider's or a
  /// stepper's number, a checkbox's state. Never a password field, whose value is not read.
  public static func compares(role: String, subrole: String = "", secure: Bool) -> Bool {
    if secure { return false }
    return AXTree.textRoles.contains(role) || ValueCoercion.numberRoles.contains(role) || isToggle(role: role, subrole: subrole)
  }

  /// The same value. Text is compared with its line ends made alike, since fields store them their own way. A
  /// checkbox or a switch is compared as on or off, so "true" written and "1" read agree; a slider or a stepper as
  /// a number, so "5" written and "5.0" read agree.
  public static func same(_ a: String, _ b: String, role: String, subrole: String = "") -> Bool {
    if TypedReadback.lines(a) == TypedReadback.lines(b) { return true }
    if isToggle(role: role, subrole: subrole) {
      guard let x = ValueCoercion.flag(a), let y = ValueCoercion.flag(b) else { return false }
      return x == y
    }
    guard ValueCoercion.numberRoles.contains(role),
          let x = Double(a.trimmingCharacters(in: .whitespaces)), let y = Double(b.trimmingCharacters(in: .whitespaces)) else { return false }
    return x == y
  }
}

/// What the field that was aimed at holds after a write, set against what was asked for.
public enum ValueVerdict: Equatable {
  /// It reads as the value that was asked for.
  case holds
  /// It reads as it did before, and that is not the value: the write changed nothing here.
  case ignored
  /// It holds something else now.
  case other
  /// Nothing to compare: a password field, a control whose value is neither text, a number nor a state, or a read
  /// that gave nothing.
  case unreadable

  /// `before` is what the field read before anything was sent, nil when that is not known. A field that does not
  /// hold the value and whose earlier value is not known is `other`: nothing shows that it was left alone.
  public static func judge(before: String?, after: String?, wanted: String, role: String, subrole: String = "") -> ValueVerdict {
    guard let after else { return .unreadable }
    if ValueMatch.same(after, wanted, role: role, subrole: subrole) { return .holds }
    guard let before else { return .other }
    // An editor that makes a paragraph of each line reads every line break twice. Only in a field that changed: one
    // that read so all along may hold those line breaks.
    if role == "AXTextArea", wanted.contains(where: \.isNewline), !ValueMatch.same(after, before, role: role),
       TypedReadback.lines(after) == TypedReadback.paragraphs(wanted) { return .holds }
    return ValueMatch.same(after, before, role: role, subrole: subrole) ? .ignored : .other
  }
}

/// Where a value went when the field it was written to does not hold it. In a WebKit page a value written to one
/// input goes to whichever input has the page's focus.
public enum WriteLanding: Equatable {
  /// Nothing that was read holds it.
  case unknown
  /// The field the app named as its focus holds it now and did not before.
  case elsewhere

  /// `rivalBefore` and `rivalAfter` are that other field's value before and after the write; nil is a field that
  /// was not there or could not be read. One that could not be read before proves nothing: it may have held the
  /// value all along.
  public static func judge(verdict: ValueVerdict, wanted: String, rivalBefore: String?, rivalAfter: String?, rivalRole: String) -> WriteLanding {
    guard verdict == .ignored || verdict == .other, let rivalBefore, let rivalAfter else { return .unknown }
    let has = ValueMatch.same(rivalAfter, wanted, role: rivalRole), had = ValueMatch.same(rivalBefore, wanted, role: rivalRole)
    return has && !had ? .elsewhere : .unknown
  }
}

// MARK: which way a value goes

/// A way a value is put into a field.
public enum ValueWay: Equatable {
  /// An AXValue write, typed for the control.
  case value
  /// The same write as the other kind of value a number input can take: its text for its number, or the reverse.
  case otherKind
  /// The field's whole text selected and replaced through accessibility. An app handles it as an edit.
  case selection
  /// The keyboard: Select All, then Edit > Paste or the keys.
  case keys
}

public enum ValueLadder {
  /// Whether text can be typed into a control of this role: a text field, a text area, a combo box or a stepper's field.
  public static func takesKeys(role: String, secure: Bool) -> Bool { !secure && AXTree.confirmRoles.contains(role) }

  /// The ways a set_value tries for a field, in order. Each is followed by a read of the field, and the first that
  /// leaves the value there ends it.
  ///
  /// - A password field keeps the one write it has always had: it is never read back, pasted into or typed into here.
  /// - `event` is the keyboard alone, for a control that takes typed text.
  /// - A text area outside web content is a document's text view more often than not. A value write there is not
  ///   an edit to the app (TextEdit closes such a document without asking to save), so its text is replaced
  ///   through the selection first, which is one.
  /// - A text field gets the value write, and under `auto` or `foreground` the repairs for one that acknowledges
  ///   the write and keeps its text, as WebKit inputs do: the selection, then the keyboard.
  /// - A number control gets the write as the kind of value it holds, then as the other kind: a web number input
  ///   holds text and is emptied by a number.
  public static func ways(method: InputMethod, role: String, secure: Bool, inWeb: Bool) -> [ValueWay] {
    if secure { return [.value] }
    let keys = takesKeys(role: role, secure: secure)
    if method == .event, keys { return [.keys] }
    let repairs = method == .auto || method == .foreground
    var ways: [ValueWay]
    if role == "AXTextArea", !inWeb { ways = [.selection, .value] }
    else if AXTree.textRoles.contains(role) { ways = repairs ? [.value, .selection] : [.value] }
    else if ValueCoercion.numberRoles.contains(role) { ways = [.value, .otherKind] }
    else { ways = [.value] }
    if keys, repairs { ways.append(.keys) }
    return ways
  }

  /// Plain text controls that can safely take a background press or caret write to move a web page's focus.
  /// Excludes combo boxes (whose press can open a list) and password fields.
  public static let plainTextRoles: Set<String> = ["AXTextField", "AXTextArea", "AXSearchField"]

  /// Whether a field in web content is pressed before a value is written to it. WebKit sends a value written to an
  /// input to whichever field has the page's focus, or nowhere, and a press moves that focus to the field without
  /// bringing its app forward. Only a plain field that offers the press and does not say it has the focus: a combo
  /// box's press can open its list, and a password field is not touched here.
  public static func pressesFirst(role: String, secure: Bool, inWeb: Bool, focused: Bool?, actions: [String]) -> Bool {
    inWeb && !secure && focused != true && plainTextRoles.contains(role) && actions.contains("AXPress")
  }

  /// What to do about a control that kept its value, in a few words for the refusal.
  public static func hint(role: String, subrole: String = "", actions: [String], method: InputMethod) -> String {
    if ValueMatch.isToggle(role: role, subrole: subrole) { return "use action check or uncheck" }
    if actions.contains("AXIncrement") || actions.contains("AXDecrement") {
      return "use its increment and decrement actions, or arrow keys once it has the keyboard"
    }
    if takesKeys(role: role, secure: false) {
      return method == .ax ? "send it with method auto or event, which can type it" : "type it with act type and this target"
    }
    return "read the element before trying another way"
  }

  /// What the refusal of a set_value names in place of a write the control refuses outright: its value is
  /// read-only, and nothing was written. A `type` adds to what a field holds and `keys` carry no value, so neither
  /// replaces one. A control that takes typed text gets the same call by the keyboard, which selects what it
  /// holds and types over it, with the condition that it takes typing: an editor that keeps its value from
  /// accessibility does, and a field that is read-only for the person does not. A password field is never typed
  /// into by a set_value, so for it the sentence names a `type` and says what that does. Any other control gets
  /// what `hint` names for it.
  public static func insteadOfWrite(role: String, subrole: String = "", actions: [String], secure: Bool) -> String {
    if secure { return "Type it by the field's ref instead: keys add to what the field holds" }
    if takesKeys(role: role, secure: false) { return "Where it takes typing, send the value with method event, which selects what the field holds and types over it; a type would add to it" }
    let words = hint(role: role, subrole: subrole, actions: actions, method: .auto)
    return words.prefix(1).uppercased() + words.dropFirst()
  }
}

// MARK: the runner's refusals

/// How what a field held was selected before the keys of a set_value (Runner.selectField): by the app's Select
/// All, which goes to whatever has the keyboard, or through the field's own selection, which reaches that field
/// and nothing else.
public enum FieldSelection: Equatable { case selectAll, ownRange }

/// Why a Select All could not be shown to have selected the field it was meant for (Runner.selectField).
public enum SelectionDoubt: Equatable {
  /// The field reports no text selection, so nothing it could report afterwards would show it. No Select All went.
  case unreported
  /// It reported the whole of its text selected beforehand and kept that when its caret was moved. No Select All went.
  case kept
  /// Select All went, and the field does not report the whole of its text selected.
  case unshown
  /// Select All went, and the app, which named the field as its keyboard focus before, does not name it after.
  case unnamed
  /// Select All went, and the app names another element as its keyboard focus after it: that one, by role and label.
  case wentElsewhere(String)
}

extension Runner {
  /// The refusal for a control that reads as it did before a write, with nothing else sent. The write was seen to
  /// change nothing, and the same call would be ignored the same way, so it is not one to send again: the refusal
  /// names the other way that is left, which is safe to try. In a web page the value may sit in a field that could
  /// not be told (the one with the page's focus), and the refusal says so.
  static func writeIgnored(_ info: NodeInfo, method: InputMethod, inWeb: Bool = false) -> ScreenError {
    let hint = ValueLadder.hint(role: info.role, subrole: info.subrole, actions: info.actions, method: method)
    let page = inWeb && AXTree.textRoles.contains(info.role) ? "; a web page can put a written value in the field that has its focus, so read the page too" : ""
    return ScreenError(.failed, "\(called(info)) did not take the value: it reads as it did before, and nothing else was sent; \(hint)\(page)",
                       retryable: false, extra: ["reason": "write_ignored"])
  }

  /// The refusal for a slider, a stepper or a checkbox that changed and does not hold what was sent: it snapped to
  /// a step or a limit, or the write emptied it (a web number input given the wrong kind of value). Sending it
  /// again changes nothing. `empty` is the one thing said about what it holds now.
  static func holdsAnother(_ info: NodeInfo, empty: Bool) -> ScreenError {
    let how = empty ? "it is empty now" : "it may keep to steps or limits"
    return ScreenError(.failed, "\(called(info)) changed and does not hold the value that was sent (\(how)); read it before sending another",
                       retryable: false, extra: ["reason": "value_mismatch"])
  }

  /// The refusal for keys, or a paste, that went to a text view or a stepper's field which reads as it did before.
  /// Such a control need not show what goes into it, so the text may be there; nothing may send it again. It names
  /// what was sent: the paste where one was pressed (never keys after it), and a Select All that went first. For
  /// keys, `movedTo` and `strayedTo` are what a look found (keyboardSeen): the refusal then also names the other
  /// place the text may be. The control may hold it all the same, so both are said.
  static func keysUnseen(_ info: NodeInfo, pasted: Bool = false, selectedFirst: FieldSelection? = nil, app: String = "", movedTo: String? = nil,
                         strayedTo: String? = nil) -> ScreenError {
    var extra: JSON = ["reason": "delivery_unknown"]
    if pasted { extra["fallback"] = "paste" }
    let seen = pasted ? nil : keyboardSeen(app: app, movedTo: movedTo, strayedTo: strayedTo)
    let what = pasted ? "Edit > Paste was pressed and \(called(info)) reads as it did before; not every control shows what is pasted into it"
                      : "the keys were sent and \(called(info)) reads as it did before; not every control shows what is typed into it"
                        + (seen.map { ", but \($0) and the text may have gone there" } ?? "")
    return ScreenError(.failed, "\(what), so read the window before sending anything more\(Self.selectedFirst(selectedFirst))", retryable: false, extra: extra)
  }

  /// The refusal for a value that went into another field of a web page than the one it was written to. Nothing
  /// more is sent: the other field has lost what it held, and the caller has to see that before going on.
  static func wroteElsewhere(field: NodeInfo, other: NodeInfo) -> ScreenError {
    let there = called(other), here = called(field)
    return ScreenError(.failed, "the value went into \(there), which has the page's focus, and not into \(here): \(there) holds it now in place of what it had. Put \(there) right, then click \(here) and send the value again",
                       retryable: false,
                       extra: ["reason": "wrong_field", "landed_in": ["role": AXTree.shortRole(other.role), "label": AXTree.clean(AXTree.displayLabel(other), 40)]])
  }

  /// The same refusal for a field that was not seen before the write: the app names it as its keyboard focus only
  /// afterwards, as it does where a page moved its focus while the value was on its way. The field that was aimed
  /// at reads as it did before, and the other one holds the value. What that one held before was never read, so
  /// the sentence says what was seen and what it leaves open, and nothing of what either field holds.
  static func wroteElsewhereSeenAfter(_ w: WindowInfo, field: NodeInfo, other: NodeInfo) -> ScreenError {
    let there = called(other), here = called(field)
    return ScreenError(.failed, "\(here) reads as it did before the value was written, and \(w.app) now has its keyboard focus on \(there), which holds the value: it went there, unless \(there) held the same text before. Nothing more was sent. Read the page and put \(there) right, then click \(here) and send the value again",
                       retryable: false,
                       extra: ["reason": "wrong_field", "landed_in": ["role": AXTree.shortRole(other.role), "label": AXTree.clean(AXTree.displayLabel(other), 40)]])
  }

  /// The refusal for a value an accessibility write did not leave in the field, when the keyboard could not take
  /// over: `why` is what stopped the keys before any went. Its code, its reason and whether the same call may be
  /// sent again are `why`'s, since they say what to do next: `needs_foreground` means that with the window in
  /// front the keys can go, and a refusal that would be the same every time (the field refuses focus, it reports
  /// no selection) stays one. Where `why` names no reason it is `write_ignored`. Lengths only.
  ///
  /// `sent`: the keys sent input of their own before `why` stopped them (sentBesidesTheWrite). `write_ignored` says
  /// that nothing went besides the write, so it is not the reason then. A `why` that names none after such input
  /// is a window that stopped being the app's key window once the field was clicked: what the click did is not
  /// known, which is `delivery_unknown`. The same call is not one to send again, and the sentence says to read the
  /// window, after `why`'s own words, which were written for a call that had sent nothing.
  static func notTyped(_ info: NodeInfo, verdict: ValueVerdict, expected: String, actual: String?, why: ScreenError, sent: Bool = false) -> ScreenError {
    var extra = why.extra
    var again = why.retryable ?? (why.code == .needsForeground)
    var first = ""
    let what: String
    if verdict == .other, let actual {
      extra["expected_length"] = normalizeLineEnds(expected).count
      extra["actual_length"] = normalizeLineEnds(actual).count
      what = "does not hold the value after the accessibility write"
    } else {
      if extra["reason"] == nil {
        extra["reason"] = sent ? "delivery_unknown" : "write_ignored"
        if sent { again = false; first = "; input went for the keyboard before that, so read the window before sending anything more" }
      }
      what = "did not take the accessibility write"
    }
    return ScreenError(why.code, "\(called(info)) \(what), and it could not be typed instead: \(why.detail)\(first)", retryable: again, extra: extra)
  }

  /// Whether a `set_value` sent input besides its accessibility writes and before any of its text: a Select All
  /// (or the Delete of an empty value) that went as a key or by its menu item, a click for the keyboard, the
  /// field's own selection written. Each is on the refusal as a count or a mark (`combos_sent`, `focus_click`,
  /// `selection_written`). The reason `write_ignored` and the words "nothing else was sent" are never said beside
  /// one of them: a caller reads both as leave to send the value another way, and after any of these something is
  /// selected, or the keyboard is somewhere new.
  static func sentBesidesTheWrite(_ d: Delivery, _ extra: JSON) -> Bool {
    d.combosSent > 0 || extra["focus_click"] != nil || d.selectionWritten
  }

  /// What a refusal that comes between the selection of what a field holds and the text that was to replace it
  /// says the act has left behind (Runner.holdTheWrite): the selection. A Select All selected whatever has the
  /// keyboard, so the window is read. A selection written to the field is in that field alone.
  static func selectedNotReplaced(_ how: FieldSelection) -> String {
    switch how {
    case .selectAll: return "Select All was pressed before that and no text followed, so what it selected is still selected: read the window before sending anything more"
    case .ownRange: return "What the field holds was selected through the field itself before that and no text followed, so it may still be selected: read the field before typing into it"
    }
  }

  /// The refusal for a field whose text could not be shown to be selected, so that keys would replace it and
  /// nothing else (SelectionDoubt). What follows a Select All replaces everything in whatever has the keyboard,
  /// so nothing followed. The same call would end the same way, so it is not one to send again, and each case
  /// names what to do: the field's other actions, a click on it, or a read of the window once a Select All went.
  /// `appNamesIt`: the app names the field as its keyboard focus, for a field that is asked for its own selection
  /// all the same (a stepper's), so that the sentence does not say the app is silent about it.
  static func selectionUnconfirmed(_ w: WindowInfo, _ info: NodeInfo, _ doubt: SelectionDoubt, by how: FieldSelection = .selectAll,
                                   appNamesIt: Bool = false) -> ScreenError {
    let field = called(info)
    let what: String
    switch doubt {
    // The field's text was selected through the field itself, and the keyboard is not where it was. That selection
    // is in the field alone, so nothing waits to be replaced anywhere else, and another way may still go.
    case .unnamed where how == .ownRange:
      what = "\(w.app) named \(field) as its keyboard focus before its text was selected and does not after it, so nothing was typed; click \(field) and send the value again, or send it with method foreground"
    case .wentElsewhere(let other) where how == .ownRange:
      what = "after the text in \(field) was selected \(w.app) has its keyboard focus on \(other), not on \(field), so nothing was typed; click \(field) and send the value again, or send it with method foreground"
    case .unreported where !AXTree.textRoles.contains(info.role):
      what = "\(field) reports no text selection, so what it holds could not be selected and typed over; nothing was typed; \(ValueLadder.hint(role: info.role, subrole: info.subrole, actions: info.actions, method: .auto))"
    case .unreported:
      what = "\(w.app) does not say that \(field) has the keyboard, and \(field) reports no text selection that would show it, so no Select All was pressed and nothing was typed; click \(field) and send the value again"
    case .kept:
      what = "\(field) reported its text selected before any Select All and kept that when its caret was moved, so a Select All could not be shown to reach it; none was pressed and nothing was typed; click \(field) and send the value again"
    // A stepper's field is asked for its own selection whatever the app names, since the app naming it does not
    // show that it edits text. Where the app does name it the Select All went to it and selected nothing it
    // reports, so a click would change nothing: the way on is what the control offers besides typing.
    case .unshown where appNamesIt:
      what = "\(w.app) names \(field) as its keyboard focus, and \(field) did not show its text selected after Select All, so nothing was typed over it; read the window, then \(ValueLadder.hint(role: info.role, subrole: info.subrole, actions: info.actions, method: .auto))"
    case .unshown:
      what = "\(w.app) does not say that \(field) has the keyboard, and \(field) did not show its text selected after Select All, so nothing was typed over it; read the window, then click \(field) and send the value again"
    case .unnamed:
      what = "\(w.app) named \(field) as its keyboard focus before Select All and does not after it, so nothing was typed; read the window, then click \(field) and send the value again"
    case .wentElsewhere(let other):
      what = "after Select All \(w.app) has its keyboard focus on \(other), not on \(field), so nothing was typed; read the window before sending anything more"
    }
    return ScreenError(.failed, what, retryable: false, extra: ["reason": "selection_unconfirmed"])
  }

  /// The refusal for a field whose text could not be selected because the app has no Select All to press: a
  /// browser that is not in front disables it. Nothing was typed, and with the window in front the same call
  /// works, so it is one to send again that way. `ownSelectionTried`: the field's own selection was tried first
  /// (Runner.selectOwnText) and could not be shown to hold the whole of its text, which has changed a selection
  /// at most.
  static func noSelectAll(_ w: WindowInfo, _ info: NodeInfo, ownSelectionTried: Bool) -> ScreenError {
    let field = called(info)
    let what = ownSelectionTried
      ? ", and the text in \(field) could not be shown to be selected through the field itself either, so it could not be replaced"
      : ", so the text in \(field) could not be replaced"
    return ScreenError(.needsForeground, "\(w.app) has no Select All to press in the background\(what); nothing was typed; retry with method foreground",
                       retryable: true, extra: ["reason": "no_select_all"])
  }

  /// The refusal for a field that does not hold the text when it is to be submitted (`confirm`): nothing was
  /// submitted. Its reason is what a caller may do next, from what went before it. Keys or a paste went and do not
  /// show: the text may be somewhere, so it is `delivery_unknown`, and nothing sends it again. Nothing but an
  /// accessibility write went and the field reads as it did before: `write_ignored`, and another way may put the
  /// text there. A field that changed and holds something else names no reason, as before: the write arrived in
  /// some form, or shows late, and the window is read first. A press for the page's focus or a click for the
  /// keyboard that went on the way is named too. The first words are the ones an older host reads.
  ///
  /// `write_ignored` and its sentence are for the write alone, so they are decided from all that the act sent, and
  /// the act passes all of it in. Key combinations are keys (`combos`: the Select All and the Delete that carry an
  /// empty text, as keys or by their menu items), and with them the reason is `delivery_unknown`, as after typed
  /// keys or a paste: a field can read empty for a moment after the Delete and hold its text again by the time of
  /// this check, with no write sent at all under method event. A click for the keyboard, or the field's own
  /// selection written (`selected`), with no key after it is named in the sentence, with no reason, and the window
  /// is read first. The keys that repair a write answer for themselves where they were refused after input of
  /// their own (Runner.setValue), so that refusal does not get here.
  static func notSubmitted(_ info: NodeInfo, before: String?, now: String?, wanted: String, keysWent: Bool, pressed: Bool, clicked: Bool,
                           combos: Int = 0, selected: Bool = false) -> ScreenError {
    var extra: JSON = [:]
    var known = ""
    if keysWent || combos > 0 {
      extra["reason"] = "delivery_unknown"
      known = ": keys or a paste were sent for it and do not show, so read the window before sending anything more"
    } else if clicked || selected {
      var went: [String] = []
      if clicked { went.append("the field was clicked for the keyboard") }
      if selected { went.append("the field's text was selected through the field itself") }
      known = ": \(went.joined(separator: ", ")), and no key followed, so read the window before sending anything more"
    } else if ValueVerdict.judge(before: before, after: now, wanted: wanted, role: info.role, subrole: info.subrole) == .ignored {
      extra["reason"] = "write_ignored"
      known = ": \(called(info)) reads as it did before the write, and nothing else was sent"
    }
    if pressed { extra["focus_press"] = true }
    if clicked { extra["focus_click"] = true }
    return ScreenError(.failed, "the field did not accept the text; nothing was submitted\(known)", retryable: extra["reason"] == nil ? nil : false, extra: extra)
  }

  /// What a refusal between the input of an act and its confirm says the act has left behind: a stop, the lock, the
  /// person's own input or a lease that ran out came after the value or the text went and before it was submitted.
  /// It does not say that the field holds it, which was not looked at yet.
  static func sentNotSubmitted(_ op: ActOp) -> String {
    "The \(op == .setValue ? "value" : "text") was sent before that and nothing was submitted, so read the field before sending it again"
  }

  /// The refusal for a write that would reach a password field: the app names one as its focus, and a web page
  /// sends a written value to the field with the focus. Nothing was written. The same call would be stopped again,
  /// with the window in front too, so it is not one to send again, and it names the click that moves the focus.
  static func focusOnPassword(_ w: WindowInfo, _ info: NodeInfo) -> ScreenError {
    ScreenError(.failed, "\(w.app) has its keyboard focus in a password field, where a value written to \(called(info)) in a web page would go; nothing was written. Click \(called(info)) first, then send the value again",
                retryable: false, extra: ["reason": "secure_field"])
  }

  /// The refusal for a write that would go into another field of the page: the app names that field as its focus,
  /// the field that was aimed at does not say that it has the page's focus, and the page's engine sends a written
  /// value to the field with that focus. Nothing was written, so the other field keeps what it holds. The same
  /// call would be stopped again, with the window in front too, so it names the click that moves the focus. Both
  /// fields are named by role and label, never by what they hold.
  static func focusOnAnotherField(_ w: WindowInfo, field: NodeInfo, other: NodeInfo) -> ScreenError {
    ScreenError(.failed, "\(w.app) has its keyboard focus on \(called(other)), where a value written to \(called(field)) in a web page would go; nothing was written. Click \(called(field)) first, then send the value again",
                retryable: false, extra: ["reason": "focus_elsewhere"])
  }

  /// The refusal for a write in a web page while the look at what else has the keyboard there failed: the app did
  /// not say which element has its focus, or what it named does not say which window it is in or what it is. A
  /// look that failed is not a look that found no other field. Where what is written goes to the field with the
  /// page's focus it could land in a password field, or over what another field holds, so nothing is written. The
  /// same call looks again, so it may be sent again. `text`: text was to be written through accessibility, by a
  /// `type` with method ax, and not a value. `named`: the app did name an element, and that one did not say where
  /// or what it is, as an element that is in no window does not (a menu, a list that floats over the page).
  static func focusLookFailed(_ w: WindowInfo, _ field: NodeInfo, text: Bool, named: Bool) -> ScreenError {
    let look = named ? "\(w.app) names an element as its keyboard focus that does not say which window it is in or what it is"
                     : "\(w.app) did not say which element has its keyboard focus in window \(w.id)"
    let next = named ? "read the window, then send the call again" : "it may be busy, so send the call again"
    return ScreenError(.failed, "\(look), so where \(text ? "text" : "a value") written in this page would go is not known, and nothing was written to \(called(field)); \(next)",
                       retryable: true, extra: ["reason": "focus_unknown"])
  }

  /// The refusals for text written through accessibility to a field of a web page (`type` with method ax) that
  /// would go elsewhere, in the words of the ones a value gets (focusOnPassword, focusOnAnotherField). Nothing was
  /// written, and the same call would be stopped again, so each names the click that moves the page's focus.
  static func textOnPassword(_ w: WindowInfo, _ info: NodeInfo) -> ScreenError {
    ScreenError(.failed, "\(w.app) has its keyboard focus in a password field, where text written to \(called(info)) in a web page would go; nothing was written. Click \(called(info)) first, then send the text again",
                retryable: false, extra: ["reason": "secure_field"])
  }

  static func textOnAnotherField(_ w: WindowInfo, field: NodeInfo, other: NodeInfo) -> ScreenError {
    ScreenError(.failed, "\(w.app) has its keyboard focus on \(called(other)), where text written to \(called(field)) in a web page would go; nothing was written. Click \(called(field)) first, then send the text again",
                retryable: false, extra: ["reason": "focus_elsewhere"])
  }

  /// The refusal for text written through accessibility to a password field of a web page whose focus is not
  /// known to be on it. The text is a secret, and it would go into the field that has that focus, which can be one
  /// that shows what it holds. Nothing was written. The field is called a password field and nothing else, and the
  /// text is in no part of the refusal.
  static func secretTextWithoutThePagesFocus(_ w: WindowInfo) -> ScreenError {
    ScreenError(.failed, "the password field does not have the page's focus as far as \(w.app) says, and text written in this page goes to the field that has it, where it could be seen: nothing was written. Click the password field, then send this again",
                retryable: false, extra: ["reason": "focus_elsewhere"])
  }

  /// The refusal for the keys of a set_value into a web page when a password field keeps the keyboard: the app
  /// goes on naming one as its focus after the field was focused, and clicked where a click could go. No key
  /// went, since keys go to what has the keyboard. It does not name method foreground, as the refusal for any
  /// other element that keeps the keyboard does: that way writes the value first, and the write is stopped for
  /// the same password field before anything is sent (focusOnPassword), with the window in front too. So it is
  /// that stop's refusal, by its reason and its click. `clicked`: a click went for the keyboard and changed
  /// nothing, which is input, so the window is read before anything else.
  ///
  /// The same holds in a page of a WebKit browser that is not in front, where the field's focus is not written at
  /// all because that write brings the browser forward. The refusal for that names method foreground too, and a
  /// click on the field. With a password field holding the keyboard the click is the way to name: the foreground
  /// writes the value first, and that write is stopped for the same password field where it keeps the keyboard
  /// past the field's press. So this refusal stands in its place. `focusAsked` is false there: the app was not
  /// asked to move its focus, so it is said to have it in the password field, not to have kept it there.
  static func keysBesidePassword(_ w: WindowInfo, _ info: NodeInfo, clicked: Bool, focusAsked: Bool = true) -> ScreenError {
    var extra: JSON = ["reason": "secure_field"]
    if clicked { extra["focus_click"] = true }
    let field = called(info)
    let next = clicked ? "\(field) was clicked once for the keyboard, so read the window before sending anything more"
                       : "Click \(field) first, then send the value again"
    return ScreenError(.failed, "\(w.app) \(focusAsked ? "kept" : "has") its keyboard focus in a password field, where the keys of a value for \(field) would go; nothing was typed. \(next)",
                       retryable: false, extra: extra)
  }

  /// The refusal for a field that turned into a password field when the keyboard, or the page's focus, was put on
  /// it. It was named as a text field. What goes into a password field is never pasted, read back or named in a
  /// reply, so nothing is typed or written on the strength of the earlier read, and nothing is read from it. The
  /// focus write, the click or the press is all that went. It is called a password field and nothing else, since
  /// its label can say whose password it is. A second look at the window shows it for what it is now.
  static func becamePassword(written: Bool, clicked: Bool, pressed: Bool = true) -> ScreenError {
    var extra: JSON = ["reason": "secure_field"]
    if clicked { extra["focus_click"] = true }
    let what = written ? (pressed ? "the field became a password field when it was pressed for the page's focus, so nothing was written to it"
                                  : "the field became a password field when it took the page's focus, so nothing was written to it")
                       : "the field became a password field when it took the keyboard, so nothing was typed into it"
    return ScreenError(.failed, "\(what). Read the window again, and send this again only if it is meant for a password field", retryable: false, extra: extra)
  }

  /// The refusal for a field that could not be read after the keyboard, or the page's focus, was put on it. A page
  /// can turn a field into a password field as it takes the focus, and a field that does not answer then is not one
  /// that is known to be none: a failed look is not a no. So nothing is typed or written on the strength of the
  /// earlier read. The focus write, the click or the press is all that went. The same call would not look again,
  /// since the field has the focus by now, so it is not retryable and the window is read first. After a click input
  /// went and what it did is not known (`delivery_unknown`, with `focus_click`); otherwise the reason is
  /// `focus_unknown`.
  static func fieldUnread(_ step: FocusStepTaken) -> ScreenError {
    var extra: JSON = ["reason": step == .clickedForKeys ? "delivery_unknown" : "focus_unknown"]
    if step == .clickedForKeys { extra["focus_click"] = true }
    let what: String
    switch step {
    case .pressed: what = "the field could not be read after it was pressed for the page's focus, so nothing was written to it"
    case .focusedForValue: what = "the field could not be read after it was given the page's focus, so nothing was written to it"
    case .focusedForKeys, .clickedForKeys: what = "the field could not be read after it took the keyboard, so nothing was typed into it"
    case .focusedForSubmit(let typed): what = "the field could not be read after it took the keyboard, so nothing was \(typed ? "typed into" : "written to") it and nothing was submitted"
    }
    return ScreenError(.failed, "\(what): whether it is a password field now is not known. Read the window again before sending this again", retryable: false, extra: extra)
  }

  /// The refusal for a field that turned into a password field at the focus write that goes before a value, or a
  /// text, which is submitted. That write is all that went: nothing was written and nothing was submitted.
  ///
  /// A field that had the keyboard already gets no focus write (Runner.focusWrite) and is looked at all the same.
  /// When that one turned is not known, only that it was no password field when it was read for the act, so that is
  /// what the sentence says of it (`focusWritten` false). Nothing went at all.
  static func becamePasswordBeforeSubmit(typed: Bool, focusWritten: Bool) -> ScreenError {
    let when = focusWritten ? "when it took the keyboard" : "after it was read for this"
    return ScreenError(.failed, "the field became a password field \(when), so nothing was \(typed ? "typed into" : "written to") it and nothing was submitted. Read the window again, and send this again only if it is meant for a password field",
                       retryable: false, extra: ["reason": "secure_field"])
  }

  /// The refusal for a value for a password field in a web page whose focus is not known to be on it. Such a page
  /// sends a written value to the field that has its focus, so the secret would go into that field, which can be
  /// one that shows what it holds. Nothing is written. The field is called a password field and nothing else, and
  /// the value is in no part of the refusal.
  static func passwordWithoutThePagesFocus(_ w: WindowInfo) -> ScreenError {
    ScreenError(.failed, "the password field does not have the page's focus as far as \(w.app) says, and a value written in this page goes to the field that has it, where it could be seen: nothing was written. Click the password field, then send this again",
                retryable: false, extra: ["reason": "focus_elsewhere"])
  }
}

/// The step that put the keyboard, or the page's focus, on a field before a look at the field failed.
enum FocusStepTaken: Equatable {
  case pressed                       // pressed for the page's focus, before a value
  case focusedForValue               // caret write for the page's focus, before a value
  case focusedForKeys                // a focus write, before keys or a paste
  case clickedForKeys                // a click, before keys or a paste
  case focusedForSubmit(typed: Bool) // the focus write before a value, or a text, that is submitted
}
