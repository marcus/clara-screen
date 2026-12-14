// `choose`: brings a dropdown to an option named by its text. A native pop-up button, an HTML select, a combo box,
// a list box, or a dropdown a page draws itself. The match rule and the flow (read first, list the options, open
// the control only when it does not list them closed, choose, read back, close what this call opened) are pure and
// tested with a fake driver; AXOptionDriver carries them out on the accessibility tree.
//
// A native menu takes the whole desktop's keyboard while it is open, so the driver never opens one in the
// background: it presses an item the control lists while closed, or types the first letters of the option into a
// closed HTML select, and otherwise answers needs_foreground.
import Foundation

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

  /// The keys that bring a closed list to `label` by type-ahead: its shortest start that no other option shares,
  /// never ending on a space. Nil when another option starts with the whole label (typing could stop on that one),
  /// when the label is not in the list exactly once, or when it holds a key that leaves the control.
  ///
  /// A browser's list takes a second key that repeats the first as "the next option with this letter", not as a
  /// longer start, and goes back to matching everything typed at the first key that differs. So keys that are one
  /// character over and over go on to the first that is another, and there is none to send when the label has none.
  public static func typeAhead(_ label: String, among labels: [String]) -> String? {
    func plain(_ s: String) -> String { AXTree.fold(s.trimmingCharacters(in: .whitespaces)) }
    let mine = label.trimmingCharacters(in: .whitespaces)
    guard !mine.isEmpty, !mine.contains(where: { $0.isNewline || $0 == "\t" }) else { return nil }
    let me = plain(mine)
    var same = 0
    let others = labels.map(plain).filter { other in
      if other == me { same += 1; return false }
      return true
    }
    guard same == 1 else { return nil }
    var keys = ""
    var unique = false
    for ch in mine {
      keys.append(ch)
      if ch == " " { continue }
      if !unique {
        let typed = AXTree.fold(keys)
        unique = !others.contains(where: { $0.hasPrefix(typed) })
      }
      let repeats = keys.count > 1 && Set(keys).count == 1
      if unique, !repeats { return keys }
    }
    return nil
  }
}

// MARK: the flow

/// What `choose` needs from a control, whatever it is made of. The accessibility side reads and presses; the flow
/// below decides.
public protocol OptionDriver: AnyObject {
  /// What the control shows as chosen now; "" when it does not say.
  func current() -> String
  /// The options that can be read now, in order. Empty while the control is closed and does not list them.
  func options() -> [String]
  /// Whether the option at `index` of the last `options()` reads as chosen.
  func isChosen(_ index: Int) -> Bool
  /// Opens the control so that it lists its options. False when it was left as it is.
  func open() throws -> Bool
  /// How this driver opened the control; "" when it did not.
  var opened: String { get }
  /// Why the list was left closed although it could be opened: opening it takes the keyboard and this call may not.
  var heldBack: ScreenError? { get }
  /// Types into the control: a combo box's filter, or a closed list's type-ahead when its options could not be read.
  /// How it was typed, or nil when nothing here takes typing.
  func filter(_ text: String) throws -> String?
  /// Chooses the option at `index` of the last `options()`. Returns how it was chosen.
  func choose(_ index: Int) throws -> String
  /// Closes what this driver opened. After a choice only what holds the keyboard is closed and no key is sent; after a
  /// miss the list is closed by any means and what was typed is put back. True when nothing of it is open afterwards.
  func dismiss(afterChoice: Bool) -> Bool
  func pause(_ ms: Int)
}

public enum OptionFlow {
  /// The longest text an option is named by.
  public static let maxText = 200
  /// How many options a refusal lists, how many candidates it names, and how long each may be.
  static let listed = 20, named = 8, clip = 60

  public struct Outcome: Equatable {
    /// changed: seen to change. no_effect: already chosen, or pressed and nothing moved. unknown: pressed, and the
    /// control shows nothing to judge by.
    public var effect: Effect
    /// How the option was chosen; "none" when it already was.
    public var delivery: String
    /// The full text of the option that was meant.
    public var chosen = ""
    /// What the control showed afterwards.
    public var valueAfter = ""
    /// The control was read back showing the option.
    public var verified = false
    public var already = false
    public var opened = ""
    /// Nothing this call opened is still open.
    public var closed = true
    public var filtered = false

    public var json: JSON {
      var o: JSON = ["chosen": String(chosen.prefix(OptionFlow.maxText)), "value_after": String(valueAfter.prefix(OptionFlow.maxText)),
                     "verified": verified, "delivery": delivery]
      if already { o["already"] = true }
      if !opened.isEmpty { o["opened"] = opened }
      if !closed { o["closed"] = false }
      if filtered { o["filtered"] = true }
      return o
    }
  }

  /// The option text of a request: one line, at most `maxText` characters, and no key that leaves a control.
  public static func wanted(_ text: String?) throws -> String {
    let v = text ?? ""
    guard !v.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
      throw ScreenError(.badRequest, "choose needs text: the option to choose, as the list writes it")
    }
    guard v.count <= maxText, !v.contains(where: { $0.isNewline || $0 == "\t" }) else {
      throw ScreenError(.badRequest, "choose takes one option's text: one line, at most \(maxText) characters")
    }
    return v
  }

  /// Brings a control to the option `want` means. Reads it first and touches nothing when it already shows the
  /// option. Takes the options it lists while closed; when it lists none, opens it and looks; else types `want`
  /// into it (a searchable combo box lists nothing until then) and looks again. One match is chosen and read back.
  /// No match, or several, is refused with what is on offer, after closing what was opened. With `exact` (a host
  /// approved this very text) only an option that is the text, apart from case and spacing, is chosen.
  public static func run(_ d: any OptionDriver, want: String, exact: Bool = false, waitMs: Int = 1500) throws -> Outcome {
    let was = d.current()
    if OptionMatch.isCurrent(was, want) {
      return Outcome(effect: .noEffect, delivery: "none", chosen: was, valueAfter: was, verified: true, already: true)
    }
    var typed: String?   // how the text was typed into the control, once it was
    /// Looks until an option matches, a closed list shows the text typed into it (it took it as type-ahead, and
    /// can only show one of its options), or the time is up. A field shows whatever is typed into it: that is
    /// text set, not an option chosen, and never counts.
    func look(_ ms: Int) -> (options: [String], hit: OptionMatch.Hit, shown: Bool) {
      var waited = 0
      while true {
        let options = d.options()
        let hit = OptionMatch.pick(want, among: options, exact: exact)
        if hit != .none { return (options, hit, false) }
        if typed == "type_ahead", OptionMatch.isCurrent(d.current(), want) { return (options, .none, true) }
        if waited >= ms { return (options, .none, false) }
        d.pause(100); waited += 100
      }
    }
    /// A refusal after closing what was opened: it says whether the list is closed again, and what the control
    /// shows when that is no longer what it showed.
    func leaving(_ e: ScreenError) -> ScreenError {
      var e = e
      let closed = d.dismiss(afterChoice: false)
      let now = d.current()
      var end: [String] = []
      if !closed { end.append("The list is still open; close it before going on.") }
      else if !d.opened.isEmpty { end.append("The list was closed again.") }
      if now != was {
        e.extra["value_after"] = String(now.prefix(maxText))
        end.append("The control now shows \"\(AXTree.clean(now, clip))\".")
      } else {
        end.append("Nothing was chosen.")
      }
      if !d.opened.isEmpty { e.extra["opened"] = d.opened }
      if !closed { e.extra["closed"] = false }
      return ScreenError(e.code, ([e.detail] + end).joined(separator: " "), retryable: e.retryable, extra: e.extra)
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
      if found.shown {
        // What was typed is what the closed list now shows: it took the text as type-ahead.
        let now = d.current()
        return Outcome(effect: .changed, delivery: how, chosen: now, valueAfter: now, verified: true,
                       opened: d.opened, closed: d.dismiss(afterChoice: true), filtered: true)
      }
    }
    // The list could not be looked at from here: that, not "no such option", is the answer.
    if found.hit == .none, let why = d.heldBack { throw leaving(why) }

    let wanted = AXTree.clean(want, clip)
    switch found.hit {
    case .none:
      let offered = found.options.prefix(listed).map { AXTree.clean($0, clip) }
      let more = found.options.count > listed ? " and \(found.options.count - listed) more" : ""
      // A text that names an option only in part is not enough once a host has approved the text itself.
      let partial = exact && OptionMatch.pick(want, among: found.options) != .none
      let what = partial ? "no option is exactly \"\(wanted)\", and here an option is named in full"
        : "no option matches \"\(wanted)\""
      let listing: String = offered.isEmpty ? "; the control listed no options." : ": it offers \(offered.joined(separator: ", "))\(more)."
      throw leaving(ScreenError(.failed, what + listing,
                                retryable: false, extra: ["reason": "option_not_found", "options": offered]))
    case .ambiguous(let hits):
      let names = hits.prefix(named).map { AXTree.clean(found.options[$0], clip) }
      throw leaving(ScreenError(.failed, "\"\(wanted)\" matches \(hits.count) options: \(names.joined(separator: ", ")). Name one in full.",
                                retryable: false, extra: ["reason": "option_ambiguous", "options": names]))
    case .one(let i):
      let label = found.options[i]
      // The text named an option in part, and it is the one already chosen: nothing is pressed.
      if OptionMatch.isCurrent(was, label) || d.isChosen(i) {
        return Outcome(effect: .noEffect, delivery: "none", chosen: label, valueAfter: was, verified: true, already: true,
                       opened: d.opened, closed: d.dismiss(afterChoice: false), filtered: typed != nil)
      }
      var out = Outcome(effect: .noEffect, delivery: "", chosen: label, filtered: typed != nil)
      out.delivery = try closing { try d.choose(i) }
      // Read it back: the control shows the option, or the option reads as chosen.
      var waited = 0
      while true {
        let now = d.current()
        out.valueAfter = now
        let shows = OptionMatch.isCurrent(now, label) || OptionMatch.isCurrent(now, want)
        let holds = now != was && OptionMatch.norm(now).contains(OptionMatch.norm(label))
        if shows || holds || d.isChosen(i) {
          out.verified = true; out.effect = .changed
          break
        }
        if waited >= 800 { break }
        d.pause(100); waited += 100
      }
      if !out.verified {
        // Not shown as chosen. Something still happened when the control changed or no longer offers the option;
        // a control that says nothing about itself gives nothing to judge by.
        if out.valueAfter != was || !d.options().contains(label) { out.effect = .changed }
        else if was.isEmpty { out.effect = .unknown }
      }
      out.opened = d.opened
      out.closed = d.dismiss(afterChoice: out.verified)
      return out
    }
  }
}

// MARK: the accessibility driver

private let optionRoles: Set<String> = ["AXStaticText", "AXMenuItem", "AXRow", "AXCell", "AXGroup", "AXLink", "AXButton",
                                        "AXRadioButton", "AXCheckBox", "AXMenuItemCheckbox", "AXMenuItemRadio"]
private let listRoles: Set<String> = ["AXList", "AXMenu", "AXTable", "AXOutline", "AXGrid"]
private let menuRoles: Set<String> = ["AXPopUpButton", "AXMenuButton", "AXComboBox"]

/// A pop-up button, HTML select, combo box, list box or page-drawn dropdown, driven through accessibility.
///
/// Options are read from, in order: the control's own menu items (a pop-up button can list them while closed); the
/// control's own rows when it is a list; a list inside it or one it names as its own (aria-controls, aria-owns); a
/// menu that opened on the app during this call; and, in a page, a list that came up since the control was opened,
/// or where none did, what appeared since then that carries the wanted text.
final class AXOptionDriver<P: Platform>: OptionDriver {
  /// What the runner lends: its guards and its senders. Every sender checks the lease and the user's own input first.
  struct Hooks {
    /// Before anything leaves the helper: the lease still stands and the user is not using the window.
    var willSend: () throws -> Void
    var refuseDenied: (AXOutcome) throws -> Void
    /// Throws when keys sent now would not reach this window, or this call sends none.
    var keysReach: () throws -> Void
    var type: (String) throws -> Void
    /// One key by name: "escape", "down", "space".
    var key: (String) throws -> Void
    /// Selects all of the focused field's text through the app's own Edit menu. False when it has no such command.
    var selectAll: () -> Bool
    /// A left click at a global point, only when `element` is what is under it in this window. False when it is not.
    var click: (_ element: P.Element, _ at: CGPoint) throws -> Bool
  }
  private enum Source { case none, ownMenu, ownList, linked, openMenu, page }
  private enum Sent { case chosen, ignored, refused, uncertain }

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
  private var found: [(label: String, element: P.Element)] = []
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
  private(set) var heldBack: ScreenError?
  /// A menu this call opened was up: it held the whole desktop's keyboard until it closed.
  private(set) var sawMenu = false
  /// A key or pointer event was sent, not only accessibility calls.
  private(set) var sentEvents = false
  /// What a closed list showed before keys were typed into it as type-ahead, until an option is chosen: a refusal
  /// types it back. And when the keys went, since a list goes on matching what was typed for about a second.
  private var typedAheadFrom: String?
  private var typedAheadAt = Date.distantPast
  private var typedInto: (field: P.Element, old: String)?
  private var page: P.Element?
  private var baseline: Set<P.Element>?
  private var listsAtStart: Set<P.Element> = []
  /// The lists that came up in the page since this call opened the control.
  private var pageLists: [P.Element] = []
  private var wideLooks = 0
  /// This call typed into the control or sent it a key: either moves a list's highlight, and many lists mark the
  /// highlighted row as selected.
  private var stirred = false
  /// The option this call pressed while it did not read as selected.
  private var wasOff: P.Element?
  private var reopened = false

  init(platform: P, window: WindowInfo, element: P.Element, info: NodeInfo, want: String, foreground: Bool, hooks: Hooks) {
    self.platform = platform; w = window; self.element = element; role = info.role; self.want = want
    self.foreground = foreground; self.hooks = hooks
    labelAtStart = info.label
    let value = platform.value(element) ?? ""
    shownAtStart = !value.isEmpty ? value : (AXTree.textRoles.contains(info.role) || info.secure ? "" : info.label)
    // The platform's own check walks a few parents only; a control deep in a page is still in the page.
    var web = platform.isInsideWebArea(element)
    var cur = platform.parent(element)
    for _ in 0..<60 where !web {
      guard let c = cur else { break }
      if platform.glance(c)?.role == "AXWebArea" { web = true }
      cur = platform.parent(c)
    }
    inWeb = web
    menuAtStart = platform.openMenu(window: window)
    focusAtStart = platform.focusedElement(pid: window.pid)
  }

  func pause(_ ms: Int) { platform.pause(Double(ms) / 1000) }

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

  /// Whether the options were read from rows that have a selected state of their own. A menu item's is only the
  /// highlight under the pointer.
  private var rowsSelect: Bool { source == .ownList || source == .linked || source == .page }

  func current() -> String {
    // A list shows its choice as the rows that are selected.
    if listRoles.contains(role) {
      return listOptions(under: element).filter { platform.state($0.element)?.selected == true }.map(\.label).joined(separator: ", ")
    }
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

  /// The control's value, else its name where it is not a field: what it shows, whatever that means for its kind.
  private func shownNow() -> String {
    if let v = platform.value(element), !v.isEmpty { return v }
    guard !AXTree.textRoles.contains(role), let i = platform.info(element), !i.secure else { return "" }
    return i.label
  }

  /// A list that is the control shows its choice as its selected rows, and a row this call's press turned on is
  /// chosen. Otherwise, in a list that came up for this call, a selected row may be only the highlight: it does
  /// not count once this call has typed or sent a key, nor while the control shows another of its options.
  func isChosen(_ index: Int) -> Bool {
    guard rowsSelect, found.indices.contains(index) else { return false }
    let (label, option) = found[index]
    guard platform.state(option)?.selected == true else { return false }
    if source == .ownList || wasOff == option { return true }
    if stirred { return false }
    let shown = shownNow()
    if OptionMatch.isCurrent(shown, label) { return true }
    return !found.contains { OptionMatch.isCurrent(shown, $0.label) }
  }

  /// The menu items under an element: an open menu's choices, or the ones a pop-up button lists while closed.
  private func menuItems(under e: P.Element, depth: Int = 0) -> [(label: String, element: P.Element)] {
    var out: [(String, P.Element)] = []
    for k in platform.children(e).prefix(1000) {
      guard let i = platform.info(k) else { continue }
      if i.role == "AXMenu", depth < 2 { out += menuItems(under: k, depth: depth + 1) }
      else if i.role.hasPrefix("AXMenuItem"), !i.label.isEmpty { out.append((i.label, k)) }
    }
    return out
  }

  /// The option-like elements under a list. A row and the text inside it are one option: the outer one. A table's
  /// row has no name of its own and is what the selection is kept on: it is the option, named by its first text.
  private func listOptions(under list: P.Element) -> [(label: String, element: P.Element)] {
    var out: [(String, P.Element)] = []
    var queue = platform.children(list).map { ($0, 1) }
    var head = 0
    while head < queue.count, head < 800 {
      let (e, depth) = queue[head]; head += 1
      guard let i = platform.info(e) else { continue }
      var label = name(i)
      if label.isEmpty, i.role == "AXRow" { label = firstText(under: e) }
      if optionRoles.contains(i.role), !label.isEmpty { out.append((label, e)); continue }
      if depth < 4 { queue += platform.children(e).map { ($0, depth + 1) } }
    }
    return out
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
  /// aria-owns point at. Only rows that are showing count: a list kept in the page while closed lists nothing.
  private func ownLists() -> [(label: String, element: P.Element)] {
    var lists = platform.linkedElements(element).filter { listRoles.contains(platform.info($0)?.role ?? "") }
    var queue = platform.children(element).prefix(40).map { ($0, 1) }
    var head = 0
    while head < queue.count, head < 120 {
      let (e, depth) = queue[head]; head += 1
      guard let i = platform.info(e) else { continue }
      if listRoles.contains(i.role), i.role != "AXMenu" { if !lists.contains(e) { lists.append(e) }; continue }
      if depth < 3 { queue += platform.children(e).prefix(40).map { ($0, depth + 1) } }
    }
    return lists.flatMap { listOptions(under: $0) }.filter { width($0.element) > 1 }
  }

  /// One look over the whole page: the lists that are showing, and the elements whose name holds the wanted text.
  private struct PageLook {
    var lists: [P.Element] = []
    var hits: [(label: String, element: P.Element, role: String)] = []
  }

  /// nil when the look could not reach the end, so that "new" cannot be told from "was there".
  private func lookOverPage() -> PageLook? {
    guard let page else { return nil }
    let q = OptionMatch.norm(want)
    var seen = PageLook()
    var queue = [page], head = 0
    let deadline = Date().addingTimeInterval(1.2)
    while head < queue.count {
      if head >= 5000 || (head % 64 == 0 && Date() > deadline) { return nil }
      let e = queue[head]; head += 1
      guard let g = platform.glance(e) else { continue }
      if listRoles.contains(g.role), width(e) > 1 { seen.lists.append(e) }
      if !g.name.isEmpty, OptionMatch.norm(g.name).contains(q) { seen.hits.append((label: g.name, element: e, role: g.role)) }
      queue += g.children
    }
    return seen
  }

  /// Before a control in a page is opened: the lists that are showing and what already carries the wanted text, so
  /// a list the page draws somewhere else can be told from what was there. A select's own menu is not in the page,
  /// so it needs none.
  private func takeBaseline() {
    guard inWeb, baseline == nil, page == nil, !opensNativeMenu() else { return }
    var cur: P.Element? = element
    for _ in 0..<60 {
      guard let c = cur else { break }
      if platform.glance(c)?.role == "AXWebArea" { page = c }   // the outermost one: a frame's list may be drawn in its parent
      cur = platform.parent(c)
    }
    guard let seen = lookOverPage() else { return }
    baseline = Set(seen.hits.map(\.element))
    listsAtStart = Set(seen.lists)
  }

  func options() -> [String] {
    var list = menuItems(under: element)
    var from = Source.ownMenu
    var up = false
    if !list.isEmpty { up = platform.state(element)?.expanded == true || ownMenu() != nil }
    if list.isEmpty, listRoles.contains(role) { list = listOptions(under: element); from = .ownList }
    if list.isEmpty { list = ownLists(); from = .linked; up = true }
    // A menu open on the app (an HTML select's, a combo box's): only one that opened during this call.
    if list.isEmpty, let menu = ownMenu() {
      list = menuItems(under: menu)
      if list.isEmpty { list = listOptions(under: menu) }
      from = .openMenu; up = true
    }
    // A dropdown drawn elsewhere in the page, which the control does not name. Only when the look before opening
    // saw the whole page.
    if list.isEmpty, tried, let baseline {
      list = pageOptions(baseline)
      from = .page; up = true
    }
    found = list
    source = list.isEmpty ? .none : from
    listUp = up && !list.isEmpty
    // A list that came up later than its way of opening was watched for still came up by it.
    if listUp, tried, opened.isEmpty, !typedFilter { opened = lastWay }
    return list.map(\.label)
  }

  /// A list that was not showing before the control was opened is the control's: every option in it, so a miss can
  /// say what is offered and a text that fits two options is seen to. Such a list is read again while it shows;
  /// the page is looked over again only while none has come up, and a few times at most: a long page takes a
  /// while each time. After that the last answer stands for as long as it is showing.
  private func pageOptions(_ baseline: Set<P.Element>) -> [(label: String, element: P.Element)] {
    pageLists.removeAll { width($0) <= 1 }
    var seen: PageLook?
    if pageLists.isEmpty {
      guard wideLooks < 6, let now = lookOverPage() else {
        return source == .page ? found.filter { width($0.element) > 1 } : []
      }
      wideLooks += 1
      seen = now
      pageLists = now.lists.filter { !listsAtStart.contains($0) && !isSameOrInside($0, element) }
    }
    var list: [(label: String, element: P.Element)] = []
    for fresh in pageLists {
      for option in listOptions(under: fresh) where width(option.element) > 1 {
        let twice = list.contains { $0.element == option.element }   // a list inside a list that is new too
        if !twice { list.append(option) }
      }
    }
    if list.isEmpty, let seen { list = freshHits(seen, baseline) }
    return list
  }

  /// Where no list came up: what appeared in the page since the control was opened and carries the wanted text,
  /// in something list-like when anything of it is.
  private func freshHits(_ now: PageLook, _ baseline: Set<P.Element>) -> [(label: String, element: P.Element)] {
    var fresh = now.hits.filter { hit in
      guard optionRoles.contains(hit.role), !baseline.contains(hit.element) else { return false }
      return !isSameOrInside(hit.element, element) && width(hit.element) > 1
    }
    let inList = fresh.filter { hit in
      var cur = platform.parent(hit.element)
      for _ in 0..<5 {
        guard let c = cur else { return false }
        if listRoles.contains(platform.info(c)?.role ?? "") { return true }
        cur = platform.parent(c)
      }
      return false
    }
    if !inList.isEmpty { fresh = inList }
    var list: [(label: String, element: P.Element)] = []
    // A row and the text inside it both carry the words: the outer one is the option.
    for hit in fresh {
      let inner = list.contains { $0.element != hit.element && isSameOrInside(hit.element, $0.element, limit: 3) }
      if !inner { list.append((label: hit.label, element: hit.element)) }
    }
    return list
  }

  private func isOpen() -> Bool {
    if platform.state(element)?.expanded == true { return true }
    if ownMenu() != nil { return true }
    // Focus went somewhere new outside the control: a search field took it when the list opened.
    if let f = platform.focusedElement(pid: w.pid), f != focusAtStart, !isSameOrInside(f, element) { return true }
    return false
  }

  /// Whether the list the options were read from is still up.
  private func listStillUp(_ option: P.Element) -> Bool {
    switch source {
    case .ownMenu, .openMenu: return platform.state(element)?.expanded == true || ownMenu() != nil
    case .linked, .page: return width(option) > 1
    case .ownList, .none: return false
    }
  }

  func open() throws -> Bool {
    if tried { return true }
    if isOpen() { return sawMenu }
    guard let info = platform.info(element) else { return false }
    if !foreground, opensNativeMenu() {
      heldBack = needsFront("the options of this \(AXTree.shortRole(role)) cannot be read while it is closed")
      return false
    }
    takeBaseline()
    /// Whether the control shows as open after `how`: it says so, or options appeared.
    func cameOpen(_ how: String) -> Bool {
      tried = true; lastWay = how
      guard settle(300, isOpen) || !options().isEmpty else { return false }
      opened = how
      return true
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
      case .ok: return cameOpen(how) || mute()
      case .failed, .stillRunning: _ = cameOpen(how); return true
      }
    }
    // Its own AXShowMenu first, outside web content only: in a page that opens the browser's context menu.
    if !inWeb, menuRoles.contains(role), info.actions.contains("AXShowMenu"), try act("AXShowMenu", "ax_show_menu") { return true }
    if info.actions.contains("AXPress"), try act("AXPress", "ax_press") { return true }
    // Keyboard focus and the key that opens a control of its kind, where keys reach this window.
    if (try? hooks.keysReach()) != nil, !info.secure {
      try hooks.willSend()
      if platform.setFocused(element), settle(200, { self.focusIsOn(self.element) }), !platform.isFocusedSecure(pid: w.pid) {
        if let key = Self.openingKey(role: role) {
          sentEvents = true; stirred = true
          try hooks.key(key)
          if cameOpen("focus_key") || mute() { return true }
        } else if cameOpen("focus") { return true }
      }
    }
    // Last, a pointer click on it: it still reads closed, so this cannot close it again.
    if let f = info.frame, f.width > 1, try hooks.click(element, WindowSpace.center(f)) {
      sentEvents = true
      _ = cameOpen("click")
    }
    return tried
  }

  /// The key that opens a focused control, by role. Never Return: inside a form it could submit the form. A text
  /// field has none: focus is all it takes.
  static func openingKey(role: String) -> String? {
    switch role {
    case "AXComboBox": return "down"
    case "AXTextField", "AXTextArea", "AXSearchField": return nil
    default: return "space"
    }
  }

  func filter(_ text: String) throws -> String? {
    // Where the typing goes: the search field that took the focus when the list opened, or the control itself when
    // it takes text. Never a password field, and never a field outside the control that had the focus before. A
    // closed HTML select whose options could not be read takes the text as type-ahead.
    var target: P.Element?
    var how = "typed"
    if tried, let f = platform.focusedElement(pid: w.pid), f != element, f != focusAtStart,
       let fi = platform.info(f), AXTree.textRoles.contains(fi.role), !fi.secure, platform.elementWindowIDs(f).contains(w.id) || isSameOrInside(f, element) {
      target = f
    } else if AXTree.textRoles.contains(role) {
      target = element
    } else if inWeb, role == "AXPopUpButton", found.isEmpty, ownMenu() == nil, !(platform.value(element) ?? "").isEmpty {
      target = element; how = "type_ahead"
    }
    guard let field = target, let fi = platform.info(field), !fi.secure, fi.enabled else { return nil }
    let before = platform.value(field) ?? ""
    stirred = true
    if how == "typed" { typedFilter = true }
    // A text field's whole text is replaced through its selection where the field allows it: no key window is needed.
    if how == "typed" {
      try hooks.willSend()
      if platform.replaceTextViaSelection(field, text) == .ok, settle(300, { Runner<P>.sameText(self.platform.value(field) ?? "", text) }) {
        typedInto = (field, before)
        return how
      }
    }
    try hooks.keysReach()
    try hooks.willSend()
    guard platform.setFocused(field), settle(250, { self.focusIsOn(field) }), !platform.isFocusedSecure(pid: w.pid) else { return nil }
    // What is in the field is replaced, not added to.
    if how == "typed", !(platform.value(field) ?? "").isEmpty, !hooks.selectAll() {
      throw ScreenError(.failed, "the field holds text that could not be replaced; nothing was typed", retryable: false, extra: ["reason": "unsupported_action"])
    }
    sentEvents = true
    if how == "type_ahead" { typedAheadFrom = before; typedAheadAt = Date() } else { typedInto = (field, before) }
    try hooks.type(how == "type_ahead" ? text.trimmingCharacters(in: .whitespaces) : text)
    return how
  }

  /// The nearest element above an option that offers a press and still covers it: the row around its text. Never
  /// the list itself, the page or the window.
  private func pressableAncestor(_ e: P.Element) -> P.Element? {
    guard let center = platform.info(e)?.frame.map(WindowSpace.center) else { return nil }
    var cur = e
    for _ in 0..<2 {
      guard let p = platform.parent(cur), let i = platform.info(p) else { return nil }
      if listRoles.contains(i.role) || ["AXWebArea", "AXWindow", "AXScrollArea"].contains(i.role) { return nil }
      if i.enabled, i.actions.contains("AXPress"), i.frame?.insetBy(dx: -1, dy: -1).contains(center) == true { return p }
      cur = p
    }
    return nil
  }

  func choose(_ index: Int) throws -> String {
    guard found.indices.contains(index) else { throw ScreenError(.failed, "the list of options changed while choosing; read the window again") }
    let (label, option) = found[index]
    guard let info = platform.info(option) else { throw ScreenError(.failed, "the option went away before it was pressed; read the window again") }
    guard info.enabled else {
      throw ScreenError(.failed, "option \"\(AXTree.clean(label, 60))\" is disabled; nothing was chosen", retryable: false, extra: ["reason": "disabled"])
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
      return wasUp && !listStillUp(option)   // the list closed on the press
    }
    /// Whether a way that changed nothing can be told from one that worked. Only then is another way tried: a
    /// second press on a row that toggles would undo the first.
    let watchable = !before.isEmpty || selectedBefore != nil || wasUp
    func goOn(_ s: Sent) -> Bool { s == .refused || (s == .ignored && watchable) }
    var last = Sent.refused
    var how: String?
    /// A press was taken. An option may be a command (a menu button's are), so past this point nothing is sent that
    /// could run it again: no press on its row, no click, and no press in the open list of an app's pop-up. What
    /// may still follow is a selection written to a row, and the same option in the open list of a page's select:
    /// its options are values, so choosing one twice is choosing it once.
    var accepted = false
    func press(_ target: P.Element) throws {
      try hooks.willSend()
      let r = platform.perform(target, action: "AXPress", timeout: 2)
      try hooks.refuseDenied(r)
      switch r {
      case .unsupported: return
      case .ok: accepted = true; how = "ax_press"; last = settle(500, chosen) ? .chosen : .ignored
      // It may have happened: nothing more is sent, and the read back decides.
      case .failed, .stillRunning: accepted = true; how = "ax_press"; last = settle(500, chosen) ? .chosen : .uncertain
      }
    }

    // A closed HTML select takes the first letters of an option as type-ahead: nothing opens and nothing takes the
    // keyboard. Only where keys reach this window and no other option starts the same way.
    if !wasUp, from == .ownMenu, inWeb, role == "AXPopUpButton",
       let keys = OptionMatch.typeAhead(label, among: found.map(\.label)), (try? hooks.keysReach()) != nil {
      try hooks.willSend()
      if platform.setFocused(element), settle(250, { self.focusIsOn(self.element) }), !platform.isFocusedSecure(pid: w.pid) {
        sentEvents = true; how = "type_ahead"
        typedAheadFrom = before; typedAheadAt = Date()
        try hooks.type(keys)
        last = settle(800, chosen) ? .chosen : .ignored
      }
    }
    if goOn(last), info.actions.contains("AXPress") { try press(option) }
    if goOn(last), !accepted, let row = pressableAncestor(option) { try press(row) }
    // A row of a list takes a selection where it takes no press. Never a menu item: its selection is the highlight.
    if goOn(last), from == .ownList || from == .linked {
      try hooks.willSend()
      let r = platform.setAttribute(option, "AXSelected", .bool(true))
      try hooks.refuseDenied(r)
      switch r {
      case .unsupported: break
      case .ok, .stillRunning: how = "ax_select"; last = settle(500, chosen) ? .chosen : .ignored
      case .failed: how = "ax_select"; last = settle(500, chosen) ? .chosen : .uncertain
      }
    }
    // The items a pop-up listed while closed took no press, or a page's select took one and still shows its old
    // choice: open it and press the one in the open list. Its menu takes the keyboard, so only in the foreground.
    if goOn(last), !wasUp, from == .ownMenu, !reopened, !accepted || inWeb {
      guard foreground || !opensNativeMenu() else {
        throw needsFront("option \"\(AXTree.clean(label, 60))\" could not be chosen while the \(AXTree.shortRole(role)) is closed")
      }
      reopened = true
      if try open(), settle(600, { !self.options().isEmpty && self.listUp }), let j = found.firstIndex(where: { $0.label == label }) {
        return try choose(j)
      }
    }
    // A pointer click on the option, last: only where the option is what is under that point in this window.
    if goOn(last), !accepted, wasUp || from == .ownList, from == .linked || from == .page || from == .ownList,
       let f = info.frame, f.width > 1, try hooks.click(option, WindowSpace.center(f)) {
      sentEvents = true; how = "click"
      _ = settle(500, chosen)
    }
    guard let how else {
      throw ScreenError(.failed, "option \"\(AXTree.clean(label, 60))\" takes no press here; nothing was chosen", retryable: false, extra: ["reason": "unsupported_action"])
    }
    // Something was sent for this option: what the control shows now is the answer, and nothing is typed back.
    typedAheadFrom = nil
    return how
  }

  /// Whether a list that came up in the page for this call, by a way of opening or by the text typed, is still up.
  private func pageListUp() -> Bool {
    guard tried || typedFilter else { return false }
    if platform.state(element)?.expanded == true { return true }
    return (source == .linked || source == .page) && found.contains { width($0.element) > 1 }
  }

  func dismiss(afterChoice: Bool) -> Bool {
    // A menu this call opened holds the keyboard until it closes: cancelled through accessibility, in the background.
    for _ in 0..<2 {
      guard let menu = ownMenu() else { break }
      _ = platform.perform(menu, action: "AXCancel", timeout: 2)
      if settle(200, { self.ownMenu() == nil }) { break }
      // AppKit context menus answer the menu's cancel without closing; cancelling an item closes them.
      if let item = platform.children(menu).first(where: { self.platform.info($0)?.actions.contains("AXCancel") == true }) {
        _ = platform.perform(item, action: "AXCancel", timeout: 2)
        _ = settle(200, { self.ownMenu() == nil })
      }
    }
    if !afterChoice {
      // Type-ahead that chose nothing may have moved the list to another option: the old one is typed back, as a
      // new start once the list has stopped adding to the keys it was sent.
      if let old = typedAheadFrom, !old.isEmpty, !OptionMatch.isCurrent(current(), old),
         (try? hooks.keysReach()) != nil, focusIsOn(element), !platform.isFocusedSecure(pid: w.pid), (try? hooks.willSend()) != nil {
        let since = Date().timeIntervalSince(typedAheadAt)
        if since < 1.2 { platform.pause(1.2 - since) }
        let keys = OptionMatch.typeAhead(old, among: found.map(\.label)) ?? old.trimmingCharacters(in: .whitespaces)
        try? hooks.type(keys)
        _ = settle(600, { OptionMatch.isCurrent(self.current(), old) })
      }
      typedAheadFrom = nil
      // A filter typed into a field is taken out again where that needs no key.
      if let typed = typedInto, platform.value(typed.field) != typed.old, (try? hooks.willSend()) != nil {
        _ = platform.replaceTextViaSelection(typed.field, typed.old)
      }
      typedInto = nil
      if pageListUp() {
        if case .ok = platform.setAttribute(element, "AXExpanded", .bool(false)), settle(300, { !self.pageListUp() }) {}
        else if (try? hooks.keysReach()) != nil, !platform.isFocusedSecure(pid: w.pid), (try? hooks.willSend()) != nil {
          sentEvents = true
          try? hooks.key("escape")
          _ = settle(300, { !self.pageListUp() })
        }
      }
    }
    return ownMenu() == nil && !pageListUp()
  }
}
