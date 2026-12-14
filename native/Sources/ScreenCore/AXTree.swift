// Accessibility tree text: pruned to visible, actionable or labelled elements, content before sidebars and toolbars,
// capped in bytes. The walk is generic over an element source so it is tested without a live app.
import Foundation

public struct NodeInfo {
  public var role: String
  public var subrole: String = ""
  public var label: String = ""
  public var value: String?
  public var actions: [String] = []
  public var frame: CGRect?
  public var enabled = true
  public var focused = false
  /// A menu item's key equivalent.
  public var shortcut: MenuShortcut?
  public init(role: String, subrole: String = "", label: String = "", value: String? = nil, actions: [String] = [],
              frame: CGRect? = nil, enabled: Bool = true, focused: Bool = false, shortcut: MenuShortcut? = nil) {
    self.role = role; self.subrole = subrole; self.label = label; self.value = value; self.actions = actions
    self.frame = frame; self.enabled = enabled; self.focused = focused; self.shortcut = shortcut
    if secure { self.value = nil }
  }
  /// A password field, by role or subrole. Its value and selected text are never read or shown, and nothing inside it
  /// labels it. Follows vercel-labs/agent-desktop (Apache-2.0).
  public var secure: Bool { NodeInfo.isSecure(role: role, subrole: subrole) }
  public static func isSecure(role: String, subrole: String) -> Bool {
    role == "AXSecureTextField" || subrole == "AXSecureTextField"
  }
}

/// A contiguous slice of AXRows. The optional header is outside the row index space.
public struct AXRowPage<Element: Hashable> {
  public let elements: [Element]
  let total: Int
  let incomplete: Bool

  public init(rows: [Element], header: Element?, firstIndex: Int, total: Int?, headerKnown: Bool = true) {
    elements = (header.map { [$0] } ?? []) + rows
    // AX indices and counts come from another process. Reject impossible values before arithmetic.
    let start = (0...Int(Int32.max)).contains(firstIndex) ? firstIndex : 0
    let end = start + rows.count
    let known = total.flatMap { (0...Int(Int32.max)).contains($0) ? $0 : nil } ?? 0
    incomplete = !headerKnown || start != firstIndex || known != total || known < end || Set(elements).count != elements.count
    self.total = max(known, end) + (header == nil ? 0 : 1)
  }
}

public protocol AXSource {
  associatedtype Element: Hashable
  func info(_ e: Element) -> NodeInfo
  func children(_ e: Element) -> [Element]
  /// How many children `e` has, without reading them; nil when the source cannot count them.
  func childCount(_ e: Element) -> Int?
  /// Up to `maxCount` children of `e` starting at `index`; nil when the source cannot read a range.
  func children(_ e: Element, from index: Int, maxCount: Int) -> [Element]?
  /// A table's or outline's rows on screen, in order, when they are a contiguous run; nil otherwise.
  func visibleRows(_ e: Element) -> [Element]?
  func visibleRowPage(_ e: Element) -> AXRowPage<Element>?
}

/// Sources that read every child at once (test fakes, menus) leave these out; collections are then read whole.
public extension AXSource {
  func childCount(_ e: Element) -> Int? { nil }
  func children(_ e: Element, from index: Int, maxCount: Int) -> [Element]? { nil }
  func visibleRows(_ e: Element) -> [Element]? { nil }
  func visibleRowPage(_ e: Element) -> AXRowPage<Element>? {
    return visibleRows(e).map { AXRowPage(rows: $0, header: nil, firstIndex: 0, total: nil) }
  }
}

/// Why a skeleton walk stopped, set inside its recursive walk.
final class SkeletonFlags { var stopped = false; var timedOut = false; var incompleteRows = false }

struct SkeletonEntry<E> {
  var element: E; var info: NodeInfo; var level: Int; var total = 0; var actionable = 0
}

public enum AXTree {
  public static let defaultMaxBytes = 8192
  public static let maxNodes = 6000

  /// A full outline needs space for its navigation hints. A ref may have a smaller explicit limit.
  public static func byteBudget(_ requested: Int?, scoped: Bool = false) -> Int {
    min(64 * 1024, max(scoped ? 0 : 512, requested ?? defaultMaxBytes))
  }

  static let ignoredActions: Set<String> = ["AXScrollToVisible", "AXShowDefaultUI", "AXShowAlternateUI"]
  static let windowButtons: Set<String> = ["AXCloseButton", "AXMinimizeButton", "AXZoomButton", "AXFullScreenButton"]
  static let chromeRoles: Set<String> = ["AXToolbar", "AXMenuBar", "AXSplitter", "AXGrowArea"]
  public static let textRoles: Set<String> = ["AXTextField", "AXTextArea", "AXComboBox", "AXSearchField", "AXSecureTextField"]
  /// What `confirm` can submit: a text field, a combo box, or a stepper (AXIncrementor), which commits its value on
  /// AXConfirm or Return like the field it sits beside.
  public static let confirmRoles: Set<String> = textRoles.union(["AXIncrementor"])

  /// Short action names: AXPress becomes press; an app's own named actions keep their name.
  public static func shortAction(_ a: String) -> String {
    if a.hasPrefix("Name:") { return String(a.dropFirst(5).prefix { $0 != "\n" }) }
    switch a {
    case "AXPress": return "press"
    case "AXShowMenu": return "menu"
    case "AXConfirm": return "confirm"
    case "AXIncrement": return "increment"
    case "AXDecrement": return "decrement"
    case "AXCancel": return "cancel"
    case "AXRaise": return "raise"
    case "AXPick": return "pick"
    default: return a.hasPrefix("AX") ? String(a.dropFirst(2)).lowercased() : a
    }
  }
  /// The raw action for a short name, an AX name, or a named action's display name.
  public static func resolveAction(_ name: String, in actions: [String]) -> String? {
    actions.first { $0 == name || shortAction($0) == name || shortAction($0).lowercased() == name.lowercased() }
  }

  public static func shortRole(_ r: String) -> String {
    let s = r.hasPrefix("AX") ? String(r.dropFirst(2)) : r
    return s.prefix(1).lowercased() + s.dropFirst()
  }

  /// Content first: in a split group the biggest pane leads (Finder's file list before its sidebar);
  /// toolbars, menu bars, splitters and window buttons go last. Stable otherwise.
  public static func order<S: AXSource>(_ kids: [S.Element], parent: NodeInfo, source: S) -> [S.Element] {
    orderWithInfo(kids, parent: parent, source: source).map(\.0)
  }

  static func orderWithInfo<S: AXSource>(_ kids: [S.Element], parent: NodeInfo, source: S) -> [(S.Element, NodeInfo)] {
    let infos = kids.map { source.info($0) }
    func rank(_ i: NodeInfo) -> Int {
      if windowButtons.contains(i.subrole) { return 3 }
      if chromeRoles.contains(i.role) { return 2 }
      return 0
    }
    func area(_ i: NodeInfo) -> CGFloat { (i.frame?.width ?? 0) * (i.frame?.height ?? 0) }
    let split = parent.role == "AXSplitGroup"
    return kids.indices.sorted { a, b in
      let ra = rank(infos[a]), rb = rank(infos[b])
      if ra != rb { return ra < rb }
      if split { let aa = area(infos[a]), ab = area(infos[b]); if aa != ab { return aa > ab } }
      return a < b
    }.map { (kids[$0], infos[$0]) }
  }

  public struct Result {
    public var text: String
    public var refs: Int
    public var truncated: Bool
    public var visited: Int
    /// Set only for a complete exact-name search with one matching role and label.
    public var uniqueRef: String?
    /// Every listed element's ref and frame (global points), for Set-of-Marks badges.
    public var marks: [(ref: String, frame: CGRect)] = []
    /// Showable elements left out after the byte limit, counted within the node limit and the deadline.
    public var omitted: Int = 0
    /// Whether `omitted` is only a lower bound because the count itself hit the node limit or the deadline.
    public var omittedAtLeast = false
    /// The walk stopped because its deadline passed.
    public var timedOut = false
    /// The open surfaces passed in, with the refs they were given, in the order listed.
    public var surfaces: [(ref: String, info: NodeInfo)] = []
    /// Labels and values the text shows only in part, each ending in an ellipsis: cut at the listing width, or where
    /// the byte limit fell. Apart from `truncated`, which is about elements left out.
    public var clipped: Int = 0
    /// The one match of a query, role or exact-name read, when its line shows its text only in part: its text is
    /// then read whole beside the line (`elementText`), so the line gets no note about the cut.
    public var soleRef: String?
    /// A window that is still loading can have a root but no children. Never keep that miss for the cache TTL.
    public var cacheable: Bool { refs > 0 && surfaces.isEmpty && !timedOut }
  }

  /// How a walk lists elements. Without `query` or `role` it lists the pruned tree, indented; with either it lists every
  /// matching element in the walked tree, flat, so a big table cannot starve out the matches.
  public struct Options {
    /// Menu bars: closed menus and freshly launched background apps report 0×0 frames, which are listed anyway.
    public var allowZeroFrame = false
    /// Case-insensitive substring of an element's label, value, role, subrole or actions.
    public var query: String?
    /// A role with or without its AX prefix ("button", "AXButton"); a subrole matches too.
    public var role: String?
    /// An element's whole label (punctuation folded), in any role unless `role` is set too.
    public var exactName: String?
    /// List the root itself (a ref-scoped read).
    public var includeRoot = false
    /// Cap one table, outline or list at `collectionShare` of the bytes so toolbars and tabs after it still appear.
    public var capCollections = true
    public var collectionShare = 0.7
    /// Inline snapshots keep Safari's tab strip as one labelled ref; an explicit AX read lists its tabs.
    public var inline: Bool
    /// The window's frame in global points. With it, actionable elements and containers end their line with their
    /// window-local bounds, `@x,y w×h`.
    public var windowFrame: CGRect?
    /// List only the major containers, each with how many elements and actionable elements lie under it. A compact
    /// panel with no containers (at most `compactSkeleton` elements) is listed as an ordinary read instead.
    public var skeleton = false
    /// Flat query and role results end with their nearest labelled container, `in Toolbar` or `in Dialog "Save"`.
    public var breadcrumbs = false
    /// A menu-bar read lists the Apple menu as one line without its items (Recent Items alone filled almost half of
    /// an 8 KB read), so the bytes go to the app's own menus. A query or role search, or a read of its ref, still
    /// reaches inside.
    public var collapseAppleMenu = false
    /// Every label and value whole instead of cut at `labelWidth` and `valueWidth` characters. The byte limit still
    /// bounds the read: a text is cut only where that limit falls.
    public var full = false
    /// On a `query` read, follow a label or value the line cut with the part of it around the match, when the match
    /// lies past the cut: `value="Line 1 of the log…" match="…see the deck notes for berth…"`. For a caller that
    /// reads the lines itself. Never for one that takes a name from them: without it each text is listed from its
    /// start, as the released helper lists it, so a document that mentions a name deep inside is not taken for it.
    public var excerpt = false
    /// The walk stops when `now()` reaches this, with what it read so far.
    public var deadline: Date?
    public var now: () -> Date = Date.init
    public init(allowZeroFrame: Bool = false, query: String? = nil, role: String? = nil, exactName: String? = nil, includeRoot: Bool = false,
                capCollections: Bool = true, inline: Bool = false, windowFrame: CGRect? = nil, skeleton: Bool = false,
                breadcrumbs: Bool = false, collapseAppleMenu: Bool = false, full: Bool = false, excerpt: Bool = false,
                deadline: Date? = nil, now: @escaping () -> Date = Date.init) {
      self.allowZeroFrame = allowZeroFrame; self.query = query; self.role = role; self.includeRoot = includeRoot
      self.exactName = exactName
      self.capCollections = capCollections
      self.inline = inline
      self.windowFrame = windowFrame; self.skeleton = skeleton; self.breadcrumbs = breadcrumbs
      self.collapseAppleMenu = collapseAppleMenu
      self.full = full; self.excerpt = excerpt
      self.deadline = deadline; self.now = now
    }
    var filtering: Bool { exactName != nil || !(query ?? "").isEmpty || !(role ?? "").isEmpty }
    /// Breadcrumbs go on query and role results; an exact-name lookup answers with one ref.
    var showsContext: Bool { breadcrumbs && exactName == nil && filtering }
    func expired() -> Bool { deadline.map { now() >= $0 } ?? false }
    func matches(_ info: NodeInfo) -> Bool {
      if let exactName {
        // The name must be the element's whole label; a role, when given, narrows it, and without one any role matches.
        guard !exactName.isEmpty else { return false }
        if let role, !role.isEmpty, AXTree.normalRole(info.role) != AXTree.normalRole(role) { return false }
        let label = AXTree.displayLabel(info)
        return label == exactName || AXTree.foldPunctuation(label) == AXTree.foldPunctuation(exactName)
      }
      return AXTree.matches(info, query: query, role: role)
    }
  }

  static let collectionRoles: Set<String> = ["AXTable", "AXOutline", "AXList"]
  /// Collections whose children are read in pages, or as their visible rows, instead of all at once.
  /// Follows vercel-labs/agent-desktop (Apache-2.0), tree/query/child_read.rs and visible_rows.rs.
  public static let pagedRoles: Set<String> = ["AXTable", "AXOutline", "AXList", "AXBrowser", "AXGrid"]
  /// The most children one paged read asks for.
  public static let pageSize = 128
  /// Window buttons have no title; their subrole names them so traffic lights are told apart.
  static let subroleLabels: [String: String] = [
    "AXCloseButton": "close", "AXMinimizeButton": "minimize", "AXZoomButton": "zoom", "AXFullScreenButton": "full screen",
  ]
  /// Roles whose AXValue is shown beside their label: text, sliders, and controls whose value is their state.
  public static let valueRoles: Set<String> = textRoles.union([
    "AXSlider", "AXStaticText", "AXCheckBox", "AXRadioButton", "AXPopUpButton", "AXMenuButton", "AXProgressIndicator",
    "AXIncrementor", "AXDisclosureTriangle", "AXTabGroup", "AXValueIndicator", "AXLevelIndicator",
  ])

  /// Whether an element's own value can name it: static text and other roles whose value is content, never a
  /// control whose value is its state (a checkbox's "1", a pop-up's selected item) or a text field's contents.
  public static func valueNames(_ role: String) -> Bool { role == "AXStaticText" || !valueRoles.contains(role) }

  /// The label and value an element shows. `labels` are its title, description, placeholder and help in that order;
  /// `titleElement` reads its title element's value only when needed. The name is the first of: title, title
  /// element, description, the value of a role whose value is content (a static text's string), placeholder. Help
  /// never names an element. The value is kept for value roles when it says something new. A secure field's value is
  /// never passed here; `secure` drops one anyway, so it can never become a label.
  /// Follows vercel-labs/agent-desktop (Apache-2.0), core/tree/accname.rs, with the description ahead of a static
  /// value so Calculator's display keeps its "Edit field" name and shows its number as the value.
  ///
  /// A radio button is named by its own description ahead of its title element: SwiftUI gives every option of a
  /// picker the group's caption as AXTitleUIElement (System Settings' "Click in the scroll bar to") and puts the
  /// option's own name ("Jump to the next page") in AXDescription, so the title element would name them all alike.
  /// A control still unnamed is named by the static text inside it (`childText`, read only then). Help still
  /// names nothing: it describes what a control does, and an agent matching on it would press the wrong one.
  public static func labelAndValue(role: String, subrole: String = "", labels: [String?], value: String?,
                                   childText: () -> String? = { nil }, titleElement: () -> String?) -> (label: String, value: String?) {
    let value = NodeInfo.isSecure(role: role, subrole: subrole) ? nil : value
    func at(_ i: Int) -> String? { i < labels.count ? labels[i].flatMap { $0.isEmpty ? nil : $0 } : nil }
    var label = at(0) ?? ""
    if label.isEmpty, role == "AXRadioButton", let d = at(1) { label = d }
    if label.isEmpty, let t = titleElement(), !t.isEmpty { label = t }
    if label.isEmpty, let d = at(1) { label = d }
    if label.isEmpty, valueNames(role), let v = value, !v.isEmpty { label = v }
    if label.isEmpty, let p = at(2) { label = p }
    if label.isEmpty, childNamedRoles.contains(role), let c = childText(), !c.isEmpty { label = c }
    guard valueRoles.contains(role), let v = value else { return (label, nil) }
    if textRoles.contains(role) { return (label, v) }
    return (label, v.isEmpty || v == label ? nil : v)
  }

  /// Controls a static text inside them can name, when nothing of their own does.
  public static let childNamedRoles: Set<String> = ["AXRadioButton", "AXCheckBox", "AXButton", "AXMenuButton", "AXPopUpButton", "AXDisclosureTriangle"]

  /// Text as typed on a keyboard, for comparing a query with what an app shows: curly quotes straight, the
  /// non-breaking and typographic hyphens a plain "-", no-break and thin spaces a plain space. System Settings
  /// writes "the spot that’s clicked" and the menu bar "Wi‑Fi" with U+2011, which no one types. Case is kept: an
  /// exact name is still exact.
  public static func foldPunctuation(_ s: String) -> String {
    var out = String.UnicodeScalarView()
    for u in s.unicodeScalars {
      switch u.value {
      case 0x2018, 0x2019, 0x201B, 0x2032: out.append("'")
      case 0x201C, 0x201D, 0x201F, 0x2033: out.append("\"")
      case 0x2010, 0x2011, 0x2012, 0x2013, 0x2212: out.append("-")
      case 0x00A0, 0x2007, 0x2009, 0x202F: out.append(" ")
      case 0x200E, 0x200F: continue
      default: out.append(u)
      }
    }
    return String(out)
  }

  /// `foldPunctuation`, lowercased: how a query is compared.
  public static func fold(_ s: String) -> String { foldPunctuation(s).lowercased() }

  /// The name shown for an element: its label, or for an untitled window button what it does.
  public static func displayLabel(_ i: NodeInfo) -> String {
    i.label.isEmpty ? (subroleLabels[i.subrole] ?? "") : i.label
  }

  /// The system's Apple menu in an app's menu bar.
  public static func isAppleMenu(_ i: NodeInfo) -> Bool { i.role == "AXMenuBarItem" && i.label == "Apple" }

  /// A menu separator: an untitled, disabled menu item.
  static func isSeparator(_ i: NodeInfo) -> Bool { i.role == "AXMenuItem" && displayLabel(i).isEmpty && !i.enabled }

  static func normalRole(_ r: String) -> String {
    let l = r.lowercased()
    return l.hasPrefix("ax") ? String(l.dropFirst(2)) : l
  }

  /// Whether an element matches a query and role filter (either may be nil).
  public static func matches(_ i: NodeInfo, query: String?, role: String?) -> Bool {
    if let role, !role.isEmpty {
      let want = normalRole(role)
      guard normalRole(i.role) == want || (!i.subrole.isEmpty && normalRole(i.subrole) == want) else { return false }
    }
    if let q = query.map(fold), !q.isEmpty {
      let acts = i.actions.filter { !ignoredActions.contains($0) }.map { shortAction($0) }
      let fields = [displayLabel(i), i.value ?? "", i.role, i.subrole, i.shortcut?.display ?? ""] + acts
      guard fields.contains(where: { fold($0).contains(q) }) else { return false }
    }
    return true
  }

  /// The most characters of a label and of a value on a listing line. A longer one ends in an ellipsis and is counted
  /// in `Result.clipped`; a ref read of the element, or `Options.full`, shows it whole.
  public static let labelWidth = 80
  public static let valueWidth = 60
  /// The most characters of a cut text an excerpt shows around a match (`Options.excerpt`).
  public static let matchWidth = 48

  /// How a line shows its element's label and value.
  struct LineText {
    /// The most characters of the label and of the value. Nil shows it whole, still on one line.
    var label: Int? = AXTree.labelWidth
    var value: Int? = AXTree.valueWidth
    /// The bytes the line may take. A whole text that does not fit is cut there.
    var room = Int.max
    /// The element a ref read asked for: its value is shown even when it repeats the label.
    var requested = false
    /// The query of a read that asked for excerpts, folded and on one line. A text cut at its width is then followed
    /// by the part around the match, when that lies past the cut.
    var query: String?
  }

  /// One element's line: `e42 AXButton "Open" value="…" [cmd+o] press,menu disabled focused`. `short` and `over` count
  /// the texts it shows only in part: cut at the listing width, and cut where the line's room ran out.
  static func line(_ r: String, _ info: NodeInfo, indent: Int, window: CGRect? = nil, counts: (total: Int, actionable: Int)? = nil,
                   context: String? = nil, text: LineText = LineText()) -> (text: String, short: Int, over: Int) {
    let acts = info.actions.filter { !ignoredActions.contains($0) }
    var head = String(repeating: "  ", count: min(indent, 16)) + r + " " + info.role + " \""
    var tail = ""
    if let s = info.shortcut, info.role == "AXMenuItem" { tail += " [" + s.display + "]" }
    if !acts.isEmpty { tail += " " + acts.map(shortAction).joined(separator: ",") }
    if !info.enabled { tail += " disabled" }
    if info.focused { tail += " focused" }
    if let window, let f = info.frame, !f.isEmpty, hasBounds(info) { tail += " " + localBounds(f, in: window) }
    if let counts { tail += " (\(counts.total) elements, \(counts.actionable) actionable)" }
    if let context { tail += " in " + context }
    tail += "\n"
    let value = info.value.flatMap { $0.isEmpty || ($0 == info.label && !text.requested) ? nil : $0 }
    let ellipsis = "…".utf8.count
    var short = 0, over = 0
    var match: String?   // the part of a cut text around the query's match, on a read that asked for excerpts
    if let width = text.label {
      let shown = excerpt(displayLabel(info), width, query: text.query)
      head += shown.text
      if shown.cut { short += 1 }
      match = shown.match
    } else {
      // Reserve the closing quote, all actions, state and bounds, and room for a value to say that it was cut.
      let flat = flattened(displayLabel(info))
      let room = text.room - head.utf8.count - 1 - tail.utf8.count - (value == nil ? 0 : " value=\"…\"".utf8.count)
      if flat.utf8.count > room {
        head += bounded(flat, bytes: room - ellipsis) + (room >= ellipsis ? "…" : "")
        over += 1
      } else {
        head += flat
      }
    }
    head += "\""
    if let v = value {
      head += " value=\""
      if let width = text.value {
        let shown = excerpt(v, width, query: match == nil ? text.query : nil)
        head += shown.text
        if shown.cut { short += 1 }
        match = match ?? shown.match
      } else {
        // Reserve the closing quote and all actions, state and bounds before spending bytes on the value.
        let room = text.room - head.utf8.count - tail.utf8.count - 1
        let cut = v.utf8.count > room
        let prefix = bounded(v, bytes: cut ? room - ellipsis : room)
        head += flattened(prefix) + (cut && room >= ellipsis ? "…" : "")
        if cut { over += 1 }
      }
      head += "\""
    }
    // In a part of its own, after the value: `value` stays the value's start, whatever reads it.
    if let match { head += " match=\"" + match + "\"" }
    return (head + tail, short, over)
  }

  /// How a line shows a text: on one line in at most `width` characters, its start and an ellipsis when it is longer,
  /// which is what the released helper prints. `match` is the part around the first match of `query` (folded, on
  /// one line), given when the text was cut and the match does not lie wholly in what is shown: at most `matchWidth`
  /// characters, with an ellipsis on each side that is not the text's own end.
  static func excerpt(_ s: String, _ width: Int, query: String? = nil) -> (text: String, cut: Bool, match: String?) {
    let flat = flattened(s)
    let count = flat.count
    guard count > width else { return (flat, false, nil) }
    let text = String(flat.prefix(width)) + "…"
    guard let query, !query.isEmpty else { return (text, true, nil) }
    // Compared as the needle is: folded, then on one line (a curly quote folds to the straight one a line cannot hold).
    let folded = flattened(fold(flat))
    // A position carries back only while folding keeps the character count, which it does outside a few scripts.
    guard folded.count == count, let hit = folded.range(of: query) else { return (text, true, nil) }
    let at = folded.distance(from: folded.startIndex, to: hit.lowerBound)
    guard at + query.count > width else { return (text, true, nil) }
    // From a few characters before the match, and never past the end of the text.
    let start = max(0, min(at - 8, count - matchWidth)), end = min(count, start + matchWidth)
    let from = flat.index(flat.startIndex, offsetBy: start), to = flat.index(from, offsetBy: end - start)
    return (text, true, (start > 0 ? "…" : "") + String(flat[from..<to]) + (end < count ? "…" : ""))
  }

  /// Window-local bounds in whole points: `@x,y w×h`.
  public static func localBounds(_ f: CGRect, in window: CGRect) -> String {
    func i(_ v: CGFloat) -> Int { Int(v.rounded()) }
    return "@\(i(f.minX - window.minX)),\(i(f.minY - window.minY)) \(i(f.width))×\(i(f.height))"
  }

  /// Something an agent can act on: an action beyond scrolling to it, or a text role.
  public static func isActionable(_ i: NodeInfo) -> Bool {
    i.actions.contains { !ignoredActions.contains($0) } || textRoles.contains(i.role)
  }
  /// Elements whose line carries bounds: what can be acted on, open surfaces and skeleton containers.
  static func hasBounds(_ i: NodeInfo) -> Bool { isActionable(i) || isSurface(i) || isSkeletonContainer(i) }

  public static let dialogRoles: Set<String> = ["AXSheet", "AXDialog", "AXSystemDialog", "AXAlert"]
  /// What can open over a window: a sheet, dialog, popover or menu.
  public static let surfaceRoles: Set<String> = dialogRoles.union(["AXPopover", "AXMenu"])
  public static func isSurface(_ i: NodeInfo) -> Bool { surfaceRoles.contains(i.role) || dialogRoles.contains(i.subrole) || i.subrole == "AXPopover" }
  /// A web page's own dialog, alert dialog or alert (ARIA): a group with this subrole in the window's tree.
  public static let webDialogSubroles: Set<String> = ["AXApplicationDialog", "AXApplicationAlertDialog", "AXApplicationAlert"]
  /// A sheet, dialog or alert, the app's or a web page's. What one says is short and decides which button an agent
  /// presses, so the static text inside it is listed whole (see `render`).
  public static func isDialog(_ i: NodeInfo) -> Bool {
    dialogRoles.contains(i.role) || dialogRoles.contains(i.subrole) || webDialogSubroles.contains(i.subrole)
  }

  /// A popover attached to this tree may extend beyond its host. Only that branch
  /// gets the popover's own viewport. Coordinates still use the requested window.
  private static func childClip(_ info: NodeInfo, in clip: CGRect?) -> CGRect? {
    guard let clip, info.role == "AXPopover" || info.subrole == "AXPopover",
          let frame = info.frame, !frame.isEmpty, frame.intersects(clip) else { return clip }
    return frame
  }

  /// A ref can start below the popover. Recover the nearest attached viewport
  /// without walking another window's tree or trusting a previous observation.
  public static func scopedClip<E: Hashable>(root: E, window: WindowInfo, parent: (E) -> E?,
      role: (E) -> (String, String)?, frame: (E) -> CGRect?, belongs: (E) -> Bool) -> CGRect {
    var current = root
    var seen: Set<E> = [root]
    for _ in 0..<32 {
      guard let p = parent(current), seen.insert(p).inserted else { break }
      guard let (r, s) = role(p) else { break }
      if r == "AXPopover" || s == "AXPopover" {
        guard belongs(p) else { break }
        return childClip(NodeInfo(role: r, subrole: s, frame: frame(p)), in: window.frame) ?? window.frame
      }
      if r == "AXWindow" || r == "AXApplication" || isSurface(NodeInfo(role: r, subrole: s)) { break }
      current = p
    }
    return window.frame
  }

  /// The most elements a window with no containers may hold for its skeleton to be listed as an ordinary read.
  public static let compactSkeleton = 80
  /// The containers a skeleton lists.
  public static let skeletonRoles: Set<String> = [
    "AXWindow", "AXSheet", "AXDialog", "AXSystemDialog", "AXAlert", "AXPopover", "AXToolbar", "AXSplitGroup", "AXScrollArea", "AXTable", "AXOutline",
    "AXList", "AXTabGroup", "AXWebArea",
  ]
  public static func isSkeletonContainer(_ i: NodeInfo) -> Bool {
    skeletonRoles.contains(i.role) || dialogRoles.contains(i.subrole) || i.subrole == "AXPopover" || (i.role == "AXGroup" && !displayLabel(i).isEmpty)
  }

  static let contextRoles: Set<String> = ["AXToolbar", "AXSheet", "AXDialog", "AXSystemDialog", "AXAlert", "AXPopover", "AXTabGroup", "AXOutline", "AXTable",
                                          "AXList", "AXWebArea", "AXMenu"]
  /// How a search result names the container it is in: `Toolbar`, `Dialog "Save"`, `Sidebar`. Nil for anything that
  /// does not place an element: plain windows, anonymous groups and scroll areas.
  public static func contextName(_ i: NodeInfo) -> String? {
    let kind: String
    let label = displayLabel(i)
    if dialogRoles.contains(i.subrole) { kind = "Dialog" }
    else if i.subrole == "AXSourceList" { kind = "Sidebar" }
    else if contextRoles.contains(i.role) { kind = String(i.role.dropFirst(2)) }
    else if (i.role == "AXGroup" || i.role == "AXScrollArea"), !label.isEmpty { kind = String(i.role.dropFirst(2)) }
    else { return nil }
    return label.isEmpty || label == kind ? kind : kind + " \"" + clean(label, 40) + "\""
  }

  /// An unnamed row or cell with nothing of its own to act on: its children are listed, it is not.
  public static func isEmptyRowOrCell(_ i: NodeInfo) -> Bool {
    (i.role == "AXRow" || i.role == "AXCell") && displayLabel(i).isEmpty && (i.value ?? "").isEmpty
      && i.actions.allSatisfy { structuralActions.contains($0) }
  }

  /// Whether an unfiltered walk lists an element (its frame aside).
  static func listedInTree(_ info: NodeInfo, parentLabel: String?) -> Bool {
    if isTransparentWrapper(info) { return false }   // Chromium's nameless groups offer only a context menu
    if isRedundantChild(info, parentLabel: parentLabel) { return false }
    if isEmptyRowOrCell(info) { return false }
    let acts = info.actions.contains { !ignoredActions.contains($0) }
    return !displayLabel(info).isEmpty || acts || info.secure || (textRoles.contains(info.role) && info.value != nil) || !(info.value ?? "").isEmpty
  }
  static func nextParentLabel(_ info: NodeInfo, shown: Bool, parentLabel: String?) -> String? {
    shown ? displayLabel(info) : ((isTransparentWrapper(info) || isRedundantChild(info, parentLabel: parentLabel) || isEmptyRowOrCell(info)) ? parentLabel : nil)
  }

  /// A raw nesting cap for the walk: wrappers do not count toward `maxDepth`, so this and `maxNodes` stop a runaway.
  public static let maxRawDepth = 128
  static let wrapperRoles: Set<String> = ["AXGroup", "AXGenericElement", "AXWebArea"]
  static let structuralActions: Set<String> = ignoredActions.union(["AXShowMenu"])

  /// An anonymous wrapper: a group with no label, value or action of its own beyond scrolling to it or its context
  /// menu. Web pages and Electron apps nest dozens; they do not count toward `maxDepth`, so content below is reached.
  /// Follows vercel-labs/agent-desktop (Apache-2.0), node_evidence.rs and traversal.rs.
  public static func isTransparentWrapper(_ i: NodeInfo) -> Bool {
    wrapperRoles.contains(i.role) && displayLabel(i).isEmpty && (i.value ?? "").isEmpty
      && i.actions.allSatisfy { structuralActions.contains($0) }
  }

  /// A static text or heading child whose label simply repeats its listed parent's label (WebKit puts an AXHeading
  /// and AXStaticText inside nearly every AXLink and AXTextField), carrying no distinct value or action of its own.
  public static func isRedundantChild(_ i: NodeInfo, parentLabel: String?) -> Bool {
    guard i.role == "AXStaticText" || i.role == "AXHeading", let p = parentLabel, !p.isEmpty else { return false }
    let l = displayLabel(i)
    guard !l.isEmpty, l == p else { return false }
    guard (i.value ?? "").isEmpty || i.value == p else { return false }
    return i.actions.allSatisfy { structuralActions.contains($0) }
  }

  /// Walks from `root`, giving each listed element a ref through `ref`. `clip` is the window's frame in global points;
  /// elements entirely outside it are skipped with their subtree. `surface` is an open menu the app shows outside the
  /// window's tree (a context menu hangs off the application): it is read first, unclipped, with up to half the bytes,
  /// and listed after the window under an `open menu:` line. `surfaces` are what is open over the window (sheets,
  /// dialogs, popovers, menus): they lead the text under an `open surfaces:` line, so a modal overlay is never missed.
  public static func render<S: AXSource>(root: S.Element, source: S, clip: CGRect?, maxBytes: Int, maxDepth: Int,
                                         options: Options = Options(), surface: S.Element? = nil, surfaces: [S.Element] = [],
                                         ref: (S.Element) -> String) -> Result {
    render(root: root, source: source, clip: clip, maxBytes: maxBytes, maxDepth: maxDepth, options: options, surface: surface,
           surfaces: surfaces) { e, _ in ref(e) }
  }

  /// As above, with each listed element's info passed to `ref`, so a ref table can record its role and label.
  public static func render<S: AXSource>(root: S.Element, source: S, clip: CGRect?, maxBytes: Int, maxDepth: Int,
                                         options: Options = Options(), surface: S.Element? = nil, surfaces: [S.Element] = [],
                                         ref: (S.Element, NodeInfo) -> String) -> Result {
    // Open surfaces first: a few short lines, at most a quarter of the bytes.
    var head = "", surfaceList: [(ref: String, info: NodeInfo)] = []
    var headShort = 0, headOver = 0   // texts these lines cut: at the listing width, and where their bytes ran out
    if !surfaces.isEmpty {
      var lines = "", seenSurfaces = Set<S.Element>()
      for s in surfaces where seenSurfaces.insert(s).inserted {
        let i = source.info(s)
        let r = ref(s, i)
        surfaceList.append((r, i))
        var text = LineText()
        if options.full { text.label = nil; text.value = nil; text.room = maxBytes / 4 - 16 - lines.utf8.count }
        let l = line(r, i, indent: 0, window: options.windowFrame, text: text)
        if 16 + lines.utf8.count + l.text.utf8.count <= maxBytes / 4 { lines += l.text; headShort += l.short; headOver += l.over }
      }
      if !lines.isEmpty { head = "open surfaces:\n" + lines }
    }
    // A skeleton with nothing but its root line falls through to the ordinary read below.
    if options.skeleton, var res = renderSkeleton(root: root, source: source, clip: clip, maxBytes: max(0, maxBytes - head.utf8.count),
                                                  options: options, shortened: headShort, ref: ref) {
      res.text = head + res.text
      res.surfaces = surfaceList
      res.clipped += headOver
      if headOver > 0 { res.truncated = true }
      return res
    }
    var out = "", refs = 0, visited = 0, nodeLimit = maxNodes
    // `stopped` ends the walk (node limit, deadline, an incomplete exact-name search); `counting` follows the byte
    // limit: nothing more is listed, but showable elements are still counted so the footer says how many were left.
    var truncated = false, stopped = false, counting = false, timedOut = false, nodeHit = false
    var valueClipped = false
    var omitted = 0
    var incompleteRows = false
    var unreadRows = false   // a paged collection left children unread: `omitted` is a floor
    var matchRef: String?
    var lastRef: String?
    var capHit = false   // a capped collection's share ran out; the collection notes what it left out
    var marks: [(ref: String, frame: CGRect)] = []
    var seen = Set<S.Element>()
    let windowClip = clip
    var clip = clip
    var budget = max(0, maxBytes - head.utf8.count)   // the whole walk's byte limit: a cap below it is a collection's
    let filtering = options.filtering
    // Texts the lines show only in part: `clipped` counts them all, `shortened` those cut at the listing width.
    var clipped = headShort + headOver, shortened = headShort
    // The query as it is compared, for the excerpts of a read that asked for them.
    let needle = options.excerpt ? options.query.map { flattened(fold($0)) } : nil
    var inDialog = false   // under a sheet, dialog or alert
    var dialogText = 0     // bytes of dialog text listed whole
    /// How an element's line shows its label and value. Whole, within the bytes left: the element a ref read asked
    /// for, every line of a `full` read, the label of an exact-name match (the caller gave it), and static text in a
    /// sheet, dialog or alert. That last is bounded so a long message cannot crowd out the buttons after it: such
    /// text is whole while it stays within a quarter of the byte limit and takes at most half of the bytes left.
    func lineText(_ info: NodeInfo, requested: Bool, room: Int) -> LineText {
      var text = LineText(room: room, requested: requested, query: needle)
      if requested || options.full { text.label = nil; text.value = nil; return text }
      if options.exactName != nil { text.label = nil }
      if inDialog, info.role == "AXStaticText" {
        let label = displayLabel(info), value = info.value ?? ""
        let bytes = label.utf8.count + value.utf8.count
        if label.count > labelWidth || value.count > valueWidth, dialogText + bytes <= maxBytes / 4, bytes <= room / 2 {
          dialogText += bytes; text.label = nil; text.value = nil
        }
      }
      return text
    }
    // Reserve whole-line boundaries for a scoped footer. Spend those bytes on descendants if
    // the complete read fits. Never remove the requested root to make room for a notice.
    var removable: [(start: String.Index, refs: Int, marks: Int, clipped: Int, shortened: Int)] = []
    func appendLine(_ line: String, root: Bool = false) {
      if options.includeRoot && !root { removable.append((out.endIndex, refs, marks.count, clipped, shortened)) }
      out += line
    }
    func walk(_ e: S.Element, _ info: NodeInfo, depth: Int, raw: Int, indent: Int, limit: Int, parentLabel: String?, context: String?) {
      if stopped || capHit { return }
      visited += 1
      if visited > nodeLimit { truncated = true; stopped = true; nodeHit = true; return }
      if options.expired() { truncated = true; stopped = true; timedOut = true; return }
      if depth > maxDepth || raw > maxRawDepth { return }
      if let f = info.frame, let clip, f.width > 0, f.height > 0, !f.intersects(clip) { return }
      if isSeparator(info) { return }
      let inheritedClip = clip
      clip = childClip(info, in: inheritedClip)
      defer { clip = inheritedClip }
      let zero = !options.allowZeroFrame && (info.frame.map { $0.width <= 0 || $0.height <= 0 } ?? false)
      let show: Bool
      if zero { show = false }
      else if depth == 0 && raw == 0 { show = options.includeRoot && (!filtering || options.matches(info)) }
      else if filtering { show = options.matches(info) }
      else { show = listedInTree(info, parentLabel: parentLabel) }
      var nextIndent = indent
      var listed: String?
      if show && counting {
        omitted += 1
      } else if show {
        let r = ref(e, info)
        let requested = raw == 0 && options.includeRoot
        let lineIndent = filtering ? 0 : indent, lineContext = options.showsContext ? context : nil
        var (l, short, over) = line(r, info, indent: lineIndent, window: options.windowFrame, context: lineContext,
                                    text: lineText(info, requested: requested, room: limit - out.utf8.count))
        if over > 0, requested { valueClipped = true }
        if over > 0, !requested {
          // Only `full` cuts a text where the bytes run out, and only when what is left of it shows about what a
          // plain listing would. Otherwise the line is the plain one: listed if it fits, left out with the rest if not.
          let plain = line(r, info, indent: lineIndent, window: options.windowFrame, context: lineContext, text: LineText(query: needle))
          if !options.full || out.utf8.count + plain.text.utf8.count > limit { (l, short, over) = plain }
        }
        if out.utf8.count + l.utf8.count > limit {
          if limit < budget { capHit = true; return }
          // The byte limit: list nothing more, but keep walking to count what is left.
          truncated = true; counting = true; omitted += 1
        } else {
          appendLine(l, root: raw == 0); refs += 1; nextIndent += filtering ? 0 : 1; listed = r
          clipped += short + over; shortened += short; lastRef = r
          // A text cut where the bytes ran out leaves the read incomplete, as an element left out does.
          if over > 0, !requested { truncated = true }
          if options.exactName != nil { matchRef = r }
          if let f = info.frame { marks.append((r, f)) }
        }
      }
      // Nothing inside a password field is read: some put its characters in child text.
      if info.secure { return }
      let outerDialog = inDialog
      if isDialog(info) { inDialog = true }
      defer { inDialog = outerDialog }
      if options.collapseAppleMenu, !filtering, raw > 0, isAppleMenu(info) {
        if let listed, !counting {
          let note = String(repeating: "  ", count: min(nextIndent, 16)) + "… Apple menu not expanded; read it with ref \(listed) or a query\n"
          if out.utf8.count + note.utf8.count <= limit { appendLine(note) }
        }
        return
      }
      let childDepth = depth + (raw > 0 && !show && isTransparentWrapper(info) ? 0 : 1)
      if childDepth > maxDepth || raw + 1 > maxRawDepth {
        // At the depth limit: say what is below, by count only, so the agent can read it with the ref.
        let n = (pagedRoles.contains(info.role) ? source.childCount(e) : nil) ?? source.children(e).count
        if n > 0, options.exactName != nil { truncated = true; stopped = true; return }
        if n > 0, let listed, !filtering, !counting {
          let note = String(repeating: "  ", count: min(nextIndent, 16)) + "… \(n) children at depth limit; read with ref \(listed)\n"
          if out.utf8.count + note.utf8.count <= limit { appendLine(note) }
        }
        return
      }
      let childParentLabel = nextParentLabel(info, shown: show, parentLabel: parentLabel)
      let childContext = contextName(info) ?? context
      let cap = !filtering && options.capCollections && collectionRoles.contains(info.role)
      let childLimit = cap ? min(limit, out.utf8.count + Int(Double(maxBytes) * options.collectionShare)) : limit
      if pagedRoles.contains(info.role), let paged = pagedSource(e) {
        walkPaged(e, paged, info: info, depth: childDepth, raw: raw, indent: nextIndent, limit: limit, childLimit: childLimit,
                  cap: cap, listed: listed, parentLabel: childParentLabel, context: childContext)
        return
      }
      let kids = orderWithInfo(source.children(e), parent: info, source: source)
      // Safari's "Tab bar, N tabs" is a provider list of tab buttons. Its label and ref give agents the
      // count and a way to expand it. Keep other controls and tab groups inside the web page.
      let compactTabs = options.inline && !filtering && listed != nil && info.subrole == "AXOpaqueProviderList"
      for (i, (c, ci)) in kids.enumerated() where seen.insert(c).inserted {
        if compactTabs && ci.subrole == "AXTabButton" { continue }
        let before = out.utf8.count
        walk(c, ci, depth: childDepth, raw: raw + 1, indent: nextIndent, limit: childLimit, parentLabel: childParentLabel, context: childContext)
        if stopped { return }
        if capHit {
          // Only this collection's own cap is noted here; an outer one's (or none) passes up.
          guard cap, childLimit < limit else { return }
          capHit = false
          let omittedRows = kids.count - i - (out.utf8.count > before ? 1 : 0)
          let note = String(repeating: "  ", count: min(nextIndent, 16)) + "… \(omittedRows) more rows omitted; use query or maxBytes\n"
          if out.utf8.count + note.utf8.count > limit {
            if limit < budget { capHit = true; return }
            truncated = true; counting = true
            return
          }
          appendLine(note)
          return
        }
      }
    }
    /// A collection's children as its visible rows, or as a count to read in pages; nil reads them all at once.
    func pagedSource(_ e: S.Element) -> (rows: [S.Element]?, total: Int)? {
      if let page = source.visibleRowPage(e) {
        if page.incomplete { incompleteRows = true; unreadRows = true }
        return (page.elements, page.total)
      }
      if let n = source.childCount(e) { return (nil, n) }
      return nil
    }
    /// Walks a big collection without reading all of it: its visible rows, or pages of children read only while the
    /// node and byte budgets last, stopping at the first row below the clip. Children never read are added to
    /// `omitted` as a floor, so a 5,000-row table costs a page of reads rather than 5,000.
    func walkPaged(_ e: S.Element, _ paged: (rows: [S.Element]?, total: Int), info: NodeInfo, depth: Int, raw: Int, indent: Int,
                   limit: Int, childLimit: Int, cap: Bool, listed: String?, parentLabel: String?, context: String?) {
      var page = paged.rows ?? [], at = 0, read = page.count, walked = 0
      var failed = false
      while !stopped, !counting {
        if at == page.count {
          guard paged.rows == nil, read < paged.total else { break }
          let room = nodeLimit - visited
          guard room > 0 else { truncated = true; stopped = true; nodeHit = true; break }
          guard let next = source.children(e, from: read, maxCount: min(pageSize, paged.total - read, room)), !next.isEmpty else {
            failed = true; break
          }
          page = next; at = 0; read += next.count
        }
        let c = page[at]; at += 1; walked += 1
        guard seen.insert(c).inserted else { continue }
        let ci = source.info(c)
        // Rows come in order: once one lies wholly below the window (or a browser column past its right edge), so
        // does everything after it.
        if let f = ci.frame, let clip, f.width > 0, f.height > 0,
           f.minY >= clip.maxY || (info.role == "AXBrowser" && f.minX >= clip.maxX) {
          walked -= 1; break
        }
        let before = out.utf8.count
        walk(c, ci, depth: depth, raw: raw + 1, indent: indent, limit: childLimit, parentLabel: parentLabel, context: context)
        if capHit {
          guard cap, childLimit < limit else { return }
          capHit = false
          let omittedRows = paged.total - walked + (out.utf8.count > before ? 0 : 1)
          let note = String(repeating: "  ", count: min(indent, 16)) + "… \(omittedRows) more rows omitted; use query or maxBytes\n"
          if out.utf8.count + note.utf8.count > limit {
            if limit < budget { capHit = true; return }
            truncated = true; counting = true
            return
          }
          appendLine(note)
          return
        }
      }
      let unread = max(0, paged.total - walked)
      guard unread > 0 else { return }
      omitted += unread; unreadRows = true
      // A failed page leaves the search incomplete, so no match can be called unique.
      if failed { incompleteRows = true }
      if !filtering, !counting, !stopped {
        let how = failed ? "could not be read" : "not read"
        let note = String(repeating: "  ", count: min(indent, 16)) + "… \(unread) more rows \(how); scroll"
          + (listed.map { " or read with ref " + $0 } ?? "") + "\n"
        if out.utf8.count + note.utf8.count <= limit { appendLine(note) }
      }
    }
    seen.insert(root)
    // An open menu first, so a long window cannot crowd it out; it is listed after the window.
    var menuText = "", menuTruncated = false, menuAtLeast = false, menuVisited = 0, menuOmitted = 0
    if let surface, seen.insert(surface).inserted {
      let menuInfo = source.info(surface)
      clip = nil; budget = budget / 2; nodeLimit = maxNodes / 2
      walk(surface, menuInfo, depth: 1, raw: 1, indent: 0, limit: budget, parentLabel: nil, context: contextName(menuInfo))
      menuAtLeast = (counting && stopped) || unreadRows
      menuTruncated = truncated; menuVisited = visited; menuOmitted = omitted
      if !out.isEmpty {
        menuText = "open menu:\n" + out + (menuTruncated ? "… menu truncated; raise maxBytes\n" : "")
      }
      out = ""; truncated = false; stopped = false; counting = false; capHit = false; visited = 0; omitted = 0; unreadRows = false
      removable.removeAll()
      nodeLimit = maxNodes; clip = windowClip
      budget = max(0, maxBytes - head.utf8.count - menuText.utf8.count)
    }
    let rootInfo = source.info(root)
    // The root's own line (a ref-scoped read) is not placed in itself; what is under it is.
    walk(root, rootInfo, depth: 0, raw: 0, indent: 0, limit: budget, parentLabel: nil, context: nil)
    if headOver > 0 { truncated = true }
    // Interrupted counts and unread rows give only a lower bound.
    let atLeast = (counting && stopped) || unreadRows || menuAtLeast || incompleteRows
    let notice: String
    if incompleteRows && !truncated {
      notice = "… incomplete collection read; row coverage unknown\n"
      truncated = true
    } else if counting || (truncated && !timedOut && !nodeHit) {
      notice = "… truncated at \(maxBytes) bytes; use query, role, ref, or raise maxBytes\n"
    } else if nodeHit {
      notice = "… truncated at the \(maxNodes)-element walk limit; use query, role, ref, or skeleton\n"
    } else if timedOut {
      notice = "… walk stopped at the time budget; use query, role, ref, or skeleton\n"
    } else {
      notice = ""
    }
    // The only match of a search is read whole beside its line: no note sends the caller to read it again. A cut in
    // the lines of open surfaces is not that match's, so the note stays then.
    let sole = filtering && !options.includeRoot && refs == 1 && headShort == 0 && clipped > headOver && !truncated && !menuTruncated
    func footer() -> String {
      var text = shortened > 0 && !sole ? shortenedNote(shortened) : ""
      if omitted > 0 {
        text += "… \(atLeast ? "at least " : "")\(omitted) more element\(omitted == 1 ? "" : "s") not listed; \(counting ? "try skeleton" : "scroll, or use query or ref")\n"
      }
      if timedOut && counting { text += "… the count stopped at the time budget\n" }
      return text + notice
    }
    var tail = footer()
    if options.includeRoot {
      while truncated, out.utf8.count + tail.utf8.count > budget, let last = removable.popLast() {
        out.removeSubrange(last.start...)
        omitted += refs - last.refs
        refs = last.refs
        marks.removeLast(marks.count - last.marks)
        clipped = last.clipped; shortened = last.shortened
        tail = footer()
      }
      // Only the root remains. Keep the reason when the detailed count will not fit.
      let room = budget - out.utf8.count
      if tail.utf8.count > room {
        tail = truncated && !out.isEmpty && !valueClipped
          ? [notice, "… truncated\n", "…\n"].first { $0.utf8.count <= room } ?? "" : ""
      }
    }
    out = head + out + menuText + tail
    truncated = truncated || valueClipped
    // Offscreen rows do not compete with visible matches. Failed reads set truncated.
    let uniqueRef = refs == 1 && !truncated && !menuTruncated ? matchRef : nil
    return Result(text: out, refs: refs, truncated: truncated || menuTruncated, visited: visited + menuVisited, uniqueRef: uniqueRef,
                  marks: marks, omitted: omitted + menuOmitted, omittedAtLeast: atLeast, timedOut: timedOut, surfaces: surfaceList,
                  clipped: clipped, soleRef: sole ? lastRef : nil)
  }

  /// The line after a listing whose labels or values were cut at the listing width: how many, and how to read them.
  static func shortenedNote(_ n: Int) -> String {
    "… \(n) text\(n == 1 ? "" : "s") cut short; read one whole by ref, or all with full\n"
  }

  /// The skeleton: the root and each major container under it, indented by nesting, with how many elements an
  /// ordinary read would list beneath it and how many of those can be acted on. Containers with nothing beneath them
  /// are left out. The whole tree is walked (within the node limit, raw depth and deadline) but only containers get refs.
  /// Nil for a compact panel: no container under the root and at most `compactSkeleton` elements (Control Center),
  /// where a count alone gives nothing to act on and the ordinary read fits. No ref is given out then.
  /// `shortened` counts the texts cut at the listing width in the lines the caller puts before this text.
  static func renderSkeleton<S: AXSource>(root: S.Element, source: S, clip: CGRect?, maxBytes: Int, options: Options,
                                          shortened before: Int = 0, ref: (S.Element, NodeInfo) -> String) -> Result? {
    typealias Entry = SkeletonEntry<S.Element>
    var entries: [Entry] = []
    var visited = 1
    let flags = SkeletonFlags()
    var seen: Set<S.Element> = [root]
    func walk(_ e: S.Element, _ info: NodeInfo, raw: Int, level: Int, parentLabel: String?, inheritedClip: CGRect?) -> (Int, Int) {
      let clip = childClip(info, in: inheritedClip)
      var total = 0, actionable = 0
      if raw + 1 > maxRawDepth || info.secure || flags.stopped { return (0, 0) }
      // Large collections (e.g. a 5,000-row table) are sampled lazily through visibleRows or one page instead of
      // reading every row's AXInfo up front; unread rows still count toward the container's total.
      let children: [S.Element]
      var unreadRows = 0
      if collectionRoles.contains(info.role), let visible = source.visibleRowPage(e) {
        children = visible.elements
        unreadRows = visible.total - children.count
        if visible.incomplete { flags.incompleteRows = true }
      } else if collectionRoles.contains(info.role), let count = source.childCount(e), count > pageSize {
        if let page = source.children(e, from: 0, maxCount: pageSize) {
          children = page
          unreadRows = max(0, count - page.count)
        } else {
          children = []
          unreadRows = count
        }
      } else {
        children = source.children(e)
      }
      let ordered: [(S.Element, NodeInfo)]
      var hitLimit = false, hitTimeout = false
      if collectionRoles.contains(info.role) || children.count > pageSize {
        var list: [(S.Element, NodeInfo)] = []
        for c in children {
          if visited + list.count >= maxNodes { hitLimit = true; break }
          if options.expired() { hitTimeout = true; break }
          list.append((c, source.info(c)))
        }
        ordered = list
      } else {
        ordered = orderWithInfo(children, parent: info, source: source)
      }
      for (c, ci) in ordered where seen.insert(c).inserted {
        if flags.stopped { break }
        visited += 1
        if visited > maxNodes { flags.stopped = true; break }
        if options.expired() { flags.stopped = true; flags.timedOut = true; break }
        if let f = ci.frame, let clip, f.width > 0, f.height > 0, !f.intersects(clip) { continue }
        if isSeparator(ci) { continue }
        let zero = !options.allowZeroFrame && (ci.frame.map { $0.width <= 0 || $0.height <= 0 } ?? false)
        let shown = !zero && listedInTree(ci, parentLabel: parentLabel)
        if shown { total += 1; if isActionable(ci) { actionable += 1 } }
        let container = !zero && isSkeletonContainer(ci)
        var index: Int?
        if container { index = entries.count; entries.append(Entry(element: c, info: ci, level: level + 1)) }
        let (t, a) = walk(c, ci, raw: raw + 1, level: container ? level + 1 : level,
                          parentLabel: nextParentLabel(ci, shown: shown, parentLabel: parentLabel), inheritedClip: clip)
        if let index { entries[index].total = t; entries[index].actionable = a }
        total += t; actionable += a
      }
      if hitLimit { flags.stopped = true }
      if hitTimeout { flags.stopped = true; flags.timedOut = true }
      total += unreadRows
      return (total, actionable)
    }
    let rootInfo = source.info(root)
    entries.append(Entry(element: root, info: rootInfo, level: 0))
    let (t, a) = walk(root, rootInfo, raw: 0, level: 0, parentLabel: nil, inheritedClip: clip)
    entries[0].total = t; entries[0].actionable = a
    var out = "", refs = 0, marks: [(ref: String, frame: CGRect)] = [], left = 0, truncated = flags.stopped
    var clipped = before, shortened = before
    let listedEntries = entries.enumerated().filter { $0.offset == 0 || $0.element.total > 0 }.map(\.element)
    if listedEntries.count == 1, !flags.stopped, (1...compactSkeleton).contains(t) { return nil }
    for en in listedEntries {
      if left > 0 { left += 1; continue }
      let r = ref(en.element, en.info)
      // The container a ref read asked for is whole within the bytes, and with `full` so is every other one, in what
      // is left once the closing note has its room.
      let requested = options.includeRoot && en.level == 0
      var text = LineText(requested: requested)
      if requested || options.full {
        text.label = nil; text.value = nil
        text.room = requested ? maxBytes : max(0, maxBytes - out.utf8.count - 80)
      }
      var (l, short, over) = line(r, en.info, indent: en.level, window: options.windowFrame, counts: (en.total, en.actionable), text: text)
      if over > 0, !requested {
        // As in `render`: a text the bytes cut shows about what a plain listing would, or its line is left out.
        let plain = line(r, en.info, indent: en.level, window: options.windowFrame, counts: (en.total, en.actionable))
        if out.utf8.count + plain.text.utf8.count + 80 > maxBytes { (l, short, over) = plain }
      }
      if over > 0 { truncated = true }
      if options.includeRoot && l.utf8.count > maxBytes { left = 1; truncated = true; continue }
      if out.utf8.count + l.utf8.count + 80 > maxBytes, out.utf8.count > 0 { left = 1; truncated = true; continue }
      out += l; refs += 1
      clipped += short + over; shortened += short
      if let f = en.info.frame { marks.append((r, f)) }
    }
    let body = out
    if left > 0 { out += "… \(left) more container\(left == 1 ? "" : "s"); read one by ref or raise maxBytes\n" }
    if flags.timedOut { out += "… counts are partial: the walk stopped at the time budget\n" }
    else if flags.stopped { out += "… counts are partial: the walk stopped at the \(maxNodes)-element limit\n" }
    if flags.incompleteRows { truncated = true; out += "… counts are partial: row coverage unknown\n" }
    if options.includeRoot && out.utf8.count > maxBytes { out = body; truncated = true }
    if shortened > 0, !options.includeRoot || out.utf8.count + shortenedNote(shortened).utf8.count <= maxBytes { out += shortenedNote(shortened) }
    return Result(text: out, refs: refs, truncated: truncated, visited: visited, uniqueRef: nil, marks: marks, timedOut: flags.timedOut,
                  clipped: clipped)
  }

  /// Keep whole characters, even when a ref's byte limit falls inside a multi-byte value.
  public static func bounded(_ s: String, bytes: Int) -> String {
    guard bytes > 0 else { return "" }
    if s.utf8.count <= bytes { return s }
    var remaining = bytes
    return String(s.prefix { ch in
      remaining -= ch.utf8.count
      return remaining >= 0
    })
  }

  /// One element's label and value for a read of that element, in a form a caller can compare: as the app has them,
  /// line breaks and quotes included, each whole up to `maxBytes`. A text that limit cut says how many of its UTF-8
  /// bytes are left. A line of the tree cannot give this: it is one line, inside double quotes.
  public static func elementText(label: String, value: String?, maxBytes: Int) -> JSON {
    let shownLabel = bounded(label, bytes: maxBytes)
    var j: JSON = ["label": shownLabel]
    if shownLabel.utf8.count < label.utf8.count { j["labelLeft"] = label.utf8.count - shownLabel.utf8.count }
    if let value {
      let shown = bounded(value, bytes: maxBytes)
      let left = value.utf8.count - shown.utf8.count
      j["value"] = shown
      j["valueTruncated"] = left > 0
      if left > 0 { j["valueLeft"] = left }
    }
    return j
  }

  static func flattened(_ s: String) -> String {
    s.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline).joined(separator: " ")
      .replacingOccurrences(of: "\"", with: "'")
  }

  public static func clean(_ s: String, _ n: Int) -> String {
    let flat = flattened(s)
    return flat.count > n ? String(flat.prefix(n)) + "…" : flat
  }

  /// Picks the element a point click means, from the hit element, its descendants and ancestors (each with a frame
  /// containing the point). First match wins: something pressable that is not a container, a selectable row,
  /// then a text field to focus. Follows Peekaboo's BackgroundInputDriver (MIT, Peter Steinberger).
  public enum PointPick: Equatable { case press, showMenu, select, focus }
  static let containerRoles: Set<String> = ["AXApplication", "AXGroup", "AXLayoutArea", "AXRadioGroup", "AXScrollArea", "AXWebArea", "AXWindow"]

  /// A right click picks an element only with `showMenu` (method ax): AXShowMenu opened a modal context menu that
  /// stole focus in TextEdit, while a window-targeted right-click event works in the background.
  public static func pick(_ candidates: [(info: NodeInfo, selectable: Bool, focusable: Bool)], right: Bool, showMenu: Bool = false) -> (index: Int, how: PointPick)? {
    if right, !showMenu { return nil }
    for (i, c) in candidates.enumerated() where c.info.enabled {
      if right, c.info.actions.contains("AXShowMenu") { return (i, .showMenu) }
      if !right, c.info.actions.contains("AXPress"), !containerRoles.contains(c.info.role) { return (i, .press) }
    }
    if right { return nil }
    for (i, c) in candidates.enumerated() where c.info.enabled && c.info.role == "AXRow" && c.selectable { return (i, .select) }
    for (i, c) in candidates.enumerated() where c.focusable && (textRoles.contains(c.info.role) || c.info.subrole == "AXSearchField") {
      return (i, .focus)
    }
    return nil
  }
}
