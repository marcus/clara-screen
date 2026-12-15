import Foundation

// The Return of a `confirm`. A field with no confirm action of its own, or one that refuses it outright, is
// submitted by a Return key, and a Return goes to whatever has the app's keyboard. Where that is, the app says. The
// field's own word for its focus does not: an element can say that it is focused without holding the keyboard
// (FieldFocus.judge), and nothing keeps a field under a sheet of its window from saying so. A Return sent on that
// word goes to the sheet, where it can press the default button, and the reply names the field. So the Return goes
// only while the app names the field as its keyboard focus (Runner.keyboardForReturn), and the reply says what the
// app named as it went.

/// Why the Return of a confirm was not sent.
enum ReturnHeld: Equatable {
  /// A window that belongs to the target window has the app's keyboard, and the field is not in it: a sheet over
  /// the content the field is part of.
  case window(Blocker)
  /// The app does not name the field as its keyboard focus. `focus` is what its last answer came to, and `other`
  /// what it names where it names another element, by role and label. `wrote`: whether the field took the focus
  /// that was written to it before that answer. Nil where none was written: the app named the field at one look
  /// and not at the next.
  case notNamed(FieldFocus, other: String?, wrote: Bool?)
  /// The app did not answer which element has its keyboard focus.
  case unread
}

extension Runner {
  /// The window that has the app's keyboard, where that is not the target window but one that belongs to it, and
  /// `e` is known not to be in it: a sheet, and the field is part of the content under it. Keys posted to the app
  /// go to that window, whatever the field says of itself.
  ///
  /// Nil wherever that is not known. The target window has the keyboard itself, or the app names no window. The
  /// field is in the window that has the keyboard: a field of the sheet is the target, and the Return is meant
  /// for it. The field cannot say which window it is in, as one inside a popover cannot, so nothing is concluded
  /// from the window, and the element the app names decides. Or the window is not one a caller can be sent to.
  func windowOver(_ e: P.Element, in w: WindowInfo) -> Blocker? {
    guard let key = platform.focusedWindow(pid: w.pid), key != w.id, platform.ownsFocusedWindow(w) else { return nil }
    let own = platform.elementWindowIDs(e)
    guard !own.isEmpty, !own.contains(key), let window = platform.window(key) else { return nil }
    return Blocker(window: window, modal: true)
  }

  /// Whether a look says that the app has its keyboard on the element: it names the element, or what the element
  /// owns, or, for a text field, something inside it, which is where its text is edited. A page, a group or a row
  /// with the keyboard somewhere inside it does not have the keyboard (focusWrite).
  static func keyboardIsOn(_ focus: FieldFocus, _ watch: FieldWatch<P.Element>, _ info: NodeInfo) -> Bool {
    focus == .onField && !(watch.inside && !AXTree.textRoles.contains(info.role))
  }

  /// Where the app has its keyboard once a focus was written to `field` for a Return. It is asked at once, and
  /// then again every 0.05 s, six times at most, for as long as its answer is not the field (FieldFocus.onField).
  /// A focus write can take a moment to show, whatever the app answered before it, so every other answer is waited
  /// on alike: another element, what the field is inside, and nothing at all. An app that names nothing when it is
  /// first asked may not have got to the write yet. Text that is typed goes on a write such an app took
  /// (FocusStep.next), so the looks before typed text do not wait for that app (settledFieldFocus). A Return does
  /// not go on the write, and without this wait that app would be refused a Return it names the field for a moment
  /// later. An app that does not answer is asked once more and no further: a read that times out takes seconds.
  func focusAfterWrite(_ field: P.Element, pid: Int32, _ watch: inout FieldWatch<P.Element>) -> FieldFocus {
    var focus = fieldFocus(field, pid: pid, &watch), waits = 0, silent = 0
    while focus != .onField, waits < 6 {
      if focus == .unread {
        silent += 1
        if silent > 1 { break }
      }
      platform.pause(0.05)
      waits += 1
      focus = fieldFocus(field, pid: pid, &watch)
    }
    return focus
  }

  /// The refusal for the Return of a confirm that was not sent because the keyboard is not on the field. No key
  /// went. It says what went before the Return and that the Return did not, and `input_sent` beside it says the
  /// same.
  ///
  /// - `first`: the act had sent nothing yet, and nothing is sent for a submit that cannot follow. The refusal
  ///   says that, and never that nothing was submitted, which are a host's words for a value that is written.
  /// - `value`: the act is a set_value. `sent`: something of the act went. `byKeys`: text, or a value, went by
  ///   keys. A value that accessibility wrote leaves the same value however often it is written, and so does a
  ///   Return with no text before it: such a refusal begins with the words a caller reads for a value that is
  ///   written and not submitted. After keys the window is read first, and the refusal is never one to send again.
  ///
  /// A window that has the keyboard is named (`blocked_by`), with the reason a dialog of the app gets (`blocked`):
  /// the way on is in that window, in front as behind. An app that names another element, nothing, or only what
  /// the field is inside is `focus_refused`, as for keys aimed at an element: the same call would end the same
  /// way, and the way on is a click on the field and then the Return alone. An app that did not answer has
  /// refused nothing (`focus_unknown`), and a value that accessibility wrote may be sent again.
  static func returnNotSent(_ why: ReturnHeld, _ w: WindowInfo, _ info: NodeInfo, value: Bool, sent: Bool, byKeys: Bool,
                            foreground: Bool, first: Bool = false) -> ScreenError {
    let name = called(info)
    // Nothing went that the same call would send a second time: a value that accessibility wrote, or nothing at all.
    let safe = first || (!byKeys && (value || !sent))
    var code = ErrorCode.failed, again = false
    let cause: String, reason: String
    // What to do next, after a value that is written and after keys that went. Nil where nothing is known to work.
    var way: String?, afterKeys: String?
    var extra: JSON = [:]
    switch why {
    case .window(let over):
      cause = "\(over.phrase) belongs to window \(w.id) and has the keyboard, so a Return would go to it and not to \(name)"
      way = "Act in window \(over.window.id) first"
      afterKeys = way
      reason = "blocked"
      extra["blocked_by"] = over.json
      // As for keys that a dialog of the app holds back (checkKeyWindow). Once keys went it is a failure, as a
      // keyboard that moved midway is (Runner.act).
      if !foreground, safe { code = .needsForeground }
    case .notNamed(let focus, let other, let wrote):
      let written = wrote == true ? " after a keyboard focus was written to \(name)" : ""
      let what: String
      if wrote == false {
        what = "\(name) refused the keyboard focus that was written to it"
      } else {
        switch focus {
        case .elsewhere: what = "\(w.app) \(wrote == true ? "kept" : "has") its keyboard focus on \(other ?? "another element")\(written)"
        case .around: what = "\(w.app) names only what \(name) is inside as its keyboard focus\(written)"
        case .onField: what = "\(w.app) names an element inside \(name) as its keyboard focus\(written)"
        default: what = "\(w.app) names no element as its keyboard focus\(written)"
        }
      }
      cause = "\(what), and a Return goes to whatever has the keyboard"
      // No pointer event is sent to a password field, so a click is not the way to one.
      if !info.secure {
        way = "Click \(name) and send the Return alone (keys return with no target)" + (foreground ? "" : ", or retry with method foreground")
        afterKeys = "To submit it, click \(name) and send the Return alone (keys return with no target)"
      } else if !foreground {
        way = "Retry with method foreground"
      }
      reason = "focus_refused"
    case .unread:
      cause = "\(w.app) did not answer which element has its keyboard focus, so \(name) is not known to have it"
      way = "\(w.app) may be busy, so send the call again"
      reason = "focus_unknown"
      again = true
    }
    extra["reason"] = reason
    if first {
      let held = value ? "the value was not written" : "the text was not typed"
      return ScreenError(code, "\(cause): \(held), and nothing was sent\(way.map { ". " + $0 } ?? "")", retryable: false, extra: extra)
    }
    if safe {
      let holds = value ? "the value is written, and the Return that submits it was not sent" : "no text was sent, and neither was the Return that submits what the field holds"
      return ScreenError(code, "nothing was submitted: \(holds). \(cause)\(way.map { ". " + $0 } ?? "")", retryable: again, extra: extra)
    }
    let went = value ? "the value was sent by keys" : "the text was sent"
    let read = "Read the window before sending anything again" + (value ? "" : ", since the same call would send the text a second time")
    return ScreenError(code, "\(went), and the Return that submits it was not: \(cause). \(read)\(afterKeys.map { ". " + $0 } ?? "")",
                       retryable: false, extra: extra)
  }
}
