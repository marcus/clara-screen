// What a field says once Edit > Paste was pressed into it, and the refusals for a paste that did not leave its text
// there. A pasted text is held to the rule a typed one is held to (TypedReadback), so that there is one rule for
// text however it went.
import Foundation

/// What a field reads once a paste was pressed into it, set against what it held before and the text.
enum PasteRead: Equatable {
  /// It holds what it held with the text in it.
  case holds
  /// It changed, and not to that: what it holds now, and what is wrong with it.
  case other(now: String, TypedReadback.Mismatch)
  /// It reads as it did before.
  case asBefore
  /// It could not be read, now or before the paste.
  case unread
}

extension Runner {
  /// The wait for a pasted text to show in its field: the time between two looks, how many looks are followed by
  /// another, and how long the part of the wait lasts that is taken with the text still on the pasteboard.
  static var pasteReadGap: TimeInterval { 0.05 }
  static var pasteReadLooks: Int { 10 }
  static var pasteReadTime: TimeInterval { 0.5 }

  /// One look: what a field that reads `now` says about a paste of `text` into a field that read `before`.
  ///
  /// The rule is the one for typed text (TypedReadback.mismatch), asked of a field of any role (`whole`): a paste
  /// puts its text in whole or not at all. That the field changed is not enough. What an app pastes is what the
  /// pasteboard holds when it reads it, and somebody else may have copied by then.
  static func pasteRead(before: String, text: String, now: String?) -> PasteRead {
    guard let now else { return .unread }
    if sameText(now, before) { return .asBefore }
    if let wrong = TypedReadback.mismatch(before: before, typed: text, after: now, role: "", whole: true) {
      return .other(now: now, wrong)
    }
    return .holds
  }

  /// The wait itself, which an act takes in two parts with one count of `pauses` between them. `again` is one look
  /// at the field, and answers whether another look may follow. Looks are 50 ms apart, and ten of them at most are
  /// followed by another, over both parts.
  ///
  /// The first part (`staged`) is taken with the text still on the pasteboard (Runner.paste), so it is also what an
  /// app that reads the pasteboard late is given to find the text there. No pause of it begins once half a second
  /// has passed, so its last look begins within 0.55 s. A look is one read of the field's value, which on the Mac
  /// is three calls (MacPlatform.value): the field's role and its subrole, since a password field's value is never
  /// asked for, and the value. A look the app does not answer takes as long as three calls are given, 6 s as the
  /// helper sets it, and that one is its last. The second part comes once the pasteboard is put back, and takes
  /// the looks that are left: a field can show a moment late what its app took in time.
  private func pasteLooks(_ pauses: inout Int, staged: Bool, _ again: () -> Bool) {
    let began = clock()
    while again(), pauses < Self.pasteReadLooks, !staged || clock() - began < Self.pasteReadTime {
      platform.pause(Self.pasteReadGap)
      pauses += 1
    }
  }

  /// Reads a field once a paste of a typed text was pressed into it, until it holds what it held with the text in
  /// it (pasteLooks). `before` is what the field read before anything was sent. A field that could not be read then
  /// says nothing now, and is not waited for.
  func pasteRead(_ e: P.Element, before: String?, text: String, pauses: inout Int, staged: Bool) -> PasteRead {
    guard let before else { return .unread }
    var read = PasteRead.unread
    pasteLooks(&pauses, staged: staged) {
      read = Self.pasteRead(before: before, text: text, now: platform.value(e))
      return read != .holds
    }
    return read
  }

  /// The first part of that wait for a value that was pasted (set_value): what the field holds, set against the
  /// value asked for, with the text still on the pasteboard. The act reads the field again afterwards, with the
  /// looks that are left, as it does after every way of writing a value.
  func pastedValue(_ e: P.Element, _ info: NodeInfo, wanted: String, since held: String?, pauses: inout Int) -> ValueVerdict {
    guard ValueMatch.compares(role: info.role, subrole: info.subrole, secure: info.secure) else { return .unreadable }
    var verdict = ValueVerdict.unreadable
    pasteLooks(&pauses, staged: true) {
      verdict = ValueVerdict.judge(before: held, after: platform.value(e), wanted: wanted, role: info.role, subrole: info.subrole)
      return verdict != .holds && verdict != .unreadable
    }
    return verdict
  }

  /// The refusal for a field that changed once Edit > Paste was pressed and does not hold what it held with the
  /// text in it. The paste went, so nothing sends the text again and nothing repairs the field. Either the app
  /// pasted something other than the text, because the pasteboard no longer held the text when the app read it, or
  /// the field rewrote what it was given, as one that turns an address into a token or completes an entry does.
  /// Which of the two cannot be told from the field. Lengths only, as for keys (valueMismatch), and never what the
  /// field holds: that can be what somebody copied. The second length is the text's, the one that was meant: how
  /// much the app pasted is not known.
  static func pastedMismatch(expected: String, actual: String, _ wrong: TypedReadback.Mismatch) -> ScreenError {
    var extra = valueMismatch(expected: expected, actual: actual, wrong).extra
    extra["fallback"] = "paste"
    let now = normalizeLineEnds(actual).count, meant = normalizeLineEnds(expected).count
    return ScreenError(.failed, "Edit > Paste was pressed and the field changed, but not to what it held with the text in it (\(now) chars now, \(meant) in the text); the clipboard did not hold the text when the app read it, or the field rewrote what was pasted, so read the field before sending anything more",
                       retryable: false, extra: extra)
  }

  /// The refusal for a paste whose press the app had not answered when the look at the field was over, with the
  /// text not in the field. The pasteboard is given back at that point (`restored`: what was on it is back), since
  /// nothing says when that app will take the press, or whether. If it does, it pastes what the pasteboard holds
  /// then, which is not the text. So nothing is sent after it, and the caller reads the field first.
  /// `selectedFirst` as for the other refusals of input that does not show (typedNowhere).
  static func pasteUnanswered(app: String, restored: Bool, selectedFirst: FieldSelection? = nil) -> ScreenError {
    let when = restored ? "when the clipboard was put back" : "when the wait for it was over"
    return ScreenError(.failed, "Edit > Paste was pressed, and \(app) had not answered it \(when), nor did the field show the text; a paste that comes late pastes what the clipboard holds then, so read the field before anything else\(Self.selectedFirst(selectedFirst))",
                       retryable: false, extra: ["reason": "delivery_unknown", "fallback": "paste"])
  }

  /// A refusal that ends an act before the confirm it asked for says that nothing was submitted.
  static func unsubmitted(_ e: ScreenError, _ a: ActRequest) -> ScreenError {
    a.confirm ? ScreenError(e.code, "nothing was submitted: \(e.detail)", retryable: e.retryable, extra: e.extra) : e
  }
}
