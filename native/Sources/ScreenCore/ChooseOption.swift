// `choose`: brings a dropdown to an option named by its text. A native pop-up button, an HTML select, a combo box,
// a list box, or a dropdown a page draws itself. The match rule and the flow (read first, list the options, open
// the control only when it does not list them closed, choose, read back, close what this call opened) are pure and
// tested with a fake driver; AXOptionDriver carries them out on the accessibility tree.
//
// Two rules hold everywhere. A control may act on every change, so choosing never passes through another option:
// no key goes into a closed list, and the one option is taken in a single step that can land nowhere else (a press
// on that option's element, a selection written to its row, a click on it). And a step that may have chosen is sent
// once: it is not followed by another, in this call or by a later route, and what the control shows is the answer.
//
// A native menu takes the whole desktop's keyboard while it is open, so the driver never opens one in the
// background: it presses an item the control lists while closed, and otherwise answers needs_foreground.
import Foundation

// MARK: what choose acts on

public enum OptionControl {
  /// The roles choose acts on: the controls that hold options. A pop-up button (a page's select is one, and so is
  /// a button that a page gives a list or a menu), a menu button, a combo box, and a list itself: a list box, or
  /// the table or outline that an app draws one as. Anything else is refused before the first press: a press on
  /// a button, a link or a checkbox is that control's own command, and no way of looking for options.
  public static let roles: Set<String> = ["AXPopUpButton", "AXMenuButton", "AXComboBox", "AXList", "AXTable", "AXOutline"]
  /// A text field holds options only where it says so: it names a list as its own (aria-controls, aria-owns) or
  /// says whether it is expanded, as the text field inside an ARIA 1.0 combo box does.
  public static let fieldRoles: Set<String> = ["AXTextField", "AXSearchField"]
  /// The lists a text field can name as its own.
  public static let listRoles: Set<String> = ["AXList", "AXMenu", "AXTable", "AXOutline", "AXGrid"]
  /// How a refusal names what choose acts on.
  public static let named = "a pop-up button, a menu button, a combo box or a list"
}

// MARK: the match rule

public enum OptionMatch {
  /// How an option's text compares once it is not exactly the text asked for: typed punctuation, no case, and
  /// neither outer space nor runs of space.
  public static func norm(_ s: String) -> String {
    AXTree.fold(s).split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
  }

  public enum Hit: Equatable { case one(Int), none, ambiguous([Int]) }

  /// The option `want` means: the one that is exactly it; else the one that is it apart from case and spacing; else
  /// the only one that starts with it; else the only one that contains it. Several of one rank are not a choice.
  /// With `exact` only the first two ranks count: the option was named in full.
  public static func pick(_ want: String, among labels: [String], exact: Bool = false) -> Hit {
    let w = norm(want)
    guard !w.isEmpty else { return .none }
    let n = labels.map(norm)
    var ranks: [(Int) -> Bool] = [{ labels[$0] == want }, { n[$0] == w }]
    if !exact { ranks += [{ n[$0].hasPrefix(w) }, { n[$0].contains(w) }] }
    for rank in ranks {
      let hits = labels.indices.filter(rank)
      if hits.count == 1 { return .one(hits[0]) }
      if hits.count > 1 { return .ambiguous(hits) }
    }
    return .none
  }

  /// Whether a control that shows `shown` is already on the option `want`.
  public static func isCurrent(_ shown: String, _ want: String) -> Bool {
    let s = norm(shown)
    return !s.isEmpty && s == norm(want)
  }
}

// MARK: the flow

/// What `choose` needs from a control, whatever it is made of. The accessibility side reads and presses; the flow
/// below decides.
public protocol OptionDriver: AnyObject {
  /// The option the control itself reads as chosen now; "" when it does not say. The text in a field is not that:
  /// it may have been typed and never chosen.
  func current() -> String
  /// What the control shows of its choice: the chosen option, or for a field the text in it.
  func shown() -> String
  /// The options that can be read now, in order. Empty while the control is closed and does not list them.
  func options() -> [String]
  /// Whether the last `options()` read all that the control offers. False when the list was longer than is read,
  /// or when only the entries that carry the wanted text could be found.
  var complete: Bool { get }
  /// Whether the last `options()` stopped before the end of a list: an entry that fits the wanted text may be in
  /// the rest. Not so where only the entries that carry the text could be found: those are all of them.
  var truncated: Bool { get }
  /// Whether the option at `index` of the last `options()` reads as chosen.
  func isChosen(_ index: Int) -> Bool
  /// Whether the option at `index` of the last `options()` can no longer come to read as chosen: it has no chosen
  /// state of its own, as a menu item has none, or the list it was read from is gone.
  func isSpent(_ index: Int) -> Bool
  /// Whether the control is no longer there to be read. A choice can take it away, as a select does that leaves
  /// its page. Not so while its app is only slow to answer.
  var gone: Bool { get }
  /// Whether the entry at `index` of the last `options()` is disabled: an option that cannot be chosen now, or the
  /// title of a group of options, which an open menu lists in the same way.
  func isDisabled(_ index: Int) -> Bool
  /// Opens the control so that it lists its options. False when it was left as it is.
  func open() throws -> Bool
  /// How this driver opened the control; "" when it did not.
  var opened: String { get }
  /// Why the list was left as it is although more could be done with the window in front: opening it takes the
  /// keyboard of the whole desktop, or the keyboard focus it needs would bring the app to the front.
  var heldBack: ScreenError? { get }
  /// Why nothing was listed for the text although the field holds it. Said where no option could be read at all.
  var unlisted: ScreenError? { get }
  /// The refusal for a text that went into the control's field in this call, in a way the field's app hears as
  /// typing, and for which the control listed nothing. nil where the text did not go in or is no longer there.
  /// It ends the choice before `heldBack` is looked at: with the window in front the same text would go into the
  /// same field. "Nothing was listed" is said only where a list would have been seen: where one of the control's
  /// may be up unseen, this is the refusal that says so.
  var listedNothing: ScreenError? { get }
  /// What is up was left as it is on purpose, and the refusal says so itself: a list that came up in the page was
  /// not taken for the control's, or one of the control's may be up unseen. The caller is sent to read the window
  /// and press the option there.
  var leftUp: Bool { get }
  /// Types into the control's own text field, as a combo box's filter: by a write the field's app enters as typing
  /// where there is one, else by keys. Never into a closed list: keys there move through its options. How it was
  /// typed, or nil when nothing here takes typing.
  func filter(_ text: String) throws -> String?
  /// Chooses the option at `index` of the last `options()` in one step that can land on no other option, and sends
  /// such a step once. Returns how it was chosen.
  func choose(_ index: Int) throws -> String
  /// A step that may have chosen an option went out: a press, a selection written to a row, a click.
  var sent: Bool { get }
  /// Something went out to the app during this call: a press that opens, a focus, typed text, a step that chose.
  /// False while the control was only read.
  var touched: Bool { get }
  /// Closes what this driver opened. After a choice only what holds the keyboard is closed and no key is sent; after a
  /// miss the list is closed where that can be done without touching anything else, and what was typed is put back.
  /// True when nothing of it is open afterwards.
  func dismiss(afterChoice: Bool) -> Bool
  func pause(_ ms: Int)
}

public extension OptionDriver {
  func shown() -> String { current() }
  var complete: Bool { true }
  var truncated: Bool { !complete }
  var unlisted: ScreenError? { nil }
  var listedNothing: ScreenError? { nil }
  var leftUp: Bool { false }
  func isDisabled(_ index: Int) -> Bool { false }
  func isSpent(_ index: Int) -> Bool { false }
  var gone: Bool { false }
}

public enum OptionFlow {
  /// The longest text an option is named by: this many characters, and this many bytes of UTF-8.
  public static let maxText = 200, maxBytes = 800
  /// How many options a refusal lists and how many candidates it names; how long each may be, in characters and in
  /// bytes; and how many bytes all of them may take together.
  static let listed = 20, named = 8, clip = 60, clipBytes = 120, listBytes = 1200
  /// The reasons with which a refusal that sent nothing may say "send the same call again": the options could not
  /// be read or changed under the call, or the person was using the window.
  static let again: Set<String> = ["options_unread", "options_changed", "user_active"]

  public struct Outcome: Equatable {
    /// changed: seen to change. no_effect: already chosen, or pressed and nothing moved. unknown: pressed, and the
    /// control shows nothing to judge by.
    public var effect: Effect
    /// How the option was chosen; "none" when nothing was sent to choose it.
    public var delivery: String
    /// The full text of the option that was meant.
    public var chosen = ""
    /// What the control showed afterwards.
    public var valueAfter = ""
    /// The control itself read the option as chosen: its value, a row that reads selected, or text that the control
    /// wrote into its field. Text that this call typed is not that.
    public var verified = false
    /// The control read the option as chosen before anything was sent, and so nothing was.
    public var already = false
    public var opened = ""
    /// Nothing this call opened is still open.
    public var closed = true
    public var filtered = false

    public var json: JSON {
      var o: JSON = ["chosen": OptionFlow.cut(chosen, maxText, bytes: maxBytes), "value_after": OptionFlow.cut(valueAfter, maxText, bytes: maxBytes),
                     "verified": verified, "delivery": delivery]
      if already { o["already"] = true }
      if !opened.isEmpty { o["opened"] = opened }
      if !closed { o["closed"] = false }
      if filtered { o["filtered"] = true }
      return o
    }
  }

  /// A text as it is, cut to at most `chars` characters and `bytes` bytes of UTF-8, with an ellipsis where it was
  /// cut. A character can be any number of bytes long (a letter under a stack of combining marks), so a count of
  /// characters alone bounds nothing.
  static func cut(_ s: String, _ chars: Int = clip, bytes: Int = clipBytes) -> String {
    if s.count <= chars, s.utf8.count <= bytes { return s }
    var out = String.UnicodeScalarView()
    var size = 0
    for u in String(s.prefix(chars)).unicodeScalars {
      let n = UTF8.width(u)
      if size + n > bytes - 3 { break }
      out.append(u); size += n
    }
    return String(out) + "\u{2026}"
  }

  /// The same for a sentence: on one line, and quoted safely.
  static func short(_ s: String) -> String { cut(AXTree.clean(s, clip), clip + 1, bytes: clipBytes) }

  /// The options a refusal lists: at most `limit` of them and `listBytes` bytes in all, each cut short. And how
  /// many it left out.
  static func some(_ options: [String], limit: Int) -> (data: [String], words: String, more: Int) {
    var data: [String] = [], words: [String] = [], size = 0
    for o in options.prefix(limit) {
      let d = cut(o)
      if size + d.utf8.count > listBytes { break }
      data.append(d); words.append(short(o)); size += d.utf8.count
    }
    return (data, words.joined(separator: ", "), options.count - data.count)
  }

  /// The option text of a request: one line, at most `maxText` characters and `maxBytes` bytes, and no key that
  /// leaves a control.
  public static func wanted(_ text: String?) throws -> String {
    let v = text ?? ""
    guard !v.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
      throw ScreenError(.badRequest, "choose needs text: the option to choose, as the list writes it", retryable: false, extra: ["reason": "option_text"])
    }
    guard v.count <= maxText, v.utf8.count <= maxBytes, !v.contains(where: { $0.isNewline || $0 == "\t" }) else {
      throw ScreenError(.badRequest, "choose takes one option's text: one line, at most \(maxText) characters and \(maxBytes) bytes",
                        retryable: false, extra: ["reason": "option_text"])
    }
    return v
  }

  /// Brings a control to the option `want` means. Reads it first, and sends nothing when the control itself reads
  /// the option as chosen: that, and only that, is `already`. Takes the options it lists while closed; when it
  /// lists none, opens it and looks; else types `want` into its text field (a searchable combo box lists nothing
  /// until then) and looks again. One match is chosen, once, and read back from the control.
  /// No match, or several, is refused with what is on offer, after closing what was opened. With `exact` (a host
  /// approved this very text) only an option that is the text, apart from case and spacing, is chosen; and so it
  /// is in a list that was read in part, where a text that is part of a name cannot be shown to fit one option only.
  /// "No such option" is said only of a list that was read to its end.
  ///
  /// What a refusal promises: `retryable` is true only where nothing at all was sent, and either the same call may
  /// work if sent again or the same act works with the window in front (`needs_foreground`); every refusal that
  /// sent no option carries a reason; and one that follows a step that may have chosen is `delivery_unknown`, or
  /// `not_chosen` where the step was seen to take the option's selection off.
  public static func run(_ d: any OptionDriver, want: String, exact: Bool = false, waitMs: Int = 1500) throws -> Outcome {
    let was = d.current()      // the option the control reads as chosen
    let showed = d.shown()     // what it shows, the text of a field included
    if OptionMatch.isCurrent(was, want) {
      return Outcome(effect: .noEffect, delivery: "none", chosen: was, valueAfter: showed, verified: true, already: true)
    }
    var typed: String?   // how the text was typed into the control, once it was
    /// Looks until an option matches or the time is up. A field shows whatever is typed into it: that is text set,
    /// not an option chosen, and never counts.
    func look(_ ms: Int) -> (options: [String], hit: OptionMatch.Hit) {
      var waited = 0
      while true {
        let options = d.options()
        let hit = meant(options)
        if hit != .none || waited >= ms { return (options, hit) }
        d.pause(100); waited += 100
      }
    }
    /// What the text means among the entries read. A disabled entry is not an option: it cannot be chosen, and the
    /// title of a group of options reads like one in an open menu. So it never competes with an option that fits
    /// the text as well. It is still what the text means when nothing that can be chosen fits as well or better,
    /// and then it is refused as disabled: a text that names a disabled option is not moved on to another one.
    func meant(_ options: [String]) -> OptionMatch.Hit {
      let hit = OptionMatch.pick(want, among: options, exact: exact)
      guard case .ambiguous(let hits) = hit else { return hit }
      let live = hits.filter { !d.isDisabled($0) }
      return live.count == 1 ? .one(live[0]) : live.isEmpty ? .one(hits[0]) : .ambiguous(live)
    }
    /// A refusal after closing what was opened. It says whether a list is still open, what the control shows when
    /// that is no longer what it showed, and whether anything was sent at all.
    func leaving(_ e: ScreenError) -> ScreenError {
      var e = e
      // Once a step that may have chosen went out, no key follows it, and the refusal says that it went: nothing
      // here, and no other route, sends it again.
      let sent = d.sent
      let closed = d.dismiss(afterChoice: sent)
      let now = d.shown()
      var end: [String] = []
      // A list that was left up on purpose is where the caller is sent to press, and the refusal has said so: it
      // is not told to close it.
      if !closed { if !d.leftUp { end.append("A list this call opened may still be open: close it before going on.") } }
      else if !d.opened.isEmpty { end.append("The list was closed again.") }
      if sent {
        e = ScreenError(e.code == .needsForeground ? .failed : e.code, e.detail, retryable: false, extra: e.extra)
        if now != showed { e.extra["value_after"] = cut(now, maxText, bytes: maxBytes) }
        if e.extra["reason"] as? String == "not_chosen" {
          // What the step did was read, and the refusal has said it: the step took the option's selection off.
          end.append("It was sent once and is not sent again.")
        } else {
          e.extra["reason"] = "delivery_unknown"
          end.append("The option may have been chosen: it was sent once and is not sent again. Read the control before choosing again.")
        }
      } else {
        // No option was sent. The refusal says why in a word, and says "send the same call again" only where nothing
        // at all went out and the same call may then work, or the same act works with the window in front. A
        // refusal of another kind (a lease, a lock) keeps what it says of itself.
        let own = e.code == .failed || e.code == .needsForeground || e.code == .userActive
        let reason = e.extra["reason"] as? String ?? (e.code == .userActive ? "user_active" : e.code == .needsForeground ? "key_window" : "not_chosen")
        if own {
          e.extra["reason"] = reason
          // `needs_foreground` that sent nothing keeps the flag of its kind: the same act works with the window in
          // front. Not where a window in the way holds the keyboard, which it does in front as well.
          let inFront = e.code == .needsForeground && e.extra["blocked_by"] == nil
          e.retryable = e.retryable != false && !d.touched && (again.contains(reason) || inFront)
        }
        if now != showed {
          e.extra["value_after"] = cut(now, maxText, bytes: maxBytes)
          end.append("The control now shows \"\(short(now))\".")
        } else {
          end.append(d.touched ? "Nothing was chosen." : "Nothing was sent.")
        }
      }
      if !d.opened.isEmpty { e.extra["opened"] = d.opened }
      if !closed { e.extra["closed"] = false }
      let head = e.detail.hasSuffix(".") ? e.detail : e.detail + "."
      return ScreenError(e.code, ([head] + end).joined(separator: " "), retryable: e.retryable, extra: e.extra)
    }
    /// A step that fails partway leaves nothing open behind it.
    func closing<T>(_ step: () throws -> T) throws -> T {
      do { return try step() } catch let e as ScreenError { throw leaving(e) }
    }

    var found = look(0)
    // A control that lists its options closed has said all it has: it is not opened to look again.
    if found.hit == .none, found.options.isEmpty, try closing({ try d.open() }) { found = look(min(waitMs, 600)) }
    if found.hit == .none, let how = try closing({ try d.filter(want) }) {
      typed = how
      found = look(waitMs)
    }
    // The text went into the control's field and the control listed nothing for it: that is the answer, and the
    // choice ends here. What was held back for a call with the window in front would put the same text into the
    // same field there.
    if found.hit == .none, found.options.isEmpty, typed != nil, let why = d.listedNothing { throw leaving(why) }
    // The list could not be looked at from here: that, not "no such option", is the answer. Not where a list was
    // read after all: then what it offers is the answer.
    if found.hit == .none, found.options.isEmpty, let why = d.heldBack { throw leaving(why) }

    let wanted = short(want)
    /// A text that does not single out one option is refused with the options it fits, as candidates.
    func candidates(_ hits: [Int], reason: String, _ text: (_ names: String) -> String) -> ScreenError {
      let names = some(hits.map { found.options[$0] }, limit: named)
      let extra: JSON = ["reason": reason, "matches": hits.count, "candidates": names.data]
      return ScreenError(.failed, text(names.words + (names.more > 0 ? " and \(names.more) more" : "")), retryable: false, extra: extra)
    }
    /// What a text that is only part of a name is part of: the entries that can be chosen, where there are any.
    func holders(_ hit: OptionMatch.Hit) -> [Int] {
      switch hit {
      case .none: return []
      case .one(let i): return [i]
      case .ambiguous(let hits):
        let live = hits.filter { !d.isDisabled($0) }
        return live.isEmpty ? hits : live
      }
    }
    switch found.hit {
    case .none:
      // Once a host has approved the text itself, an option is named in full. A text that is part of a name is no
      // miss: the options that hold it are what the caller is told.
      let part = exact ? holders(OptionMatch.pick(want, among: found.options)) : []
      if !part.isEmpty {
        throw leaving(candidates(part, reason: "option_inexact") {
          "no option is exactly \"\(wanted)\", and here an option is named in full. \(part.count == 1 ? "One holds" : "\(part.count) hold") the text: \($0). Name it in full"
        })
      }
      // What is on offer is what can be chosen: not a disabled option, and not a title that reads like one.
      let live = found.options.indices.filter { !d.isDisabled($0) }.map { found.options[$0] }
      let offered = some(live, limit: listed)
      let rest = offered.more > 0 ? " and \(offered.more) more" : ""
      let what = "no option matches \"\(wanted)\""
      // "No such option" is said only of a list that was read to its end. One that could not be read, or was read
      // in part, may hold the option: that is what the refusal says, with what was read.
      if found.options.isEmpty {
        // The field held the text before this call wrote it there, and no list came up for it: that is what is in
        // the way, and it has a way on of its own.
        if let why = d.unlisted { throw leaving(why) }
        throw leaving(ScreenError(.failed, what + ": the control listed no options, so what it offers could not be read. Open the control with a press or a click, read the window, and press the option by its ref",
                                  extra: ["reason": "options_unread", "options": offered.data, "read": 0]))
      }
      if !d.complete {
        let read = "\(found.options.count) \(found.options.count == 1 ? "entry" : "entries")"
        throw leaving(ScreenError(.failed, what + " among the \(read) that could be read, and the list was not read in full, so the option may be in the rest. "
                                    + "Those read: \(offered.words)\(rest). Read the control and press the option by its ref",
                                  retryable: false, extra: ["reason": "options_unread", "options": offered.data, "read": found.options.count]))
      }
      throw leaving(ScreenError(.failed, what + (offered.data.isEmpty ? ": nothing it lists can be chosen" : ": it offers \(offered.words)\(rest)"),
                                retryable: false, extra: ["reason": "option_not_found", "options": offered.data]))
    case .ambiguous(let hits):
      let labels = hits.map { found.options[$0] }
      if Set(labels).count == 1 {
        // The same words on each of them: no text tells them apart, so no text can be the answer.
        let places = hits.prefix(named).map { $0 + 1 }
        let numbers = places.count > 1 ? places.dropLast().map(String.init).joined(separator: ", ") + " and \(places.last!)" : "\(places[0])"
        var e = candidates(hits, reason: "option_ambiguous") { _ in
          "\(hits.count) options read \"\(short(labels[0]))\" and cannot be told apart by their text: they are number \(numbers)\(hits.count > places.count ? " and others" : "") "
            + "of the \(found.options.count) that were read. choose takes no position. Read the control and press the one that is meant by its ref"
        }
        e.extra["positions"] = places
        throw leaving(e)
      }
      throw leaving(candidates(hits, reason: "option_ambiguous") { "\"\(wanted)\" matches \(hits.count) options: \($0). Name one in full" })
    case .one(let i):
      let label = found.options[i]
      // A list that stopped before its end cannot show that a text which is only part of a name fits no other
      // option, or none better: from such a list only an option named in full is taken.
      if d.truncated, OptionMatch.norm(label) != OptionMatch.norm(want) {
        var e = candidates([i], reason: "option_inexact") {
          "\"\(wanted)\" is only part of \($0), and the list was not read to its end (\(found.options.count) entries were read), "
            + "so the text may fit another option as well or better. Name the option in full"
        }
        e.extra["read"] = found.options.count
        throw leaving(e)
      }
      if OptionMatch.isCurrent(was, label) || d.isChosen(i) {
        // The control reads the option as chosen, so it is not pressed: it says so itself, or the option's row reads
        // selected and the control shows the option, or the row is in a list that keeps several choices, where a
        // press would take the choice out. `already` says that nothing was sent, and holds only where nothing was:
        // an option found chosen once a list had to be opened for it comes back with what was opened, and without it.
        let untouched = !d.touched
        let closed = d.dismiss(afterChoice: false)
        return Outcome(effect: .noEffect, delivery: "none", chosen: label, valueAfter: d.shown(), verified: true, already: untouched,
                       opened: d.opened, closed: closed, filtered: typed != nil)
      }
      if d.isDisabled(i) {
        throw leaving(ScreenError(.failed, "option \"\(short(label))\" is disabled: it cannot be chosen until the control enables it",
                                  retryable: false, extra: ["reason": "disabled"]))
      }
      var out = Outcome(effect: .noEffect, delivery: "", chosen: label, filtered: typed != nil)
      let before = d.shown()   // what the control shows as the one step goes out
      out.delivery = try closing { try d.choose(i) }
      // Read it back from the control: the option it reads as chosen, a row that reads chosen, or the text of its
      // field where the control wrote it there. Text that this call typed is in the field whatever was chosen.
      var waited = 0
      // Where the option stands in the list as it was last read, and whether that list still offered it when the
      // wait last asked.
      var at = i, offers = true
      while true {
        let now = d.current(), text = d.shown()
        out.valueAfter = text
        let reads = OptionMatch.isCurrent(now, label) || OptionMatch.isCurrent(now, want)
          || (now != was && OptionMatch.norm(now).contains(OptionMatch.norm(label)))
        let wrote = now.isEmpty && OptionMatch.isCurrent(text, label) && text != showed && (typed == nil || text != want)
        if reads || wrote || d.isChosen(at) {
          out.verified = true; out.effect = .changed
          break
        }
        if waited >= 800 { break }
        // Nothing is left that could come to read as chosen, so the wait may end before its time. The option's row
        // cannot. And the control cannot either: it does not say what it is on and its field shows the option's
        // own name to the letter, which is no word of the control's here (this call typed it, or the field showed
        // it before); or the control went away with the choice, as a select does that leaves its page.
        if d.isSpent(at), (now.isEmpty && text == label) || d.gone {
          // A control that shows something else than it did as the step went out has changed: the wait ends on that.
          if text != before { break }
          // It shows what it showed, so what the reply says of the step is whether the option is still offered, and
          // one look does not end the wait on "nothing happened". The options are read again here, in place of the
          // read after the wait. A list that still offers the option keeps the wait, on the entry it has there now:
          // a page that took its list away on the press and drew it again as a new element has not closed it. That
          // entry is the one with the option's name that can be chosen, as when the option was found.
          let again = d.options()
          guard let j = again.indices.first(where: { again[$0] == label && !d.isDisabled($0) }) ?? again.firstIndex(of: label) else {
            offers = false
            break
          }
          at = j
        }
        d.pause(100); waited += 100
      }
      if !out.verified {
        // Not read as chosen. Something still happened when what the control shows changed with the step or it no
        // longer offers the option; a control that shows nothing gives nothing to judge by.
        if out.valueAfter != before || !offers || !d.options().contains(label) { out.effect = .changed }
        else if before.isEmpty { out.effect = .unknown }
      }
      out.opened = d.opened
      // A step that may have chosen went out: read back or not, no key follows it and nothing typed is taken out.
      out.closed = d.dismiss(afterChoice: true)
      return out
    }
  }
}

// MARK: the accessibility driver

private let optionRoles: Set<String> = ["AXStaticText", "AXMenuItem", "AXRow", "AXCell", "AXGroup", "AXLink", "AXButton",
                                        "AXRadioButton", "AXCheckBox", "AXMenuItemCheckbox", "AXMenuItemRadio"]
private let listRoles = OptionControl.listRoles
/// How far from its control a list may stand and still be at it, in points, on every side. A page draws a dropdown's
/// list against its control or a little off it: a gap, a border, the height of an arrow. Those are a few points,
/// and 16 covers them. It is less than the height of a line of text with its spacing, so a list that stands a line
/// further away, as another field's or a message below the next one does, is not at the control.
private let listReach: CGFloat = 16
private let menuRoles: Set<String> = ["AXPopUpButton", "AXMenuButton", "AXComboBox"]

/// A pop-up button, HTML select, combo box, list box or page-drawn dropdown, driven through accessibility.
///
/// Options are read from, in order: the control's own menu items (a pop-up button can list them while closed); the
/// control's own rows when it is a list; a list inside it or one it names as its own (aria-controls, aria-owns); a
/// menu that opened on the app during this call; and, in a page, a list that came up since the control was opened.
/// From nothing else: an option is something the control offers in a list or a menu. Text in the page that holds
/// the wanted words is not one, however lately it appeared.
final class AXOptionDriver<P: Platform>: OptionDriver {
  /// What the runner lends: its guards and its senders. Every sender checks the lease and the user's own input first.
  struct Hooks {
    /// Before anything leaves the helper: the lease still stands and the user is not using the window.
    var willSend: () throws -> Void
    /// Something left the helper: an action the app took or may have taken, a write, a focus. Not called for one
    /// the app certainly did not take, so a refusal after only those still says that nothing was sent.
    var didSend: () -> Void
    var refuseDenied: (AXOutcome) throws -> Void
    /// Throws when keys sent now would not reach this window, or this call sends none.
    var keysReach: () throws -> Void
    /// Types the text into whatever holds the keyboard. `went` is called once a key of it went down, also where
    /// the rest is then refused. A refusal before the first key leaves it uncalled.
    var type: (_ text: String, _ went: () -> Void) throws -> Void
    /// One key by name. Only Escape is ever sent, to close a list this call opened.
    var key: (String) throws -> Void
    /// A left click at a global point, only when `element` is what the click lands on in this window. False when it
    /// is not.
    var click: (_ element: P.Element, _ at: CGPoint) throws -> Bool
  }
  private enum Source { case none, ownMenu, ownList, linked, openMenu, page }

  private let platform: P
  private let w: WindowInfo
  private let element: P.Element
  private let role: String
  private let want: String
  private let foreground: Bool
  private let hooks: Hooks
  private let inWeb: Bool
  private let labelAtStart: String
  private let shownAtStart: String
  private let menuAtStart: P.Element?
  private let focusAtStart: P.Element?
  /// An entry of a list: what it is called, its element, and whether it is enabled.
  private typealias Entry = (label: String, element: P.Element, enabled: Bool)
  private var found: [Entry] = []
  private var source = Source.none
  /// The options last read were in a list that is up for now, so a press is judged by the list going away too.
  private var listUp = false
  private var tried = false
  /// The way of opening after which the control was seen open: empty while nothing this call sent opened it.
  private(set) var opened = ""
  /// The way of opening that was sent last, whether or not anything opened.
  private var lastWay = ""
  /// Text was typed into the control as a filter: a list that comes up after that came up for the text.
  private var typedFilter = false
  /// Not while a list is up that was not taken for the control's: then that is the answer, and not what was held
  /// back to bring a list up.
  var heldBack: ScreenError? { untied != nil && source == .none ? nil : heldFor }
  private var heldFor: ScreenError?
  /// A menu this call opened was up: it held the whole desktop's keyboard until it closed.
  private(set) var sawMenu = false
  /// A key or pointer event was sent, not only accessibility calls.
  private(set) var sentEvents = false
  /// A step that may have chosen an option went out. Nothing that could choose is sent after it.
  private(set) var sent = false
  /// Something went out to the app: a press that opens, a focus, typed text, a write, an event.
  private(set) var touched = false
  /// The options last read were not all the control offers: the list was longer than is read, or only what
  /// carries the wanted text could be found.
  private var cut = false
  /// The read stopped before the end of a list, so an entry that fits the wanted text may be in the rest.
  private var stopped = false
  /// The text field that took the keyboard focus when this call opened the list: a dropdown's own search field.
  private var searchField: P.Element?
  private var filterUncertain = false
  private var typedInto: (field: P.Element, old: String)?
  /// Why nothing was listed for the text: the field held it before this call wrote it there. Not where a list came
  /// up that was not taken for the control's: then the options were not read, and that is the answer.
  var unlisted: ScreenError? { unread() ?? heldAlready.map { unseen() ?? $0 } }
  private var heldAlready: ScreenError?
  /// The field this call put its text into in a way the field's app hears as typing, and what the field showed
  /// once it had: that text, or what its page made of it.
  private var heard: (field: P.Element, text: String)?
  /// The text is in that field still and nothing was listed for it. With the window in front the same text would
  /// be typed into the same field, so the refusal names that call only for a list that comes up nowhere else.
  var listedNothing: ScreenError? {
    if let unread = unread() { return unread }
    guard let heard, Runner<P>.sameText(platform.value(heard.field) ?? "", heard.text) else { return nil }
    if let unseen = unseen() { return unseen }
    let lists = "the \(AXTree.shortRole(role)) listed nothing for it"
    // What its page made of the text, where the field does not show it as it was sent.
    let field = Runner<P>.sameText(heard.text, want) ? "the field" : "the field, which shows \"\(OptionFlow.short(heard.text))\""
    let why = foreground
      ? "the text was typed into \(field) with the window in front, and \(lists). Open the control with a press or a click, read the window, and press the option by its ref"
      : "the text went into \(field), and \(lists). Most likely it offers nothing for this text: read the window, or send another text. If its list comes up only with the window in front, send choose again with method foreground"
    return ScreenError(.failed, "no option matches \"\(OptionFlow.short(want))\": \(why)", retryable: false, extra: ["reason": "nothing_listed", "read": 0])
  }
  private var page: P.Element?
  /// The lists that were showing in the page before this call opened the control, and what each read as (its role,
  /// its name and where it starts). nil until the page was looked over to its end.
  private var listsAtStart: (elements: Set<P.Element>, reads: Set<String>)?
  /// The lists that the last look over the whole page saw.
  private var lastLook: [(element: P.Element, reads: String)]?
  /// The page was looked over to its end since this call last did something that can bring a list up.
  private var lookedSince = true
  /// The control read as open before this call sent anything.
  private var openAtStart = false
  /// Options were read in this call from the control's own items or rows, or from a list it names or holds.
  private var readOwn = false
  /// The lists that came up in the page since this call opened the control, each with what it reads as.
  private var pageLists: [(element: P.Element, reads: String)] = []
  /// By which tie the list the options were last read from is the control's: "named" or "held" where the control
  /// names or holds it, "says_open" and "position" for one that came up in the page. nil for the control's own
  /// items and rows, and while nothing was read.
  private(set) var tie: String?
  private var ownedBy: String?
  /// The one list that came up in the page and was last taken for the control's, by the control's own word or by
  /// where it stands, with what it read as then: a list the page draws again in its place under the same name is
  /// that list. It is how the control's list is known to be in the page, with rows or without.
  private var tied: (list: P.Element, reads: String)?
  /// Why a list that came up in the page during the call was not taken for the control's: several came up, the one
  /// that did stands away from the control, or only its place ties it to the control and, after typed text, no row
  /// of it is that text (with the rows the text is only part of).
  private enum Untied { case several(Int), elsewhere, afterText([String]) }
  private var untied: Untied?
  private(set) var leftUp = false
  /// How often the page was looked over since this call last did something that can bring a list up, the flow's
  /// pauses so far, and the pause at which the next look is due.
  private var looks = 0, pauses = 0, nextLook = 0
  /// This call typed into the control: that moves a list's highlight, and many lists mark the highlighted row as
  /// selected.
  private var stirred = false
  /// The option this call pressed while it did not read as selected.
  private var wasOff: P.Element?
  /// What an option that was found chosen without a press rests on, where that is its row reading selected.
  private(set) var restsOn: String?
  private var reopened = false

  init(platform: P, window: WindowInfo, element: P.Element, info: NodeInfo, want: String, foreground: Bool, hooks: Hooks) {
    self.platform = platform; w = window; self.element = element; role = info.role; self.want = want
    self.foreground = foreground; self.hooks = hooks
    labelAtStart = info.label
    let value = platform.value(element) ?? ""
    shownAtStart = !value.isEmpty ? value : (AXTree.textRoles.contains(info.role) || info.secure ? "" : info.label)
    inWeb = Self.isInPage(platform, element)
    menuAtStart = platform.openMenu(window: window)
    focusAtStart = platform.focusedElement(pid: window.pid)
  }

  /// Whether an element is in a web page. The platform's own check walks a few parents only; a control deep in a
  /// page is still in the page.
  private static func isInPage(_ platform: P, _ e: P.Element) -> Bool {
    if platform.isInsideWebArea(e) { return true }
    var cur = platform.parent(e)
    for _ in 0..<60 {
      guard let c = cur else { return false }
      if platform.glance(c)?.role == "AXWebArea" { return true }
      cur = platform.parent(c)
    }
    return false
  }

  func pause(_ ms: Int) { pauses += 1; platform.pause(Double(ms) / 1000) }

  var complete: Bool { !cut }
  var truncated: Bool { stopped }

  /// Something left for the app, or may have: the runner is told, and so is whoever asks whether this call only read.
  private func left() { touched = true; hooks.didSend() }

  private func settle(_ ms: Int, _ done: () -> Bool) -> Bool {
    var waited = 0
    while true {
      if done() { return true }
      if waited >= ms { return false }
      platform.pause(0.05); waited += 50
    }
  }

  private func name(_ i: NodeInfo) -> String { i.label.isEmpty ? (i.value ?? "") : i.label }
  private func width(_ e: P.Element) -> CGFloat { platform.info(e)?.frame?.width ?? 0 }

  /// A menu open for this window that was not there when the call began.
  private func ownMenu() -> P.Element? {
    guard let m = platform.openMenu(window: w), m != menuAtStart else { return nil }
    sawMenu = true
    return m
  }

  /// Whether a menu this call opened is closed again; nil when it opened none.
  var menuReleased: Bool? { sawMenu ? ownMenu() == nil : nil }

  private func isSameOrInside(_ e: P.Element, _ container: P.Element, limit: Int = 6) -> Bool {
    var cur: P.Element? = e
    for _ in 0...limit {
      guard let c = cur else { return false }
      if c == container { return true }
      cur = platform.parent(c)
    }
    return false
  }

  private func focusIsOn(_ e: P.Element) -> Bool {
    platform.focusedElement(pid: w.pid).map { isSameOrInside($0, e) } ?? false
  }

  /// Whether opening this control puts up a native menu, which takes the whole desktop's keyboard until it closes.
  /// An app's own pop-up or menu button does. In a page a pop-up button is an HTML select when it lists menu items
  /// of its own or shows its choice as its value; a button the page draws a list for does neither.
  private func opensNativeMenu() -> Bool {
    guard role == "AXPopUpButton" || role == "AXMenuButton" else { return false }
    if !inWeb { return true }
    guard role == "AXPopUpButton" else { return false }
    return !menuItems(under: element).isEmpty || !(platform.value(element) ?? "").isEmpty
  }

  private func needsFront(_ why: String) -> ScreenError {
    ScreenError(.needsForeground, "\(why); its list opens as a menu that takes the whole desktop's keyboard, so it is left closed in the background. Send choose again with method foreground.",
                extra: ["reason": "opens_menu"])
  }

  /// Whether `e` is taken for an element of a page of a browser on WebKit: it is in a web area and does not list
  /// ChromeAXNodeId among its attributes, as every element of a Chromium page does.
  private func inWebKitPage(_ e: P.Element) -> Bool {
    let inPage = e == element ? inWeb : Self.isInPage(platform, e)
    return inPage && !platform.listsAttribute(e, "ChromeAXNodeId")
  }

  /// Whether a keyboard focus written to `e` now would bring its app to the front. A browser on WebKit activates
  /// itself when a field of its page is given the focus through accessibility, so in the background such a field
  /// is left without it. A field is one of a WebKit page where it is in a web area and does not list ChromeAXNodeId
  /// among its attributes, as every element of a Chromium page does. Those, and an app's own fields, take the
  /// focus where they are. So does any field of a window that is in front already: there is no front left to take.
  private func focusTakesFront(_ e: P.Element) -> Bool {
    guard !foreground else { return false }
    if platform.focusedPid() == w.pid, platform.focusedWindow(pid: w.pid) == w.id { return false }
    return inWebKitPage(e)
  }

  /// The refusal for a list that did not come up without the keyboard focus, where that focus was not written. It
  /// says what was held back and nothing about what else went out: the flow adds that.
  private func needsFrontToFocus() -> ScreenError {
    ScreenError(.needsForeground, "the options of this \(AXTree.shortRole(role)) could not be read in the background: no list came up for it, and what is left is to give its field the keyboard focus. "
                  + "Written to a field of this page from the background, that brings \(w.app) to the front, so it was not written. Send choose again with method foreground.",
                extra: ["reason": "takes_front"])
  }

  /// Whether a value written to `e` now is typed by its page into `e` itself. A browser on WebKit hands a value
  /// written to a field of its page to the page's editor, which clears and types into the field that has the page's
  /// focus: the page hears that as it hears keys, and it takes no key, no keyboard focus and no window in front. So
  /// only a field of a WebKit page that says it has the focus. Written to any other field, the text would be typed
  /// into the one that has it, or nowhere. A Chromium page sets the value and reports a finished change with it,
  /// as when a field is left, and a page may act on that: its field is typed into by keys instead.
  private func entersValueAsTyping(_ e: P.Element) -> Bool {
    inWebKitPage(e) && platform.state(e)?.focused == true
  }

  /// Whether a write through the selection of `e` is one its browser answers and does nothing with, as a browser
  /// on WebKit does for a field of its page. For this a page has to be known as one of WebKit, and not only as no
  /// Chromium page: WebKit lists AXBlockQuoteLevel for every element of a page. A field of a page that is neither
  /// kind is sent the write as before, since its browser may take it, as one on Gecko does.
  private func ignoresSelectionWrite(_ e: P.Element) -> Bool {
    inWebKitPage(e) && platform.listsAttribute(e, "AXBlockQuoteLevel")
  }

  /// Whether the options were read from rows that have a selected state of their own. A menu item's is only the
  /// highlight under the pointer.
  private var rowsSelect: Bool { source == .ownList || source == .linked || source == .page }

  func current() -> String {
    // A list shows its choice as the rows that are selected.
    if listRoles.contains(role) {
      return listOptions(under: element).filter { platform.state($0.element)?.selected == true }.map(\.label).joined(separator: ", ")
    }
    // What a field holds is text: typed and never chosen, as far as anyone can tell from it. The option a combo
    // box is on is read from its list, where a row says that it is selected.
    if AXTree.textRoles.contains(role) { return "" }
    let shown = shownNow()
    // A menu button's items are commands and what it shows is its title, not a choice: only what it shows
    // differently from when the call began counts. So its title is never "already chosen".
    if role == "AXMenuButton" { return shown == shownAtStart ? "" : shown }
    if let v = platform.value(element), !v.isEmpty { return v }
    // A pop-up button's name is its field's, not its choice. Only a name that changes with the choice counts: a
    // button a page uses as a dropdown shows the choice as its own text.
    if role == "AXPopUpButton", shown == labelAtStart { return "" }
    return shown
  }

  func shown() -> String {
    guard AXTree.textRoles.contains(role), let i = platform.info(element), !i.secure else { return current() }
    return platform.value(element) ?? ""
  }

  /// The control's value, else its name where it is not a field: what it shows, whatever that means for its kind.
  private func shownNow() -> String {
    if let v = platform.value(element), !v.isEmpty { return v }
    guard !AXTree.textRoles.contains(role), let i = platform.info(element), !i.secure else { return "" }
    return i.label
  }

  func isDisabled(_ index: Int) -> Bool { found.indices.contains(index) && !found[index].enabled }

  /// Whether the option's row says that the option is chosen. A list that is the control shows its choice as its
  /// selected rows, and a row that this call's one step turned on is chosen. Any other row that reads selected, in
  /// a list that opened for the call, may be only the highlight: where the list starts, or the row that typed text
  /// moved it to. It is the choice, and is not pressed, only where something else says so, and `restsOn` says what:
  ///
  /// - the list says that it keeps several choices (`list_keeps_several`): there a selected row is a choice, and a
  ///   press on it would take that choice out;
  /// - nothing was typed and the control shows the option's text (`control_shows`);
  /// - nothing was typed, the control shows none of its options, and more than one row of the list reads selected
  ///   (`several_selected`): one list has one highlight, so these are choices, in a list that keeps several and does
  ///   not say so. A control that shows another of its options has one choice, and a second selected row is then
  ///   where the list starts: the count says nothing, and the row is pressed. After typed text a second selected row
  ///   may be the highlight that the text moved, so the count says nothing then either.
  ///
  /// What the control shows is compared whole with each option that was read, apart from case and spacing. A text
  /// that holds two options' texts, or only part of one, is none of them: a name, a prompt or a count may hold an
  /// option's words by chance, and a press on that account would take a choice out of a list that keeps several.
  ///
  /// The list is the one that holds the row. Where the control names or holds more than one, what another of them
  /// says, and a row that reads selected in another, say nothing of this row.
  ///
  /// Otherwise the row is pressed like any option, and what the control reads after that is the answer. That the
  /// row reads selected after the step says nothing then: it read so before it.
  func isChosen(_ index: Int) -> Bool {
    guard rowsSelect, found.indices.contains(index) else { return false }
    let (label, option, _) = found[index]
    guard platform.state(option)?.selected == true else { return false }
    if source == .ownList || wasOff == option { return true }
    let lists = listsHolding(option)
    if saysSeveral(lists) { restsOn = "list_keeps_several"; return true }
    if stirred { return false }
    let shown = shownNow()
    if OptionMatch.isCurrent(shown, label) { restsOn = "control_shows"; return true }
    if found.contains(where: { OptionMatch.isCurrent(shown, $0.label) }) { return false }
    if found.filter({ platform.state($0.element)?.selected == true && holds(lists, $0.element) }).count > 1 { restsOn = "several_selected"; return true }
    return false
  }

  /// The list that holds a row, among the lists the options were read from: the first of them above the row. None
  /// where the row is under none of them.
  private func listsHolding(_ row: P.Element) -> [P.Element] {
    let all = source == .linked ? ownedLists() : source == .page ? pageLists.map(\.element) : []
    var cur: P.Element? = row
    for _ in 0...8 {
      guard let c = cur else { break }
      if all.contains(c) { return [c] }
      cur = platform.parent(c)
    }
    return []
  }

  private func holds(_ lists: [P.Element], _ row: P.Element) -> Bool {
    lists.contains { isSameOrInside(row, $0, limit: 8) }
  }

  /// Whether the list that holds the option says that it keeps several choices at once. A grid is not asked: a
  /// browser on WebKit answers "several" for every grid whose page does not say otherwise, which is no word of
  /// the page's.
  private func saysSeveral(_ lists: [P.Element]) -> Bool {
    return lists.contains { !["AXTable", "AXGrid"].contains(platform.info($0)?.role ?? "") && platform.keepsSeveralChoices($0) == true }
  }

  /// A menu item has no chosen state of its own. A row of a list that came up for this call has none once that
  /// list is gone: a browser may go on answering for the row, with what it read when the list was up. A row of a
  /// list that is the control stays.
  func isSpent(_ index: Int) -> Bool {
    guard rowsSelect, found.indices.contains(index) else { return true }
    return source != .ownList && !listShowing()
  }

  /// The control's app says that the element is gone, or what answers in its place is no longer the control: an
  /// element of another role, as is left of one whose page went away with the choice. An app that does not answer
  /// in time still has the control, and so does one that answers for it as before.
  var gone: Bool {
    switch platform.liveInfo(element) {
    case .gone: return true
    case .ok(let now): return now.role != role
    case .denied, .unresponsive: return false
    }
  }

  /// The menu items under an element, in the menu's order: an open menu's choices, or the ones a pop-up button
  /// lists while closed. A group inside a menu is a section of it (a select's optgroup): its title is not an
  /// option, and the items it holds are. A separator has no name, and what is not a menu item is not an option.
  /// Both shapes of a grouped select read the same way: its items inside a group, or all of them side by side
  /// with the group's title as a disabled item among them.
  private func menuItems(under e: P.Element, menus: Int = 0, groups: Int = 0) -> [Entry] {
    var out: [Entry] = []
    let kids = platform.children(e)
    if kids.count > 1000 { cut = true; stopped = true }
    for k in kids.prefix(1000) {
      guard let i = platform.info(k) else { continue }
      if i.role == "AXMenu" { if menus < 2 { out += menuItems(under: k, menus: menus + 1, groups: groups) } }
      else if i.role == "AXGroup" { if groups < 3 { out += menuItems(under: k, menus: menus, groups: groups + 1) } }
      else if i.role.hasPrefix("AXMenuItem"), !i.label.isEmpty { out.append((i.label, k, i.enabled)) }
    }
    return out
  }

  /// The options under a list, in the list's order. A row and the text inside it are one option: the outer one.
  /// A table's row has no name of its own and is what the selection is kept on: it is the option, named by its
  /// first text. A group with a title around options (role group in a list box, an optgroup) is a section: its
  /// title is not an option, and what it holds is. A heading is a title too.
  private func listOptions(under list: P.Element, limit: Int = .max) -> [Entry] {
    var out: [Entry] = []
    var seen = 0
    func walk(_ e: P.Element, _ depth: Int) {
      for k in platform.children(e) {
        guard out.count < limit else { return }
        guard seen < 800 else { cut = true; stopped = true; return }
        seen += 1
        guard let i = platform.info(k), i.role != "AXHeading" else { continue }
        var label = name(i)
        if label.isEmpty, i.role == "AXRow" { label = firstText(under: k) }
        if optionRoles.contains(i.role), !label.isEmpty, !(i.role == "AXGroup" && isSection(k, label)) {
          out.append((label, k, i.enabled))
        } else if depth < 4 {
          walk(k, depth + 1)
        }
      }
    }
    walk(list, 1)
    return out
  }

  /// Whether a group with a name is a section of a list and not a row of it: it holds something option-like that
  /// is called by other words than the group's own. A group that is one row holds only its own words.
  private func isSection(_ group: P.Element, _ label: String) -> Bool {
    let own = OptionMatch.norm(label)
    var queue = platform.children(group).prefix(40).map { ($0, 1) }
    var head = 0
    while head < queue.count, head < 60 {
      let (e, depth) = queue[head]; head += 1
      guard let i = platform.info(e) else { continue }
      var text = name(i)
      if text.isEmpty, i.role == "AXRow" { text = firstText(under: e) }
      let inner = OptionMatch.norm(text)
      if optionRoles.contains(i.role), !inner.isEmpty {
        if !own.contains(inner) { return true }
      } else if depth < 3 {
        queue += platform.children(e).prefix(40).map { ($0, depth + 1) }
      }
    }
    return false
  }

  /// The first text inside a row, its cells in order: what the row is called.
  private func firstText(under row: P.Element) -> String {
    var queue = Array(platform.children(row).prefix(12))
    var head = 0
    while head < queue.count, head < 40 {
      let e = queue[head]; head += 1
      guard let i = platform.info(e) else { continue }
      let text = name(i)
      if !text.isEmpty { return text }
      queue += platform.children(e).prefix(12)
    }
    return ""
  }

  /// The lists a control holds or names as its own: a combo box's list inside it, and what aria-controls or
  /// aria-owns point at.
  private func ownedLists() -> [P.Element] {
    var lists = platform.linkedElements(element).filter { listRoles.contains(platform.info($0)?.role ?? "") }
    var queue = platform.children(element).prefix(40).map { ($0, 1) }
    var head = 0
    while head < queue.count, head < 120 {
      let (e, depth) = queue[head]; head += 1
      guard let i = platform.info(e) else { continue }
      if listRoles.contains(i.role), i.role != "AXMenu" { if !lists.contains(e) { lists.append(e) }; continue }
      if depth < 3 { queue += platform.children(e).prefix(40).map { ($0, depth + 1) } }
    }
    return lists
  }

  /// Their options. Only rows that are showing count: a list kept in the page while closed lists nothing.
  private func ownLists() -> [Entry] {
    ownedLists().flatMap { listOptions(under: $0) }.filter { width($0.element) > 1 }
  }

  /// One look over the whole page for the lists that are showing, each with what it reads as: its role, its name
  /// and where it starts. nil when the look could not reach the end, so that "new" cannot be told from "was there".
  private func lookOverPage() -> [(element: P.Element, reads: String)]? {
    guard let page else { return nil }
    var lists: [(element: P.Element, reads: String)] = []
    var queue = [page], head = 0
    let deadline = Date().addingTimeInterval(1.2)
    while head < queue.count {
      if head >= 5000 || (head % 64 == 0 && Date() > deadline) { return nil }
      let e = queue[head]; head += 1
      guard let g = platform.glance(e) else { continue }
      if listRoles.contains(g.role), let f = platform.info(e)?.frame, f.width > 1 {
        lists.append((e, "\(g.role) \(g.name) " + String(format: "%.0f,%.0f", Double(f.minX), Double(f.minY))))
      }
      queue += g.children
    }
    return lists
  }

  /// Before a control in a page is opened: the lists that are showing, so that a list the page draws somewhere else
  /// can be told from one that was there. A select's own menu is not in the page, so it needs none.
  private func takeBaseline() {
    guard inWeb, listsAtStart == nil, page == nil, !opensNativeMenu() else { return }
    var cur: P.Element? = element
    for _ in 0..<60 {
      guard let c = cur else { break }
      if platform.glance(c)?.role == "AXWebArea" { page = c }   // the outermost one: a frame's list may be drawn in its parent
      cur = platform.parent(c)
    }
    guard let seen = lookOverPage() else { return }
    listsAtStart = (Set(seen.map(\.element)), Set(seen.map(\.reads)))
    lastLook = seen
  }

  func options() -> [String] {
    cut = false; stopped = false
    var list = menuItems(under: element)
    var from = Source.ownMenu
    var up = false
    if !list.isEmpty { up = platform.state(element)?.expanded == true || ownMenu() != nil }
    if list.isEmpty, listRoles.contains(role) { list = listOptions(under: element); from = .ownList }
    if list.isEmpty {
      list = ownLists(); from = .linked; up = true
      if !list.isEmpty, ownedBy == nil {
        ownedBy = platform.linkedElements(element).contains { listRoles.contains(platform.info($0)?.role ?? "") } ? "named" : "held"
      }
    }
    // A menu open on the app (an HTML select's, a combo box's): only one that opened during this call.
    if list.isEmpty, let menu = ownMenu() {
      list = menuItems(under: menu)
      if list.isEmpty { list = listOptions(under: menu) }
      from = .openMenu; up = true
    }
    // A dropdown drawn elsewhere in the page, which the control does not name: the one list that came up since this
    // call opened the control or typed into it, where something ties it to the control. Only when the look before
    // that saw the whole page.
    if list.isEmpty, tried || typedFilter, let listsAtStart {
      list = pageOptions(listsAtStart)
      from = .page; up = true
    }
    found = list
    source = list.isEmpty ? .none : from
    if source != .none, source != .page { readOwn = true }
    // The tie of the list that was last read stays once that list is gone, as it is after a choice.
    if source == .linked { tie = ownedBy } else if source != .page, source != .none { tie = nil }
    listUp = up && !list.isEmpty
    // A list that came up later than its way of opening was watched for still came up by it.
    if listUp, tried, opened.isEmpty, !typedFilter { opened = lastWay }
    return list.map(\.label)
  }

  /// A list that was not showing before the control was opened came up during the call. That alone does not make it
  /// the control's: a page puts up lists for reasons of its own (messages, a feed, an echo of what was typed), and a
  /// press in one of those is a press on the page. The one list that came up is the control's where something ties
  /// it to the control:
  ///
  /// - the control says that it is open, which it did not when the call began (`says_open`);
  /// - or the list stands at the control and came up by the way of opening, before any text was typed, so that
  ///   nothing was there to be echoed (`position`);
  /// - or it stands at the control, came up after the text, and one of its rows is that text, apart from case and
  ///   spacing (`position` too).
  ///
  /// In a list that only its place ties to the control, a row is an option after typed text only where it is that
  /// text: one that merely holds the text may be the page's own words about it, and is never pressed.
  ///
  /// A list the control names or holds is read before this one is looked for. Several lists that came up, one that
  /// stands elsewhere, or one at the control after typed text with no row that is the text: nothing is read as an
  /// option, and `untied` says which. A list without a row is no trouble of that kind: it offers nothing. Of a list
  /// that is tied every option is read, so a miss can say what is offered and a text that fits two options is seen
  /// to. Only a list counts. Text that appeared in the page and holds the wanted words is not an option, however
  /// lately it came. A list that the page drew again where one was showing, under the same name, is not new, and
  /// neither is one the control is inside of.
  ///
  /// A list that came up is read again while it shows. While none has, the page is looked over once after each thing
  /// this call did that can bring one up (a way of opening, the typed text), and then at widening gaps while the
  /// flow waits, six times at most after each: a long page takes a while each time.
  private func pageOptions(_ atStart: (elements: Set<P.Element>, reads: Set<String>)) -> [Entry] {
    let had = pageLists.count
    pageLists.removeAll { !showing($0.element) }
    untied = nil
    if pageLists.isEmpty {
      // A list that was up is gone: what stands in its place, if anything does, is looked for at once.
      if had > 0 { nextLook = pauses }
      guard looks < 6, pauses >= nextLook else { return [] }
      looks += 1; nextLook = pauses + looks
      guard let now = lookOverPage() else { return [] }
      lastLook = now; lookedSince = true
      // Not a list the control is inside of: a list around the control is not one the control put up.
      pageLists = now.filter {
        !atStart.elements.contains($0.element) && !atStart.reads.contains($0.reads) && !isSameOrInside($0.element, element)
          && !isSameOrInside(element, $0.element, limit: 60)
      }
    }
    // A list inside a list that is new too is part of it.
    let top = pageLists.filter { one in !pageLists.contains { $0.element != one.element && isSameOrInside(one.element, $0.element, limit: 8) } }
    guard let one = top.first else { return [] }
    var list: [Entry] = []
    for fresh in pageLists {
      for option in listOptions(under: fresh.element) where width(option.element) > 1 {
        let twice = list.contains { $0.element == option.element }
        if !twice { list.append(option) }
      }
    }
    // Several lists came up, and nothing says which of them is the control's. Lists without a row offer nothing to
    // press, whichever they are.
    guard top.count == 1 else {
      if !list.isEmpty { untied = .several(top.count) }
      return []
    }
    // What ties it is asked at every look: what the control says now, and where the list stands now.
    let by: String
    if platform.state(element)?.expanded == true {
      by = "says_open"
    } else if !standsAtControl(one.element) {
      if !list.isEmpty { untied = .elsewhere }
      return []
    } else {
      by = "position"
    }
    tied = (one.element, one.reads)
    guard !list.isEmpty else { return [] }
    // Where the list stands is all that ties it, and text was typed: a page may write that text into a row of its
    // own (a message, an offer to add it). So only a row that is the text is an option here, whenever the list came.
    if by == "position", typedFilter {
      let labels = list.map(\.label)
      guard OptionMatch.pick(want, among: labels, exact: true) != .none else {
        var fits: [Int] = []
        switch OptionMatch.pick(want, among: labels) {
        case .one(let i): fits = [i]
        case .ambiguous(let hits): fits = hits
        case .none: break
        }
        untied = .afterText(fits.map { labels[$0] })
        return []
      }
    }
    tie = by
    return list
  }

  /// Whether a list stands at the control: its frame touches or overlaps the control's, grown by `listReach` on
  /// every side. Above the control counts as below it does. Frames are what the app reports for each element.
  private func standsAtControl(_ list: P.Element) -> Bool {
    guard let c = platform.info(element)?.frame, let l = platform.info(list)?.frame, c.width > 1, c.height > 1, l.width > 1 else { return false }
    let near = c.insetBy(dx: -listReach, dy: -listReach)
    return l.minX <= near.maxX && l.maxX >= near.minX && l.minY <= near.maxY && l.maxY >= near.minY
  }

  /// The refusal for a list that came up in the page and was not taken for the control's. Nothing in it was pressed
  /// and it is left as it is, with what was typed: the caller is sent to read the window and press the option there.
  private func unread() -> ScreenError? {
    guard inWeb, source == .none, let untied else { return nil }
    let what = AXTree.shortRole(role), wanted = OptionFlow.short(want)
    var extra: JSON = ["reason": "options_unread", "options": [String](), "read": 0]
    let why: String
    switch untied {
    case .several(let n):
      why = "\(n) lists came up in the page during the call and this \(what) names none of them as its own, so which of them is its list could not be told"
    case .elsewhere:
      why = "a list came up in the page during the call, away from this \(what), which neither names it as its own nor says that it opened"
    case .afterText(let fits):
      let names = OptionFlow.some(fits, limit: OptionFlow.named)
      let holds = names.data.isEmpty ? "No row of it holds the text"
        : "No row is exactly \"\(wanted)\". \(fits.count == 1 ? "One holds" : "\(fits.count) hold") the text: \(names.words)\(names.more > 0 ? " and \(names.more) more" : "")"
      why = "the list at this \(what) is taken for its own only by where it stands (the \(what) neither names it nor says that it opened), "
        + "and after typed text only a row that is the text is pressed in such a list. \(holds)"
      if !names.data.isEmpty { extra["candidates"] = names.data; extra["matches"] = fits.count }
    }
    leftUp = true
    return ScreenError(.failed, "the options of this \(what) were not read for \"\(wanted)\": \(why). Nothing in it was pressed, and it was left as it is. "
                         + "Read the window and press the option by its ref", retryable: false, extra: extra)
  }

  /// The list that was taken for the control's is in the page now, with rows or without.
  private var tiedListShows: Bool {
    guard let tied else { return false }
    return pageLists.contains { $0.element == tied.list || $0.reads == tied.reads }
  }

  /// A row that the text fits, in a list that was showing in the page before this call sent anything and is showing
  /// still. Such a list is never read as the control's: it did not come up for this call. It may be the control's
  /// all the same, left open by a call before. The lists at the control are asked first, twenty lists and forty
  /// rows of each at most. No look is taken for it: the lists are those of the last look over the page.
  private func standingRow() -> String? {
    guard let listsAtStart, let lastLook else { return nil }
    let flags = (cut, stopped)
    defer { (cut, stopped) = flags }
    let standing = lastLook.filter {
      (listsAtStart.elements.contains($0.element) || listsAtStart.reads.contains($0.reads))
        && !isSameOrInside($0.element, element) && !isSameOrInside(element, $0.element, limit: 60) && showing($0.element)
    }
    let near = standing.filter { standsAtControl($0.element) }, far = standing.filter { !standsAtControl($0.element) }
    for list in (near + far).prefix(20) {
      let labels = listOptions(under: list.element, limit: 40).filter { width($0.element) > 1 }.map(\.label)
      switch OptionMatch.pick(want, among: labels) {
      case .one(let i): return labels[i]
      case .ambiguous(let hits): return labels[hits[0]]
      case .none: continue
      }
    }
    return nil
  }

  /// Why "nothing was listed" cannot be said of a control in a page: one of its lists may be up without having been
  /// seen as a list that came up for this call. A list is the control's only where it came up during the call, so
  /// "nothing came up" says "nothing is listed" only where a list would have been seen:
  ///
  /// - the control did not read as open when the call began: a list that was up then is not told from the page;
  /// - the page was looked over to its end before anything was sent, and again after the last thing this call sent;
  /// - the control does not say now that it is open while no list of its own is seen;
  /// - and no list that was showing all along holds a row the text fits.
  ///
  /// Not where the control names or holds its list: that list is read as it is, whenever it came up. Otherwise the
  /// options were not read, and that is the answer. Nothing is pressed and nothing is closed or taken out of the
  /// field: with the window in front the same would be met, so the caller is sent to read the window and press the
  /// option there.
  private func unseen() -> ScreenError? {
    guard inWeb, !readOwn, !ownedLists().contains(where: { showing($0) }) else { return nil }
    let what = AXTree.shortRole(role)
    let why: String
    if openAtStart {
      why = "this \(what) read as open when the call began, so its list was up before anything was sent, and a list that was showing all along is not told from the rest of the page"
    } else if listsAtStart == nil {
      why = "the page could not be looked over to its end before this \(what) was opened, so a list that came up could not be told from one that was showing before"
    } else if !lookedSince, !tiedListShows {
      why = "the page was not looked over to its end after the last thing this call sent, so a list that came up for it was not seen"
    } else if platform.state(element)?.expanded == true, !tiedListShows {
      why = "this \(what) says that it is open, and no list was found that came up for it: what it put up is not a list, or was showing before the call"
    } else if let row = standingRow() {
      why = "a list that was showing in the page before the call holds \"\(OptionFlow.short(row))\". It may be this \(what)'s own, left open before the call, "
        + "and a list that was showing all along is not read as one that came up"
    } else {
      return nil
    }
    leftUp = true
    return ScreenError(.failed, "the options of this \(what) were not read for \"\(OptionFlow.short(want))\": \(why). No option was pressed, and nothing was closed or taken out of the field. "
                         + "Read the window and press the option by its ref", retryable: false, extra: ["reason": "options_unread", "options": [String](), "read": 0])
  }

  /// This call did something that can bring a list up: the page is looked over for one at once, and then again as
  /// the flow waits.
  private func stirredPage() { looks = 0; nextLook = pauses; lookedSince = false }

  /// Whether an element that was read before is still in the page. A browser goes on answering for an element the
  /// page has taken out (a list it closed), and with a frame it borrows from what is around it: so in a page the
  /// element has to be among its parent's children.
  private func attached(_ e: P.Element) -> Bool {
    guard inWeb else { return true }
    guard let p = platform.parent(e) else { return false }
    return platform.children(p).contains(e)
  }

  /// Whether an element that was read before is in the page now, with a size.
  private func showing(_ e: P.Element) -> Bool { width(e) > 1 && attached(e) }

  /// Whether the list the options were read from is showing now. It is read again: the rows that were read before
  /// may be gone while the list stands, and may go on answering once the page has closed it.
  private func listShowing() -> Bool {
    let flags = (cut, stopped)
    defer { (cut, stopped) = flags }
    let hasRows: (P.Element) -> Bool = { list in self.listOptions(under: list, limit: 8).contains { self.width($0.element) > 1 } }
    switch source {
    case .linked: return ownedLists().contains(where: hasRows)
    case .page: return pageLists.contains { self.showing($0.element) && hasRows($0.element) }
    case .none, .ownMenu, .ownList, .openMenu: return false
    }
  }

  private func isOpen() -> Bool {
    if platform.state(element)?.expanded == true { return true }
    if ownMenu() != nil { return true }
    // Focus went somewhere new outside the control: a search field took it when the list opened.
    if let f = platform.focusedElement(pid: w.pid), f != focusAtStart, !isSameOrInside(f, element) {
      if tried, let fi = platform.info(f), AXTree.textRoles.contains(fi.role), !fi.secure { searchField = f }
      return true
    }
    return false
  }

  /// Whether the list the options were read from is still up.
  private func listStillUp() -> Bool {
    switch source {
    case .ownMenu, .openMenu: return platform.state(element)?.expanded == true || ownMenu() != nil
    case .linked, .page: return listShowing()
    case .ownList, .none: return false
    }
  }

  func open() throws -> Bool {
    // A list is the control and shows what it has: there is nothing to open, and a press on it would be a command.
    if listRoles.contains(role) { return false }
    if tried { return true }
    if isOpen() {
      if !touched { openAtStart = true }
      return sawMenu
    }
    guard let info = platform.info(element) else { return false }
    if !foreground, opensNativeMenu() {
      heldFor = needsFront("the options of this \(AXTree.shortRole(role)) cannot be read while it is closed")
      return false
    }
    takeBaseline()
    /// Whether the control shows as open after `how`: it says so, or options appeared.
    func cameOpen(_ how: String) -> Bool {
      tried = true; lastWay = how
      stirredPage()
      if settle(300, isOpen) || !options().isEmpty {
        opened = how
        return true
      }
      // A list that came up and was not taken for the control's still came up: no second way of opening follows
      // it, which could take it away again. Whether this way opened the control is not known, so it is not said.
      return untied != nil
    }
    /// A control that took an action and does not say whether it is open gets nothing more: a second way of
    /// opening it could close it again.
    func mute() -> Bool { platform.state(element)?.expanded == nil }
    /// One accessibility action. True when the ladder ends here: the control opened, cannot say, or the action may
    /// still be under way (an open menu holds its press until it closes).
    func act(_ action: String, _ how: String) throws -> Bool {
      try hooks.willSend()
      let r = platform.perform(element, action: action, timeout: 0.5)
      try hooks.refuseDenied(r)
      switch r {
      case .unsupported: return false
      case .ok: left(); return cameOpen(how) || mute()
      case .failed, .stillRunning: left(); _ = cameOpen(how); return true
      }
    }
    // Its own AXShowMenu first, outside web content only: in a page that opens the browser's context menu.
    if !inWeb, menuRoles.contains(role), info.actions.contains("AXShowMenu"), try act("AXShowMenu", "ax_show_menu") { return true }
    if info.actions.contains("AXPress"), try act("AXPress", "ax_press") { return true }
    // A control that takes text may open its list when it takes the keyboard focus. No key follows: a key that
    // opens a list also moves through its options, and the control may act on each one it passes. One that has the
    // focus already gets nothing from a second write. And a field of a WebKit page is not given the focus in the
    // background: its browser would come to the front for it. That is left to a call with the window in front.
    if AXTree.textRoles.contains(role), !info.secure, !focusIsOn(element) {
      if focusTakesFront(element) {
        heldFor = needsFrontToFocus()
      } else {
        try hooks.willSend()
        if platform.setFocused(element) {
          left()
          if settle(200, { self.focusIsOn(self.element) }), cameOpen("focus") { return true }
        }
      }
    }
    // Last, a pointer click on it: it still reads closed, so this cannot close it again.
    if let f = info.frame, f.width > 1, try hooks.click(element, WindowSpace.center(f)) {
      sentEvents = true; touched = true
      _ = cameOpen("click")
    }
    return tried
  }

  func filter(_ text: String) throws -> String? {
    // Where the typing goes: the search field that took the focus when the list opened, or the control itself when
    // it takes text. Never a password field, never a field outside the control that had the focus before, and never
    // a closed list: keys there move through its options.
    var target: P.Element?
    if tried, let f = platform.focusedElement(pid: w.pid), f != element, f != focusAtStart,
       let fi = platform.info(f), AXTree.textRoles.contains(fi.role), !fi.secure, platform.elementWindowIDs(f).contains(w.id) || isSameOrInside(f, element) {
      target = f
    } else if AXTree.textRoles.contains(role) {
      target = element
    }
    guard let field = target, let fi = platform.info(field), !fi.secure, fi.enabled else { return nil }
    // A list came up by the way of opening and was not taken for the control's: it is left as it is for the caller
    // to read, and no text is typed under it.
    if untied != nil { return nil }
    let before = platform.value(field) ?? ""
    // The field holds this very text already. Writing it again is nothing every page hears of, and what the field
    // reads afterwards cannot tell: only a list that comes up shows that it did something.
    let held = Runner<P>.sameText(before, text)
    stirred = true; typedFilter = true
    let holdsText = { Runner<P>.sameText(self.platform.value(field) ?? "", text) }
    /// The text is in the field by a write that took no key. A write that the field's app enters as typing was
    /// heard whatever the field held, and `shows` is what the field reads after it where that is not the text.
    /// After any other write to a field that held the text before, what the field reads cannot tell that the
    /// write did anything, so the refusal for a field that then lists nothing is made ready.
    func written(asTyping: Bool, shows: String? = nil) -> String {
      if held, !asTyping {
        heldAlready = ScreenError(.failed, "the field already held \"\(OptionFlow.short(text))\" and listed no options for it, and none came up when the same text was written again. "
                                 + "Empty the field first (set_field with no text), then choose again",
                               retryable: false, extra: ["reason": "unsupported_action"])
      } else {
        heard = (field, shows ?? text)
      }
      stirredPage()
      return "typed"
    }
    // A filter can arrive after its reply times out. Neither keys nor a cleanup write may race it.
    func checkFilter(_ result: AXOutcome) throws {
      try hooks.refuseDenied(result)
      switch result {
      case .ok, .unsupported: return
      case .failed, .stillRunning:
        filterUncertain = true
        left()
        throw ScreenError(.failed, "the filter write may have reached the field. Read the control before choosing again",
                          retryable: false, extra: ["reason": "delivery_unknown"])
      }
    }
    // Behind, a field of a WebKit page that has the page's focus takes the text as its value. The page types it
    // there in place of what the field held and hears it as it hears keys: no key goes, no keyboard focus is
    // written, and the browser stays where it is. Not while the app names a password field as its keyboard focus:
    // a value could go there unseen. With the window in front the text is typed by keys, as before.
    var valueWritten = false
    if !foreground, entersValueAsTyping(field), !platform.isFocusedSecure(pid: w.pid) {
      try hooks.willSend()
      let entered = platform.setValue(field, text, otherKind: false)
      try checkFilter(entered)
      if case .unsupported = entered {} else {
        left(); typedInto = (field, before)
        if settle(300, holdsText) { return written(asTyping: true) }
        // The write was answered, so a value went to the field. A page may make something else of what is typed
        // (its own spelling, a completion). Where the field reads otherwise than before the write, the page heard
        // the text as typing all the same: a list is looked for as after any typed text, and no key follows.
        valueWritten = true
        if let now = platform.value(field), !Runner<P>.sameText(now, before) { return written(asTyping: true, shows: now) }
      }
    }
    // The field's whole text is replaced through its selection where the field allows it: no key window is needed.
    // A browser on WebKit answers that write for a field of its page and leaves the field as it was. So there it
    // is not sent: nothing waits for it, and a reply that came late cannot end the choice as a write that may
    // have reached the field. A field that holds the text already keeps the write: nothing shows there in any
    // browser, and the refusal for such a field is made ready by it.
    if held || !ignoresSelectionWrite(field) {
      try hooks.willSend()
      let replaced = platform.replaceTextViaSelection(field, text)
      try checkFilter(replaced)
      // One the app answered and did not show changed a selection at most: it went, and no text is in the field.
      if !replaced.sentNothing { left() }
      if case .unsupported = replaced {} else { typedInto = (field, before) }
      if replaced == .ok, settle(300, holdsText) { return written(asTyping: false) }
    }
    // Keys, where they reach this window, and only into a field that is empty. What a field holds is replaced,
    // never added to, and nothing here selects it all: an app's Select All shortcut may be another command.
    guard (platform.value(field) ?? "").isEmpty else {
      // A value that was written and answered went to the field: the refusal says so, and not that nothing was typed.
      let what = held ? "the field already holds this text and lists no options for it, so nothing was typed into it"
        : valueWritten ? "the text was written to the field as a value, which the field did not show, and the field is not empty, so no keys were typed after it"
        : "the field holds text that could not be replaced, so nothing was typed into it"
      throw unseen() ?? ScreenError(.failed, "\(what). Empty the field first (set_field with no text), then choose again",
                                    retryable: false, extra: ["reason": "unsupported_action"])
    }
    try hooks.keysReach()
    // Keys go to whatever holds the keyboard: only once that is this field. A field that holds it already is not
    // given it again. One of a WebKit page is not given it in the background at all, where the write would bring
    // its browser to the front: nothing is typed, and the refusal names the call that types it.
    if !focusIsOn(field) {
      if focusTakesFront(field) {
        heldFor = heldFor ?? needsFrontToFocus()
        return nil
      }
      try hooks.willSend()
      guard platform.setFocused(field) else { return nil }
      left()
      guard settle(250, { self.focusIsOn(field) }) else { return nil }
    }
    // The sender asks once more whether a password field holds the keyboard, and refuses the text if one does.
    // A key that went down was sent, also where the rest of the text is then refused: only a refusal before the
    // first key still says that nothing was.
    sentEvents = true
    typedInto = (field, before)   // before the keys: text that stopped halfway is taken out again too
    try hooks.type(text, { self.touched = true })
    heard = (field, text)
    stirredPage()
    return "typed"
  }

  /// The nearest element above an option that offers a press and still covers it: the row around its text. Never
  /// the list itself, the page or the window.
  private func pressableAncestor(_ e: P.Element) -> P.Element? {
    guard let center = platform.info(e)?.frame.map(WindowSpace.center) else { return nil }
    var cur = e
    for _ in 0..<2 {
      guard let p = platform.parent(cur), let i = platform.info(p) else { return nil }
      if listRoles.contains(i.role) || ["AXWebArea", "AXWindow", "AXScrollArea"].contains(i.role) { return nil }
      // What holds another option too is a section of the list, not this option's row.
      if found.contains(where: { $0.element != e && self.isSameOrInside($0.element, p, limit: 3) }) { return nil }
      if i.enabled, i.actions.contains("AXPress"), i.frame?.insetBy(dx: -1, dy: -1).contains(center) == true { return p }
      cur = p
    }
    return nil
  }

  func choose(_ index: Int) throws -> String {
    guard found.indices.contains(index) else {
      throw ScreenError(.failed, "the list of options changed while choosing; read the window again", extra: ["reason": "options_changed"])
    }
    let (label, option, _) = found[index]
    guard let info = platform.info(option) else {
      throw ScreenError(.failed, "the option went away before it was pressed; read the window again", extra: ["reason": "options_changed"])
    }
    // Read again at the last moment: a disabled option is never pressed, selected or clicked.
    guard info.enabled else {
      throw ScreenError(.failed, "option \"\(OptionFlow.short(label))\" is disabled: it cannot be chosen until the control enables it",
                        retryable: false, extra: ["reason": "disabled"])
    }
    let before = current()
    let wasUp = listUp, from = source, rows = rowsSelect
    let selectedBefore = rows ? platform.state(option)?.selected : nil
    wasOff = rows && selectedBefore != true ? option : nil
    func chosen() -> Bool {
      let now = current()
      if OptionMatch.isCurrent(now, label) { return true }
      if now != before, OptionMatch.norm(now).contains(OptionMatch.norm(label)) { return true }
      if rows, selectedBefore != true, platform.state(option)?.selected == true { return true }
      return wasUp && !listStillUp()   // the list closed on the press
    }
    /// How the option was taken, once a step went out that the app took or may have taken. An option may be a
    /// command, and a control may act on every change: so past that point nothing more is sent that could choose,
    /// whatever the control shows. Only a step the app certainly did not take is followed by another way.
    var how: String?
    func took(_ way: String) {
      left()
      sent = true; how = way
      _ = settle(500, { chosen() || self.gone })
    }
    func press(_ target: P.Element) throws {
      try hooks.willSend()
      let r = platform.perform(target, action: "AXPress", timeout: 2)
      try hooks.refuseDenied(r)
      if case .unsupported = r { return }
      took("ax_press")
    }

    if info.actions.contains("AXPress") { try press(option) }
    if how == nil, let row = pressableAncestor(option) { try press(row) }
    // A row of a list takes a selection where it takes no press. Never a menu item: its selection is the highlight.
    if how == nil, from == .ownList || from == .linked {
      try hooks.willSend()
      let r = platform.setAttribute(option, "AXSelected", .bool(true))
      try hooks.refuseDenied(r)
      if case .unsupported = r {} else { took("ax_select") }
    }
    // The items a pop-up listed while closed took no press: open it and press the one in the open list. Its menu
    // takes the keyboard, so only in the foreground. Nothing was sent that could have chosen.
    if how == nil, !wasUp, from == .ownMenu, !reopened {
      guard foreground || !opensNativeMenu() else {
        throw needsFront("option \"\(OptionFlow.short(label))\" could not be chosen while the \(AXTree.shortRole(role)) is closed")
      }
      reopened = true
      if try open(), settle(600, { !self.options().isEmpty && self.listUp }), let j = found.firstIndex(where: { $0.label == label }) {
        return try choose(j)
      }
    }
    // A pointer click on the option, last: only where the option is what the click lands on in this window.
    if how == nil, wasUp || from == .ownList, from == .linked || from == .page || from == .ownList,
       let f = info.frame, f.width > 1, try hooks.click(option, WindowSpace.center(f)) {
      sentEvents = true
      took("click")
    }
    guard let how else {
      throw ScreenError(.failed, "option \"\(OptionFlow.short(label))\" takes no press, no selection and no click here. Read the control and act on the option by its ref",
                        retryable: false, extra: ["reason": "unsupported_action"])
    }
    // The row read as selected before the step and reads as not selected after it, in a list that is still up,
    // and the control does not read the option as its choice: the step took the selection off, as a press does
    // in a list that keeps several choices. That was read, so it is said, and nothing is sent after it.
    if rows, selectedBefore == true, showing(option), platform.state(option)?.selected == false, !OptionMatch.isCurrent(current(), label) {
      throw ScreenError(.failed, "option \"\(OptionFlow.short(label))\" read as selected before the one step this call sent (\(how)), and reads as not selected after it: "
                          + "the step took its selection off, as a press does in a list that keeps several choices. Read the control before choosing again",
                        retryable: false, extra: ["reason": "not_chosen"])
    }
    return how
  }

  /// Whether a list that came up in the page for this call, by a way of opening or by the text typed, is still up.
  private func pageListUp() -> Bool {
    guard tried || typedFilter else { return false }
    if platform.state(element)?.expanded == true { return true }
    return listShowing()
  }

  /// Whether the keyboard focus of the window's app is on the control, on one of the options that were read or the
  /// list around them, or in the dropdown's own field: the one this call typed into, or the one that took the
  /// focus when the list opened. Only there does an Escape close that list and nothing else. Anywhere else it
  /// would be the Escape of whatever holds the keyboard: another field, a dialog.
  private func listHoldsFocus(_ typedField: P.Element?) -> Bool {
    guard let f = platform.focusedElement(pid: w.pid) else { return false }
    if isSameOrInside(f, element) || f == typedField || f == searchField { return true }
    if found.contains(where: { $0.element == f }) { return true }
    guard let first = found.first?.element, listRoles.contains(platform.info(f)?.role ?? "") else { return false }
    return isSameOrInside(first, f, limit: 5)
  }

  func dismiss(afterChoice: Bool) -> Bool {
    if filterUncertain { return ownMenu() == nil && !pageListUp() }
    // A menu this call opened holds the keyboard until it closes: cancelled through accessibility, in the background.
    for _ in 0..<2 {
      guard let menu = ownMenu() else { break }
      // A cancel the menu took is input as well. It tells the runner only: what this call touched is not changed
      // by closing what it opened.
      if case .unsupported = platform.perform(menu, action: "AXCancel", timeout: 2) {} else { hooks.didSend() }
      if settle(200, { self.ownMenu() == nil }) { break }
      // AppKit context menus answer the menu's cancel without closing; cancelling an item closes them.
      if let item = platform.children(menu).first(where: { self.platform.info($0)?.actions.contains("AXCancel") == true }) {
        if case .unsupported = platform.perform(item, action: "AXCancel", timeout: 2) {} else { hooks.didSend() }
        _ = settle(200, { self.ownMenu() == nil })
      }
    }
    // What was left for the caller to read and press in stays as it is, with the text in the field: nothing more
    // is sent, and the reply says that a list is up.
    if leftUp, !afterChoice { typedInto = nil; return false }
    if !afterChoice {
      let typedField = typedInto?.field
      // A filter typed into a field is taken out again where that needs no key.
      if let typed = typedInto, platform.value(typed.field) != typed.old, (try? hooks.willSend()) != nil {
        if !platform.replaceTextViaSelection(typed.field, typed.old).sentNothing { left() }
      }
      typedInto = nil
      // A list in the page is closed through the control where it takes that. Else by Escape, and only where the
      // key goes to that list: it is still open, keys reach this window, and the list holds the keyboard focus.
      // Otherwise nothing is sent, and the caller is told that a list may still be open. Nothing is sent either
      // once the person has taken the window.
      if pageListUp(), (try? hooks.willSend()) != nil {
        let folded = platform.setAttribute(element, "AXExpanded", .bool(false))
        if case .unsupported = folded {} else { left() }
        if case .ok = folded, settle(300, { !self.pageListUp() }) {}
        else if pageListUp(), listHoldsFocus(typedField), (try? hooks.keysReach()) != nil, !platform.isFocusedSecure(pid: w.pid), (try? hooks.willSend()) != nil {
          sentEvents = true; touched = true
          try? hooks.key("escape")
          _ = settle(300, { !self.pageListUp() })
        }
        // A list that a press on the control put up, and that is up still: the same press once more takes it away
        // where the control is a toggle, as a button with a list of its own is. It needs no keyboard, and it is
        // the press this call already sent to the same control. Where the list stays, the reply says so.
        if opened == "ax_press", pageListUp(), (try? hooks.willSend()) != nil {
          let again = platform.perform(element, action: "AXPress", timeout: 2)
          if case .unsupported = again {} else {
            left()
            _ = settle(300, { !self.pageListUp() })
          }
        }
      }
    }
    // After a choice nothing more is sent. A page that closed its list on the press can still read as it did for a
    // moment, where its browser hands the tree over a little later than the page changes: the list gets that moment
    // before the reply says that it is still up.
    if afterChoice, pageListUp() { _ = settle(300, { !self.pageListUp() }) }
    return ownMenu() == nil && !pageListUp()
  }
}
