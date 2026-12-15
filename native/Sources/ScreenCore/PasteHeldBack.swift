// A text whose paste the pasteboard itself held back, and the refusals for it. A `type` pastes a text that keys do
// not carry safely (one with an @ or a letter outside ASCII), and the paste is read back whole (PasteReadback).
// Where the pasteboard cannot be used the keys carry that text, and an answer of ok must not mean less for them
// than it meant for the paste: the text is read back as the paste would have been, in each place where the paste
// was read back.
import Foundation

extension Runner {
  /// Whether the pasteboard itself held the act's paste back: the platform staged nothing and pressed nothing, and
  /// said that the pasteboard is as it was (`unchanged`). It says that of a pasteboard it does not save (one that
  /// holds an item marked transient or concealed, or one it could not read whole) and of one that another
  /// clipboard call was using. The keys carry the text then, as they do for a paste the request kept out
  /// (`paste: false`). A paste that pressed nothing for any other reason says another status or none: an app with
  /// no Paste to press, a text that was staged and found nothing to press. Those are read as before.
  static func pasteHeldBack(_ d: Delivery) -> Bool { d.restoration == "unchanged" }

  /// The failure of an act whose paste the pasteboard held back, where the keys changed the field and it does not
  /// hold the text: the sentence says that the text was typed, and why, in words of its own. No policy kept this
  /// paste out, so the failure carries no `paste_withheld` and names no class to allow: the status beside it
  /// (`restoration: "unchanged"`) is what tells it. Any other failure stays as it was, as for a paste kept out.
  static func heldFromPasting(_ e: ScreenError) -> ScreenError {
    guard (e.extra["reason"] as? String) == "value_mismatch" else { return e }
    return ScreenError(e.code, e.detail + "; the text was typed and not pasted, because the clipboard could not be used for the paste and was left as it was: a paste puts the text in whole, which helps where keys were lost or altered on the way and not where the field rewrites what it is given",
                       retryable: e.retryable, extra: e.extra)
  }

  /// The miss of a one-line field, for text sent with no target whose paste the pasteboard held back, where the
  /// app names another element by the time the keys have gone. It is asked before the read-back every typed text
  /// gets (Runner.run), which then finds the field changed or says nothing of it. A one-line field shows what is
  /// typed into it, so one that still reads as it did before the keys, half a second on, did not get the text. A
  /// paste would have been read back on that field and refused there (typedNowhere), so the keys are too.
  func refuseKeysPastField(_ field: P.Element, before: String, text: String, selected: String?, in w: WindowInfo, _ d: Delivery) throws {
    guard d.typed > 0, mirrorsTyping(field, nil), !TypedReadback.typedOver(before: before, typed: text, selected: selected) else { return }
    // A slow app gets half a second to show the keys before they count as lost, as in the read-back.
    for look in 0...10 {
      guard let now = platform.value(field), Self.sameText(now, before) else { return }
      if look < 10 { platform.pause(0.05) }
    }
    var watch = FieldWatch<P.Element>()
    let other = fieldFocus(field, pid: w.pid, &watch) == .elsewhere ? watch.other.flatMap { platform.info($0) }.map(Self.called) : nil
    throw Self.typedPastField(app: w.app, movedTo: other)
  }

  /// The refusal for that miss. The keys were sent, and the element the app names now is named, by role and
  /// label, as where they may have gone. Nothing either element holds is in the sentence. Where the app names no
  /// other element it is the sentence of a field named by ref.
  static func typedPastField(app: String, movedTo other: String?) -> ScreenError {
    let nowhere = typedNowhere(pasted: false)
    guard let other else { return nowhere }
    return ScreenError(nowhere.code, "the keys were sent and the field that had the keyboard before them reads as it did: \(app) now has its keyboard focus on \(other), so the text may have gone there; read the window before typing again",
                       retryable: false, extra: nowhere.extra)
  }

  /// The refusal for a `type` with `confirm` whose paste the pasteboard held back, into a field whose value could
  /// not be read, before the keys or after them. A paste that cannot be read back is not submitted (keysUnseen),
  /// and what the keys left is as little known, so nothing is submitted here either. The sentence says what was
  /// sent and what is not known, and names the way on. The reason is the one the paste gets there.
  static func typedUnread(_ info: NodeInfo) -> ScreenError {
    ScreenError(.failed, "nothing was submitted: the text was typed and not pasted, because the clipboard could not be used for the paste, and the value of \(called(info)) could not be read, so whether the text arrived as it was sent is not known. Look at the field, and if the text is there as it was sent, send keys with Return",
                retryable: false, extra: ["reason": "delivery_unknown"])
  }
}
