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
  // The state the app reports, which a line says in words (`AXTree.stateMarks`). Each is nil, or false, when the app
  // says nothing of it.
  /// Selected: a row, a cell, an option, an icon, the highlighted item of an open menu.
  public var selected: Bool?
  /// Showing what is under it, or not: an outline row, a web element that can open (`AXTree.expandedState`).
  public var expanded: Bool?
  /// A row that answered "not expanded" and has not been asked whether it can open. A web view answers that for a
  /// row that cannot open too, so `expanded` stays nil until a read whose text hangs on it asks (`AXTree.settled`).
  public var mayBeCollapsed = false
  /// An outline row's depth below the top rows, which are at 0.
  public var level: Int?
  /// A menu item's mark: a check mark on one that is on.
  public var mark: String?
  /// A Dock item whose app is running.
  public var running = false
  public init(role: String, subrole: String = "", label: String = "", value: String? = nil, actions: [String] = [],
              frame: CGRect? = nil, enabled: Bool = true, focused: Bool = false, shortcut: MenuShortcut? = nil,
              selected: Bool? = nil, expanded: Bool? = nil, level: Int? = nil, mark: String? = nil, running: Bool = false,
              mayBeCollapsed: Bool = false) {
    self.role = role; self.subrole = subrole; self.label = label; self.value = value; self.actions = actions
    self.frame = frame; self.enabled = enabled; self.focused = focused; self.shortcut = shortcut
    self.selected = selected; self.expanded = expanded; self.level = level; self.mark = mark; self.running = running
    self.mayBeCollapsed = mayBeCollapsed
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
  /// Whether `elements` begins with the header, which is no row.
  let headed: Bool

  public init(rows: [Element], header: Element?, firstIndex: Int, total: Int?, headerKnown: Bool = true) {
    elements = (header.map { [$0] } ?? []) + rows
    headed = header != nil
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
  /// How many times `children` got no answer since the source was made: the app was too busy to say, so an element
  /// read as having none may have some. A walk compares this before and after.
  var unanswered: Int { get }
  /// Whether a row that answered "not expanded" can open at all, which makes it collapsed (`NodeInfo.mayBeCollapsed`).
  /// It is a request of its own, so a walk asks it only of a row whose line it writes, or whose line hangs on it.
  func canOpen(_ e: Element) -> Bool
  /// How many rows a table or outline has, and how many of them are selected, each counted without reading them.
  /// Nil where the source cannot count.
  func countRows(_ e: Element) -> Int?
  func countSelectedRows(_ e: Element) -> Int?
  /// The element's URL (e.g. AXURL on an AXWebArea), when available.
  func url(_ e: Element) -> String?
  /// Whether a web area's page is still loading, as it says itself. Nil where it says nothing.
  func isLoading(_ e: Element) -> Bool?
}

/// Sources that read every child at once (test fakes, menus) leave these out; collections are then read whole.
public extension AXSource {
  func childCount(_ e: Element) -> Int? { nil }
  var unanswered: Int { 0 }
  func canOpen(_ e: Element) -> Bool { false }
  func countRows(_ e: Element) -> Int? { nil }
  func countSelectedRows(_ e: Element) -> Int? { nil }
  func url(_ e: Element) -> String? { nil }
  func isLoading(_ e: Element) -> Bool? { nil }
  func children(_ e: Element, from index: Int, maxCount: Int) -> [Element]? { nil }
  func visibleRows(_ e: Element) -> [Element]? { nil }
  func visibleRowPage(_ e: Element) -> AXRowPage<Element>? {
    return visibleRows(e).map { AXRowPage(rows: $0, header: nil, firstIndex: 0, total: nil) }
  }
}

/// Why a skeleton walk stopped, set inside its recursive walk.
final class SkeletonFlags { var stopped = false; var timedOut = false; var incompleteRows = false; var outside = 0 }

struct SkeletonEntry<E> {
  var element: E; var info: NodeInfo; var level: Int; var total = 0; var actionable = 0
  /// Outside the visible part of the window: only an offscreen skeleton lists it.
  var away = false
}

public enum AXTree {
  public static let defaultMaxBytes = 8192
  public static let maxNodes = 6000

  /// A full outline needs space for its navigation hints. A ref may have a smaller explicit limit.
  public static func byteBudget(_ requested: Int?, scoped: Bool = false) -> Int {
    min(64 * 1024, max(scoped ? 0 : 512, requested ?? defaultMaxBytes))
  }

  /// How long the walk of a read may take.
  public static let walkSeconds: TimeInterval = 6
  /// When the walk of a read ends: `walkSeconds` from `now`, where the walk begins, or sooner for a caller that
  /// cannot wait that long. Its `maxMs` is counted from `began`, when the request was taken, so what a read does
  /// before its walk is inside it, and it is never later than the walk's own end. A limit below one millisecond
  /// is one millisecond. At its end the walk answers with what it has read, marked as timed out.
  public static func walkDeadline(began: Date, now: Date, maxMs: Int?) -> Date {
    let own = now.addingTimeInterval(walkSeconds)
    guard let maxMs else { return own }
    return min(own, began.addingTimeInterval(Double(max(1, maxMs)) / 1000))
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
    /// Showable elements left out after the byte limit, counted within the node limit and the deadline, and the
    /// rows that the lines under a table, outline or list say its share of the bytes left out.
    public var omitted: Int = 0
    /// Whether `omitted` is only a lower bound: the count itself hit the node limit or the deadline, or it counts rows.
    public var omittedAtLeast = false
    /// The walk stopped because its deadline passed.
    public var timedOut = false
    /// The open surfaces passed in, with the refs they were given, in the order listed.
    public var surfaces: [(ref: String, info: NodeInfo)] = []
    /// Labels and values the text shows only in part, each ending in an ellipsis: cut at the listing width, at its
    /// share of a `full` read, or where the byte limit fell. Apart from `truncated`, which is about elements left out.
    public var clipped: Int = 0
    /// The one match of a query, role or exact-name read, when its line shows its text only in part: its text is
    /// then read beside the line (`elementText`), so the text gets no closing line about the cut.
    public var soleRef: String?
    /// Elements, and rows of a table or list, that lie outside the visible part of the window and were not read. A
    /// floor: each counts once, whatever is inside it. `Options.offscreen` reads them. Apart from `truncated` and
    /// `omitted`, which are about what a limit left out.
    public var offscreen: Int = 0
    /// Elements that did not answer when asked for their children (the app was busy), so what they hold is unread.
    /// Such a read is `truncated`.
    public var unanswered: Int = 0
    /// Web areas the walk came to, in view or not. Zero does not say the window has no page: a skeleton does not
    /// count them, and a walk that a limit stopped, or one kept to a few levels, may not have come to it.
    public var webAreas: Int = 0
    /// Sanitized URL of the first web area visited during the walk, when available (userinfo stripped).
    public var pageURL: String? = nil
    /// Whether the page of the first web area visited is still loading, so more may come. Nil where the walk came to
    /// no page (a skeleton asks none) or the page did not say. What a page fetches once it has loaded is not known
    /// here, and a page can load without end.
    public var loading: Bool?
    /// The ref of the menu bar item a read with `Options.collapseAppleMenu` kept shut as the Apple menu, by its
    /// title or by standing first in the bar: the one its listing or its closing line tells the caller to read by
    /// ref. A caller that follows a path of names holds that item to be the Apple menu whatever it is titled. Nil
    /// when the read gave the item no ref (a skeleton, a listing the byte limit ended before it).
    public var appleMenu: String?
    /// A window that is still loading can have a root but no children. Never keep that miss for the cache TTL, nor a
    /// read the app did not finish answering, nor one of a page that is still loading.
    public var cacheable: Bool { refs > 0 && surfaces.isEmpty && !timedOut && unanswered == 0 && loading != true }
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
    /// Scope the search to a row, card, or dialog matching this text (container label or an anchor element inside it).
    public var within: String?
    /// Optional role filter for `within` (e.g. "dialog", "row", "group").
    public var withinRole: String?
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
    /// A menu-bar read stays out of the Apple menu: it is the Mac's, not the app's, and its Recent Items names what
    /// the owner has opened. A listing gives it one line without its items (Recent Items alone filled almost half
    /// of an 8 KB read), so the bytes go to the app's own menus. A query or role search does not look inside it
    /// either, and says so after its matches, since a match there is one it did not find. Only a read that starts
    /// in it goes in: one of its ref, or of the ref of something in it.
    ///
    /// The Apple menu is known by its title (`isAppleMenu`) and by where it stands: macOS puts it first in every
    /// app's menu bar, whatever it is titled there. So in a read that starts at a menu bar the bar's first item is
    /// taken for it as well, and `Result.appleMenu` names the item that was kept shut. A bar that starts with a menu
    /// of the app's own has that menu kept shut the same way: it is read by its ref. So has a bar drawn inside a
    /// window, where a read with this option starts at it by its ref: the walk does not know whose bar it was given.
    /// A bar the walk meets below where it started is not the app's, and its first menu is read like the others.
    public var collapseAppleMenu = false
    /// More of every label and value than the `labelWidth` and `valueWidth` characters of a listing, from the bytes
    /// that listing leaves under the limit: the same elements are listed, the shortest of the cut texts are whole,
    /// and one too long for its share of what is left is cut there and followed by its size (`valueBytes=2048`).
    public var full = false
    /// On a `query` read, follow a label or value the line cut with the part of it around the match, when the match
    /// lies past the cut: `value="Line 1 of the log…" match="…see the deck notes for berth…"`. For a caller that
    /// reads the lines itself. Never for one that takes a name from them: without it each text is listed from its
    /// start, as the released helper lists it, so a document that mentions a name deep inside is not taken for it.
    public var excerpt = false
    /// Only what is inside a web page: the elements below an AXWebArea. A browser's toolbar and tabs carry the
    /// page's name before any of the page is there, and so does the web area itself, so none of those is listed.
    public var webOnly = false
    /// Read past the visible part of the window. Elements outside `clip` are listed, each line marked `offscreen`,
    /// and a table's or list's rows are read in pages from the first instead of only those on screen. The byte limit,
    /// the element limit and the deadline bound the read as they bound any other.
    public var offscreen = false
    /// The walk stops when `now()` reaches this, with what it read so far.
    public var deadline: Date?
    public var now: () -> Date = Date.init
    public init(allowZeroFrame: Bool = false, query: String? = nil, role: String? = nil, exactName: String? = nil, includeRoot: Bool = false,
                capCollections: Bool = true, inline: Bool = false, windowFrame: CGRect? = nil, skeleton: Bool = false,
                breadcrumbs: Bool = false, collapseAppleMenu: Bool = false, full: Bool = false, excerpt: Bool = false,
                webOnly: Bool = false, offscreen: Bool = false, within: String? = nil, withinRole: String? = nil,
                deadline: Date? = nil, now: @escaping () -> Date = Date.init) {
      self.allowZeroFrame = allowZeroFrame; self.query = query; self.role = role; self.includeRoot = includeRoot
      self.exactName = exactName; self.within = within; self.withinRole = withinRole
      self.capCollections = capCollections
      self.inline = inline
      self.windowFrame = windowFrame; self.skeleton = skeleton; self.breadcrumbs = breadcrumbs
      self.collapseAppleMenu = collapseAppleMenu
      self.full = full; self.excerpt = excerpt
      self.webOnly = webOnly; self.offscreen = offscreen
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
  public static let childNamedRoles: Set<String> = ["AXRadioButton", "AXCheckBox", "AXButton", "AXMenuButton", "AXPopUpButton", "AXDisclosureTriangle", "AXHeading"]

  /// Strips credentials (userinfo) and control characters from a page URL reported by AXWebArea.
  public static func sanitizePageURL(_ raw: String?) -> String? {
    guard let raw else { return nil }
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, trimmed.utf8.count <= 2048 else { return nil }
    guard var comps = URLComponents(string: trimmed), let scheme = comps.scheme?.lowercased(), !scheme.isEmpty else {
      return nil
    }
    comps.user = nil
    comps.password = nil
    guard let clean = comps.string, clean.utf8.count <= 2048 else { return nil }
    return clean
  }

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

  /// The system's Apple menu in an app's menu bar, by its title. Accessibility gives a menu bar item no identifier,
  /// and its role and subrole are those of every other menu, so the title is all an item says of itself. Where the
  /// item stands is the other mark, and each guard adds it where it has the bar: the first item of a menu bar is
  /// the Apple menu whatever it is titled (`Options.collapseAppleMenu`, `MenuShortcuts.search`,
  /// `Platform.firstMenuBarItem`).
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
  /// in `Result.clipped`; a ref read of the element, or `Options.full`, shows more of it.
  public static let labelWidth = 80
  public static let valueWidth = 60
  /// The most characters of a cut text an excerpt shows around a match (`Options.excerpt`).
  public static let matchWidth = 48

  /// How much of a text a line shows.
  enum Shown {
    /// At most this many characters: its start and an ellipsis when it is longer, as the released helper prints it.
    case width(Int)
    /// Whole while it takes at most this many bytes, else cut there at a whole character.
    case bytes(Int)
  }

  /// How a line shows its element's label and value.
  struct LineText {
    var label = Shown.width(AXTree.labelWidth)
    var value = Shown.width(AXTree.valueWidth)
    /// The bytes the whole line may take: a text shown by bytes is cut where they end.
    var room = Int.max
    /// Follow a text cut by bytes with its size as the app has it, in UTF-8 bytes: `valueBytes=2048`.
    var sizes = false
    /// The element a ref read asked for: its value is shown even when it repeats the label.
    var requested = false
    /// The query of a read that asked for excerpts, folded and on one line. A text the line cut is then followed by
    /// the part around the match, when that lies past the cut.
    var query: String?
    /// Measure a text against the line's room by the bytes the line shows, the text on one line. A line is first
    /// printed by the text's own bytes, as the released helper measures it. One printed again from the bytes a
    /// listing left over is given those bytes as the listing counts them, which is as shown (`widen`).
    var asShown = false
  }

  /// A text a line shows only in part. `now` and `whole` are bytes on the line: the part shown with its ellipsis, and
  /// what the whole text would take. `size` is the text as the app has it. `byRoom` is a cut made where the line's
  /// own room ended, which no bytes left over can mend.
  struct Cut {
    var now: Int
    var whole: Int
    var size: Int
    var byRoom = false
    /// The bytes more the line takes to show the text whole.
    var more: Int { whole - now }
  }

  /// A printed line, with what it cut.
  struct Line {
    var text: String
    var label: Cut?
    var value: Cut?
    var cuts: Int { (label == nil ? 0 : 1) + (value == nil ? 0 : 1) }
  }

  /// One element's line: `e42 AXButton "Open" value="…" [cmd+o] press,menu disabled focused selected offscreen`. After
  /// `disabled` and `focused` come the words for the state the element is in (`stateMarks`), then `offscreen`, which
  /// marks an element outside the visible part of the window, which only an offscreen read lists.
  static func line(_ r: String, _ info: NodeInfo, indent: Int, window: CGRect? = nil, counts: (total: Int, actionable: Int)? = nil,
                   context: String? = nil, text: LineText = LineText(), offscreen: Bool = false) -> Line {
    let acts = info.actions.filter { !ignoredActions.contains($0) }
    var head = String(repeating: "  ", count: min(indent, 16)) + r + " " + info.role + " \""
    var tail = ""
    if let s = info.shortcut, info.role == "AXMenuItem" { tail += " [" + s.display + "]" }
    if !acts.isEmpty { tail += " " + acts.map(shortAction).joined(separator: ",") }
    if !info.enabled { tail += " disabled" }
    if info.focused { tail += " focused" }
    if windowButtons.contains(info.subrole) { tail += " titlebar" }
    for mark in stateMarks(info) { tail += " " + mark }
    if offscreen { tail += " offscreen" }
    if let window, let f = info.frame, !f.isEmpty, hasBounds(info) { tail += " " + localBounds(f, in: window) }
    if let counts { tail += " (\(counts.total) elements, \(counts.actionable) actionable)" }
    if let context { tail += " in " + context }
    tail += "\n"
    let value = info.value.flatMap { $0.isEmpty || ($0 == info.label && !text.requested) ? nil : $0 }
    let ellipsis = "…".utf8.count
    var match: String?   // the part of a cut text around the query's match, on a read that asked for excerpts
    var sizes = ""
    /// A text as the line shows it. `room` is what the line has left for it.
    func show(_ s: String, _ how: Shown, value: Bool, room: Int) -> (text: String, cut: Cut?) {
      let flat = flattened(s)
      var part: String   // the start it shows, when that is not all
      var byRoom = false
      switch how {
      case .width(let width):
        guard flat.count > width else { return (flat, nil) }
        part = String(flat.prefix(width))
      case .bytes(let bytes):
        if (text.asShown ? flat : s).utf8.count > room, room <= bytes {
          // Where the line's room ends, measured as the released helper measures the value of the element a ref
          // read asked for: in the text's own bytes. A text with line breaks takes fewer bytes on its line than
          // that, so a line printed again is measured as shown, or it would cut what it has the bytes for.
          part = flattened(bounded(s, bytes: room - ellipsis))
          byRoom = true
        } else if flat.utf8.count > bytes {
          part = bounded(flat, bytes: bytes - ellipsis)
          if text.sizes { sizes += sizeMark(value: value, bytes: s.utf8.count) }
        } else {
          return (flat, nil)
        }
      }
      if match == nil, let query = text.query { match = matched(flat, past: part.count, query: query) }
      let shown = part + (byRoom && room < ellipsis ? "" : "…")
      return (shown, Cut(now: shown.utf8.count, whole: flat.utf8.count, size: s.utf8.count, byRoom: byRoom))
    }
    // Before a label takes bytes: the closing quote, all actions, state and bounds, and a value's room to say it was cut.
    let label = show(displayLabel(info), text.label, value: false,
                     room: text.room - head.utf8.count - 1 - tail.utf8.count - (value == nil ? 0 : " value=\"…\"".utf8.count))
    head += label.text + "\""
    var valueCut: Cut?
    if let v = value {
      head += " value=\""
      // Before a value takes bytes: the closing quote, the label's size if it has one, and all actions, state and bounds.
      let shown = show(v, text.value, value: true, room: text.room - head.utf8.count - sizes.utf8.count - tail.utf8.count - 1)
      head += shown.text + "\""
      valueCut = shown.cut
    }
    // Each in a part of its own, after the value: `value` stays the value's start, whatever reads it.
    head += sizes
    if let match { head += " match=\"" + match + "\"" }
    return Line(text: head + tail, label: label.cut, value: valueCut)
  }

  /// What follows a text a `full` read cut: its size as the app has it, in UTF-8 bytes.
  static func sizeMark(value: Bool, bytes: Int) -> String { " " + (value ? "value" : "label") + "Bytes=" + String(bytes) }

  /// A listed line that shows its label or value only in part, kept so that the bytes a read leaves over can show
  /// more of them (`widen`).
  struct CutLine {
    /// Where the line is in its text, in UTF-8 bytes.
    var start: Int
    var length: Int
    /// How it is printed now, and what that cut.
    var text: LineText
    var label: Cut?
    var value: Cut?
    /// Texts a read without `full` shows whole when that costs no element.
    var freeLabel = false
    var freeValue = false
    /// Static text in a sheet, dialog or alert: such text has a limit of its own.
    var dialog = false
    /// The query of a read that asked for excerpts (`LineText.query`): the line was printed without the part around
    /// its match, and gets it when the listing leaves the bytes.
    var query: String?
    /// Prints the line again.
    var write: (LineText) -> Line
    var cuts: Int { (label == nil ? 0 : 1) + (value == nil ? 0 : 1) }
  }

  /// Shows more of the texts a listing cut, with the `spare` bytes the listing left under its limit. The listing
  /// itself stands: no element is given up for a text, so a read lists what the released helper lists.
  ///
  /// First the texts marked free become whole, in listing order, each only when all of it fits: the label of the
  /// element a ref read asked for, the label an exact-name read was given, and static text in a sheet, dialog or
  /// alert while such text stays within `dialogBytes`.
  ///
  /// Then, on a read that asked for excerpts, each line whose cut hid the query's match gets the part around it
  /// (`match="…"`), in listing order, each only when it fits. So a search lists the same elements with excerpts as
  /// without, and a text shown whole is never given up for one.
  ///
  /// With `full` every other cut text then shares what is left. The shortest come first and are whole, so that as
  /// many as possible are; one too long for an equal share of what is then left is cut at that share and followed
  /// by its size.
  static func widen(_ body: inout String, _ lines: inout [CutLine], spare: Int, full: Bool, dialogBytes: Int) {
    var texts: [(line: Int, value: Bool, cut: Cut)] = []
    for (i, l) in lines.enumerated() {
      if let c = l.label, !c.byRoom { texts.append((i, false, c)) }
      if let c = l.value, !c.byRoom { texts.append((i, true, c)) }
    }
    // A line printed again is measured as shown. One the listing cut where its room ended is not: that cut stands,
    // and the read has said so (`truncated`).
    for i in lines.indices where lines[i].label?.byRoom != true && lines[i].value?.byRoom != true { lines[i].text.asShown = true }
    var left = max(0, spare)
    var changed: [Int] = []   // the lines to print again, the first to be given bytes first
    func show(_ t: (line: Int, value: Bool, cut: Cut), _ how: Shown) {
      if t.value { lines[t.line].text.value = how } else { lines[t.line].text.label = how }
      if !changed.contains(t.line) { changed.append(t.line) }
    }
    var dialog = 0
    var rest: [(line: Int, value: Bool, cut: Cut)] = []
    for t in texts {
      let message = lines[t.line].dialog
      guard t.value ? lines[t.line].freeValue : lines[t.line].freeLabel, t.cut.more <= left,
            !message || dialog + t.cut.whole <= dialogBytes else { rest.append(t); continue }
      show(t, .bytes(.max))
      left -= t.cut.more
      if message { dialog += t.cut.whole }
    }
    for i in lines.indices {
      guard let query = lines[i].query else { continue }
      // What the part costs is the line with it less the line without, both as the free texts above left it.
      var text = lines[i].text
      let without = lines[i].write(text).text.utf8.count
      text.query = query
      let more = lines[i].write(text).text.utf8.count - without
      guard more > 0, more <= left else { continue }
      lines[i].text.query = query
      left -= more
      if !changed.contains(i) { changed.append(i) }
    }
    if full {
      var count = rest.count
      let shortestFirst = rest.enumerated().sorted { ($0.element.cut.more, $0.offset) < ($1.element.cut.more, $1.offset) }
      for (_, t) in shortestFirst {
        let share = left / count
        count -= 1
        if t.cut.more <= share { show(t, .bytes(.max)); left -= t.cut.more; continue }
        // Too long for its share: more of it, and its size, when the share holds more than the size.
        let size = sizeMark(value: t.value, bytes: t.cut.size).utf8.count
        guard share > size else { continue }
        show(t, .bytes(t.cut.now + share - size))
        lines[t.line].text.sizes = true
        left -= share
      }
    }
    // Print those lines again. The sums above are upper bounds but for one case: a label made whole hands its
    // excerpt to the value, whose part can be longer. A line that would then pass what is left stays as it was.
    var room = max(0, spare)
    var printed: [(line: Int, now: Line)] = []
    for i in changed {
      let again = lines[i].write(lines[i].text)
      let grown = again.text.utf8.count - lines[i].length
      guard grown <= room else { continue }
      room -= grown
      printed.append((i, again))
    }
    // The last first, so the places of the others hold.
    for (i, again) in printed.sorted(by: { $0.line > $1.line }) {
      let from = body.utf8.index(body.utf8.startIndex, offsetBy: lines[i].start)
      body.replaceSubrange(from..<body.utf8.index(from, offsetBy: lines[i].length), with: again.text)
      lines[i].label = again.label; lines[i].value = again.value; lines[i].length = again.text.utf8.count
    }
  }

  /// A text on one line in at most `width` characters: its start and an ellipsis when it is longer, which is what
  /// the released helper prints. `match` is the part around the first match of `query`, when the cut hid it.
  static func excerpt(_ s: String, _ width: Int, query: String? = nil) -> (text: String, cut: Bool, match: String?) {
    let flat = flattened(s)
    guard flat.count > width else { return (flat, false, nil) }
    return (String(flat.prefix(width)) + "…", true, query.flatMap { matched(flat, past: width, query: $0) })
  }

  /// The part of a text on one line around the first match of `query` (folded, on one line), given when the match
  /// does not lie wholly in the first `shown` characters: at most `matchWidth` characters, with an ellipsis on each
  /// side that is not the text's own end.
  static func matched(_ flat: String, past shown: Int, query: String) -> String? {
    guard !query.isEmpty else { return nil }
    let count = flat.count
    // Compared as the needle is: folded, then on one line (a curly quote folds to the straight one a line cannot hold).
    let folded = flattened(fold(flat))
    // A position carries back only while folding keeps the character count, which it does outside a few scripts.
    guard folded.count == count, let hit = folded.range(of: query) else { return nil }
    let at = folded.distance(from: folded.startIndex, to: hit.lowerBound)
    guard at + query.count > shown else { return nil }
    // From a few characters before the match, and never past the end of the text.
    let start = max(0, min(at - 8, count - matchWidth)), end = min(count, start + matchWidth)
    let from = flat.index(flat.startIndex, offsetBy: start), to = flat.index(from, offsetBy: end - start)
    return (start > 0 ? "…" : "") + String(flat[from..<to]) + (end < count ? "…" : "")
  }

  /// A control whose value says its state: a checkbox's "1" says what `selected` would. One with no value has not
  /// said it.
  static func valueSaysState(_ i: NodeInfo) -> Bool {
    (ValueCoercion.toggleRoles.contains(i.role) || i.subrole == "AXSwitch" || i.subrole == "AXToggle") && !(i.value ?? "").isEmpty
  }

  /// The state an element is in, as the words its line carries, in this order: `selected`, `checked` for a menu
  /// item with a check mark (another mark as it is, `mark="•"`), `expanded` or `collapsed`, `level=2` for an outline
  /// row that deep below the top rows, `running` for a Dock item whose app is. Empty for an element in none, so its
  /// line costs nothing more. A mark is a menu item's alone, a level a row's and a running app a Dock item's: an app
  /// may answer a question for an element it means nothing for, as a web view does when any element is asked
  /// whether it is expanded (`expandedState`).
  static func stateMarks(_ i: NodeInfo) -> [String] {
    var marks: [String] = []
    if i.selected == true, !valueSaysState(i) { marks.append("selected") }
    if i.role == "AXMenuItem", let m = i.mark?.trimmingCharacters(in: .whitespacesAndNewlines), !m.isEmpty {
      marks.append(isCheckMark(m) ? "checked" : "mark=\"" + clean(m, 4) + "\"")
    }
    if let open = i.expanded { marks.append(open ? "expanded" : "collapsed") }
    if i.role == "AXRow", let level = i.level, level > 0 { marks.append("level=\(level)") }
    if i.running, i.role == "AXDockItem" { marks.append("running") }
    return marks
  }

  /// A check mark as apps write one: U+2713 or the heavy U+2714, with or without a variation selector.
  static func isCheckMark(_ mark: String) -> Bool {
    let plain = String(String.UnicodeScalarView(mark.unicodeScalars.filter { $0.value != 0xFE0E && $0.value != 0xFE0F }))
    return plain == "\u{2713}" || plain == "\u{2714}"
  }

  /// Whether a row or cell with no name is in a state its line would show: selected, expanded or collapsed. A level
  /// alone is not one, or every row of a sidebar below its headings would take a line. It is asked of a row or cell
  /// with no value (`isEmptyRowOrCell`), so there is no value that says the state in the word's place.
  static func isInAState(_ i: NodeInfo) -> Bool {
    i.selected == true || i.expanded != nil
  }

  /// What a batched read says of an element's expansion with no request more: open, or nothing, and of a row that
  /// answered "not expanded" that the question is open (`NodeInfo.mayBeCollapsed`).
  public static func expansionRead(role: String, disclosing: Bool?, expanded: Bool?) -> (expanded: Bool?, mayBeCollapsed: Bool) {
    // Taken as if the row listed the attribute, a false is a row that is collapsed if it can open.
    let said = expandedState(role: role, disclosing: disclosing, expanded: expanded) { true }
    return (said == false ? nil : said, said == false)
  }

  /// `info` with the question of `NodeInfo.mayBeCollapsed` answered: a row that answered "not expanded" is collapsed
  /// when it can open (`canOpen`, asked of such a row alone), and in no such state when it cannot.
  static func settled(_ info: NodeInfo, canOpen: () -> Bool) -> NodeInfo {
    guard info.mayBeCollapsed else { return info }
    var i = info
    i.mayBeCollapsed = false
    if i.expanded == nil, canOpen() { i.expanded = false }
    return i
  }

  /// Whether an element shows what is under it, from what the app answers for AXDisclosing and AXExpanded. Either one
  /// true is expanded. A false proves nothing alone: an AppKit outline row answers AXDisclosing false whether it is
  /// closed or has nothing under it, and WebKit answers AXExpanded false for any element asked. So only a row is
  /// collapsed, and only when it lists AXExpanded among its attributes: `listsExpanded`, asked of such a row alone.
  /// A live read does not ask that for every row it meets: it notes the row (`NodeInfo.mayBeCollapsed`), and the
  /// walk asks where a line shows the answer (`settled`).
  /// Stricter than `AXState.expanded`, which an `expand` acts on: that takes a false as it comes, and the verb asks
  /// whether the element lists AXExpanded only inside a page.
  public static func expandedState(role: String, disclosing: Bool?, expanded: Bool?, listsExpanded: () -> Bool) -> Bool? {
    if disclosing == true || expanded == true { return true }
    guard role == "AXRow", expanded == false, listsExpanded() else { return nil }
    return false
  }

  /// What a read of one element says of its selection: what the app says, and nothing for a control whose value
  /// says its state. A table keeps its selection on the row (AppKit), as `select` knows, so a cell that does not say it
  /// is selected is selected with its row: `row`, asked only then.
  public static func selectedState(_ i: NodeInfo, row: () -> Bool?) -> Bool? {
    if valueSaysState(i) { return nil }
    guard i.role == "AXCell", i.selected != true else { return i.selected }
    return row() ?? i.selected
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
  /// presses, so the static text inside it is listed whole where the listing leaves the bytes (see `widen`).
  public static func isDialog(_ i: NodeInfo) -> Bool {
    dialogRoles.contains(i.role) || dialogRoles.contains(i.subrole) || webDialogSubroles.contains(i.subrole)
  }

  /// A parent as the test for "in view" sees it: its role and its frame. `role` is nil for one that could not be read.
  public struct Above {
    public var role: String?
    public var frame: CGRect?
    public init(role: String?, frame: CGRect?) { self.role = role; self.frame = frame }
    /// An element a walk has read: a popover known by its subrole is one all the same.
    init(_ info: NodeInfo) { self.init(role: info.subrole == "AXPopover" ? "AXPopover" : info.role, frame: info.frame) }
  }

  /// Whether an element is in view: the one test a read and an act share. A read leaves out, or marks `offscreen`,
  /// what this calls out of view, and `scroll_to` says `visible` by it.
  ///
  /// `above` is the element's parents, nearest first, as far as they are known. The walk up them ends at a window,
  /// an application, or what else an element is shown in (a sheet, a dialog, a popover, a menu), and at most 64 are
  /// looked at. `viewport` is the frame of the window. A popover the walk ends at takes its place where it has a
  /// frame that meets it: a popover hangs over the edge of its window, and what is in it shows there. A sheet lies
  /// on its window and can be wider than it, so what is in a sheet shows in the sheet's frame as well as in the
  /// window's.
  ///
  ///   false  out of view: the frame misses the viewport, or a scroll area above it (a row its list hides, a page
  ///          scrolled under a toolbar), or that scroll area has no extent. Or the frame is empty and the element
  ///          is in a web page: nothing of it shows, and a browser that cuts an element's frame to what shows of
  ///          it (Chromium) leaves one below the fold with just that
  ///   true   in view: it meets the viewport and every parent up to the window
  ///   nil    the frames cannot say. The element has no frame, or an empty one outside a page, where it is one its
  ///          app does not show at all and no scroll brings up. Or one of the parents could not be read, or they
  ///          end before a window. Or the frame misses a parent that is not a scroll area (a box on a page that
  ///          clips its rows and one that lets them show past its edge read the same). Or it is a point thick or
  ///          thinner, which is what a browser that clips its own frames reports for an element its list hides,
  ///          and what a rule across a page is.
  ///
  /// Only `false` is out of view. A read lists what is `nil` as it lists what is `true`, but for an empty frame,
  /// which it never lists.
  public static func inView<S: Sequence>(_ frame: CGRect?, viewport: CGRect, above: S) -> Bool? where S.Element == Above {
    guard let f = frame else { return nil }
    guard f.width > 0, f.height > 0 else {
      var looked = 0
      for parent in above {
        looked += 1
        if looked > 64 { break }
        guard let role = parent.role else { continue }
        if role == "AXWebArea" { return false }
        if role == "AXWindow" || role == "AXApplication" || surfaceRoles.contains(role) { break }
      }
      return nil
    }
    var shownIn = viewport
    var sheet: CGRect?   // the frame of the sheet the element is in, where that says more than the window's
    var sure = min(f.width, f.height) > 1
    var top = false   // the walk reached the window, or what else the element is shown in
    var looked = 0
    for parent in above {
      looked += 1
      if looked > 64 { break }
      guard let role = parent.role else { sure = false; continue }
      if role == "AXWindow" || role == "AXApplication" || surfaceRoles.contains(role) {
        top = true
        if let pf = parent.frame, !pf.isEmpty, pf.intersects(viewport) {
          if role == "AXPopover" { shownIn = pf } else if role == "AXSheet" { sheet = pf }
        }
        break
      }
      guard let pf = parent.frame else { sure = false; continue }
      if role == "AXScrollArea" {
        if pf.isEmpty || !f.intersects(pf) { return false }
      } else if !pf.isEmpty, !f.intersects(pf) {
        sure = false
      }
    }
    guard f.intersects(shownIn) || (sheet.map { f.intersects($0) } ?? false) else { return false }
    return sure && top ? true : nil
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

  /// An unnamed row or cell with nothing of its own to act on: its children are listed, and it is listed only for
  /// a state it is in (`isInAState`).
  public static func isEmptyRowOrCell(_ i: NodeInfo) -> Bool {
    (i.role == "AXRow" || i.role == "AXCell") && displayLabel(i).isEmpty && (i.value ?? "").isEmpty
      && i.actions.allSatisfy { structuralActions.contains($0) }
  }

  /// Whether an unfiltered walk lists an element (its frame aside).
  static func listedInTree(_ info: NodeInfo, parentLabel: String?) -> Bool {
    if isTransparentWrapper(info) { return false }   // Chromium's nameless groups offer only a context menu
    if isRedundantChild(info, parentLabel: parentLabel) { return false }
    // An unnamed row or cell is listed for the state it is in: its line is where that shows.
    if isEmptyRowOrCell(info) { return isInAState(info) }
    let acts = info.actions.contains { !ignoredActions.contains($0) }
    return !displayLabel(info).isEmpty || acts || info.secure || (textRoles.contains(info.role) && info.value != nil) || !(info.value ?? "").isEmpty
  }
  /// The label a child is compared with (`isRedundantChild`): its listed parent's. A row or cell listed only for its
  /// state has none to give, so what is under it is compared as it is under one that is not listed.
  static func nextParentLabel(_ info: NodeInfo, shown: Bool, parentLabel: String?) -> String? {
    if isEmptyRowOrCell(info) { return parentLabel }
    return shown ? displayLabel(info) : ((isTransparentWrapper(info) || isRedundantChild(info, parentLabel: parentLabel)) ? parentLabel : nil)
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

  /// An element an act goes to: one with an action of its own beyond scrolling to it and its context menu, or a
  /// text field.
  static func takesInput(_ i: NodeInfo) -> Bool {
    textRoles.contains(i.role) || i.actions.contains { !structuralActions.contains($0) }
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
  /// elements out of view (`inView`: outside it, or outside a scroll area above them) are skipped with their subtree
  /// and counted (`Result.offscreen`), or with `Options.offscreen` listed with the mark `offscreen` on their line.
  /// `above` is the parents of `root`, nearest first, for a read that starts below the window: what hides the root
  /// hides it in a read by its ref too. `surface` is an open menu the app shows outside the
  /// window's tree (a context menu hangs off the application): it is read first, unclipped, with up to half the bytes,
  /// and listed after the window under an `open menu:` line. `surfaces` are what is open over the window (sheets,
  /// dialogs, popovers, menus): they lead the text under an `open surfaces:` line, so a modal overlay is never missed.
  public static func render<S: AXSource>(root: S.Element, source: S, clip: CGRect?, maxBytes: Int, maxDepth: Int,
                                         options: Options = Options(), surface: S.Element? = nil, surfaces: [S.Element] = [],
                                         above: [Above] = [], ref: (S.Element) -> String) -> Result {
    render(root: root, source: source, clip: clip, maxBytes: maxBytes, maxDepth: maxDepth, options: options, surface: surface,
           surfaces: surfaces, above: above) { e, _ in ref(e) }
  }

  /// As above, with each listed element's info passed to `ref`, so a ref table can record its role and label.
  public static func render<S: AXSource>(root: S.Element, source: S, clip: CGRect?, maxBytes: Int, maxDepth: Int,
                                         options: Options = Options(), surface: S.Element? = nil, surfaces: [S.Element] = [],
                                         above: [Above] = [], ref: (S.Element, NodeInfo) -> String) -> Result {
    let scoped = options.includeRoot
    // Open surfaces first: a few short lines, at most a quarter of the bytes.
    var head = "", surfaceList: [(ref: String, info: NodeInfo)] = []
    var headCuts: [CutLine] = []   // the lines here that cut a text
    if !surfaces.isEmpty {
      let title = "open surfaces:\n"
      var lines = "", seenSurfaces = Set<S.Element>()
      for s in surfaces where seenSurfaces.insert(s).inserted {
        let i = source.info(s)
        let r = ref(s, i)
        surfaceList.append((r, i))
        let l = line(r, i, indent: 0, window: options.windowFrame)
        guard 16 + lines.utf8.count + l.text.utf8.count <= maxBytes / 4 else { continue }
        if l.cuts > 0 {
          headCuts.append(CutLine(start: title.utf8.count + lines.utf8.count, length: l.text.utf8.count, text: LineText(), label: l.label,
                                  value: l.value) { line(r, i, indent: 0, window: options.windowFrame, text: $0) })
        }
        lines += l.text
      }
      if !lines.isEmpty { head = title + lines }
    }
    /// What every read ends with. The listing is the released helper's, element for element; the bytes it left under
    /// the limit then show more of the texts it cut (`widen`), and a line says how many are still cut. A scoped read
    /// holds its limit, so there that line is kept only where it still fits. `tail` is the notes that follow it.
    func finish(_ body: String, _ lines: [CutLine], tail: String, sole: (Int, Int) -> Bool = { _, _ in false }) -> (text: String, clipped: Int, sole: Bool) {
      var body = body, lines = lines
      widen(&body, &lines, spare: maxBytes - body.utf8.count - (scoped ? tail.utf8.count : 0), full: options.full, dialogBytes: maxBytes / 4)
      let clipped = lines.reduce(0) { $0 + $1.cuts }
      // The only match of a search is read whole beside its line, so no line sends the caller to read it again.
      let only = sole(clipped, lines.prefix(headCuts.count).reduce(0) { $0 + $1.cuts })
      var note = clipped > 0 && !only ? shortenedNote(clipped) : ""
      if scoped, body.utf8.count + note.utf8.count + tail.utf8.count > maxBytes { note = "" }
      return (body + note + tail, clipped, only)
    }
    // A skeleton with nothing but its root line falls through to the ordinary read below.
    var skeletonCuts: [CutLine] = []
    if options.skeleton, var res = renderSkeleton(root: root, source: source, clip: clip, maxBytes: max(0, maxBytes - head.utf8.count),
                                                  options: options, above: above, cuts: &skeletonCuts, ref: ref) {
      // Its own notes are part of its text already, after its lines.
      let all = headCuts + skeletonCuts.map { var l = $0; l.start += head.utf8.count; return l }
      (res.text, res.clipped, _) = finish(head + res.text, all, tail: "")
      res.surfaces = surfaceList
      return res
    }
    if !(options.within ?? "").isEmpty || !(options.withinRole ?? "").isEmpty {
      var res = renderScoped(root: root, source: source, clip: clip, maxBytes: max(0, maxBytes - head.utf8.count), maxDepth: maxDepth,
                             options: options, surface: surface, above: above, ref: ref)
      res.text = head + res.text
      res.surfaces = surfaceList
      return res
    }
    let unansweredBefore = source.unanswered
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
    // Known missing lines at a collection cutoff, until its row notice fits or the whole listing ends.
    var capped: Int?
    var capNoted = false   // such a note was written: rows were left out, so the read is not whole
    // What that cutoff left out of each collection it passed on its way up, the innermost first: where its line goes,
    // its own rows left out (nil where it cannot count them), and whether they include the child the cutoff fell in.
    var cutNotes: [(indent: Int, rows: Int?, withChild: Bool)] = []
    // The lines written under collections, a cutoff's together: where they start, and what they stand for in
    // `omitted`, which the closing line does not say again.
    var noted: [(at: Int, rows: Int)] = []
    var outside = 0        // elements outside the viewport that a clipped walk met and did not go into
    var rowsOutside = 0    // rows of a paged collection left unread for lying outside it; counted in `omitted` too
    var inWeb = false      // under a web area
    var webAreas = 0
    var pageURL: String? = nil
    var loading: Bool?, askedLoading = false
    var appleMenuPassed: String?   // a search passed the Apple menu by: its ref, for the line that says so
    var applePlace: S.Element?     // the first item of the menu bar the read starts at: the Apple menu, whatever its title
    var appleMenu: String?         // the ref of the item kept shut as the Apple menu, for `Result.appleMenu`
    var marks: [(ref: String, frame: CGRect)] = []
    var seen = Set<S.Element>()
    let windowClip = clip
    var clip = clip
    var budget = max(0, maxBytes - head.utf8.count)   // the whole walk's byte limit: a cap below it is a collection's
    let filtering = options.filtering
    // The lines that cut a text, in the order listed: the window's (or the open menu's, while that is walked).
    var cuts: [CutLine] = []
    // The query as it is compared, for the excerpts of a read that asked for them.
    let needle = options.excerpt ? options.query.map { flattened(fold($0)) } : nil
    var inDialog = false   // under a sheet, dialog or alert
    // Reserve whole-line boundaries for a scoped footer. Spend those bytes on descendants if
    // the complete read fits. Never remove the requested root to make room for a notice.
    var removable: [(start: String.Index, refs: Int, marks: Int, cuts: Int, stateOnly: Bool)] = []
    // The lines of rows and cells listed only for their state that end the text so far: nothing that names what
    // they hold is listed under them yet. A line that does not fit takes them back with it (`takeBack`), so a read
    // that is cut there does not end on a row that shows nothing.
    var pending: [(limit: Int, start: String.Index, refs: Int, marks: Int, cuts: Int, removable: Int, last: String?)] = []
    // The table or outline whose rows are being walked, for what is said once of all of them. `noteEnd`: where its
    // line of all rows selected ends in the text, 0 while it has none.
    var rows: (of: S.Element, indent: Int, asked: Bool, allSelected: Bool, noteEnd: Int)?
    /// `stateOnly`: the line is a row's or a cell's that is listed only for its state.
    func appendLine(_ line: String, root: Bool = false, stateLimit: Int? = nil) {
      let stateOnly = stateLimit != nil
      if let stateLimit { pending.append((stateLimit, out.endIndex, refs, marks.count, cuts.count, removable.count, lastRef)) }
      else { pending.removeAll() }
      if options.includeRoot && !root { removable.append((out.endIndex, refs, marks.count, cuts.count, stateOnly)) }
      out += line
    }
    /// Takes back the lines in `pending`: the line that did not fit would have been the first to name something
    /// under them. Returns how many lines it took.
    func takeBack(limit: Int) -> Int {
      // A collection with its own smaller limit can stop while the outer row still has children to list.
      guard let index = pending.firstIndex(where: { $0.limit == limit }) else { return 0 }
      let first = pending[index]
      let taken = refs - first.refs
      out.removeSubrange(first.start...)
      refs = first.refs; lastRef = first.last
      marks.removeLast(marks.count - first.marks); cuts.removeLast(cuts.count - first.cuts)
      removable.removeLast(removable.count - first.removable)
      pending.removeSubrange(index...)
      return taken
    }
    // A row notice can overflow its enclosing collection or the whole listing. Unwind the
    // state-only ancestors at each exhausted limit, preserving the count from the inner one.
    func exhausted(_ limit: Int, missing: Int) {
      let lost = missing + takeBack(limit: limit)
      if limit < budget { capped = lost; return }
      omitted += lost
      truncated = true
      counting = true
    }
    /// The lines a cutoff leaves under the collections it passed, written by the one whose share ended, the innermost
    /// first. Each counts its own rows. One that lost no row has no line, except the innermost, which says that
    /// something is left out and not how much; so does one that cannot count its rows. They all fit in `limit` or
    /// none is written: the listing ends there, and the closing lines say that the read was cut.
    func collectionNotes(limit: Int) {
      let missing = capped ?? 0, notes = cutNotes
      capped = nil; cutNotes.removeAll()
      var text = "", counted = 0
      for (i, note) in notes.enumerated() {
        let pad = String(repeating: "  ", count: min(note.indent, 16))
        if let rows = note.rows, rows > 0 {
          text += pad + "… \(rows) more rows omitted; use query or maxBytes\n"
          counted += rows
        } else if note.rows == nil || i == 0 {
          text += pad + "… more omitted; use query or maxBytes\n"
        }
      }
      guard out.utf8.count + text.utf8.count <= limit else {
        unreadRows = true  // The rest of the collection was not walked. The count is a lower bound.
        exhausted(limit, missing: missing)
        return
      }
      // `omitted` takes the rows the lines count, and the lines known to be missing that are in none of those rows.
      let left = counted + (notes.first?.withChild == true ? 0 : max(missing, 1))
      noted.append((out.utf8.count, left))
      appendLine(text)
      capNoted = true
      omitted += left
    }
    /// Where what is listed of a child begins, for one whose walk began at `before`. The line that says all of a
    /// table's rows are selected is written in the walk of its first row and is the table's: a row with nothing
    /// after that line has nothing listed.
    func listedFrom(_ before: Int) -> Int { max(before, rows?.noteEnd ?? 0) }
    // The elements the walk is under, the root's first: with `above`, the parents of the one it is looking at.
    var under: [Above] = []
    /// Out of view, by the one test for it. A walk with no clip (a menu bar, an open menu) has no view to be out of.
    func isAway(_ info: NodeInfo) -> Bool {
      guard let clip else { return false }
      let parents = sequence(state: 0) { (i: inout Int) -> Above? in
        defer { i += 1 }
        if i < under.count { return under[under.count - 1 - i] }
        return i - under.count < above.count ? above[i - under.count] : nil
      }
      return inView(info.frame, viewport: clip, above: parents) == false
    }
    func walk(_ e: S.Element, _ info: NodeInfo, depth: Int, raw: Int, indent: Int, limit: Int, parentLabel: String?, context: String?) {
      var info = info   // what its line says can hang on two things asked later: see `settle` and `rows`
      if stopped || capped != nil { return }
      visited += 1
      if visited > nodeLimit { truncated = true; stopped = true; nodeHit = true; return }
      if options.expired() { truncated = true; stopped = true; timedOut = true; return }
      if depth > maxDepth || raw > maxRawDepth { return }
      // Out of view: a clipped walk counts it and goes no further, an offscreen one marks its line.
      let away = isAway(info)
      // An empty frame: nothing of the element shows, so it is not listed, and what is under it is read all the
      // same (a box with no height holds what shows past it). In a page it is out of view by the one test: a read
      // counts it there when it would have listed it, and an offscreen read lists it.
      let empty = info.frame.map { $0.width <= 0 || $0.height <= 0 } ?? false
      if away, !empty, !options.offscreen {
        // A page that is out of view is a page all the same: counted, and the window is not said to have none.
        let page = info.role == "AXWebArea"
        if page { webAreas += 1 }
        if !options.webOnly || inWeb || page { outside += 1 }
        return
      }
      if isSeparator(info) { return }
      under.append(Above(info))
      defer { under.removeLast() }
      let inheritedClip = clip
      clip = childClip(info, in: inheritedClip)
      defer { clip = inheritedClip }
      let zero = !options.allowZeroFrame && empty
      let cut = zero && away
      // Whether a row that answered "not expanded" can open, and so is collapsed, is a request of its own
      // (`AXSource.canOpen`). It is asked here, and only of a row whose line is written or of one with no name, which
      // is listed only if it is: a lookup by name, a search for other elements and a row left out cost none.
      func settle() { info = settled(info) { source.canOpen(e) } }
      // Every row of a table or outline selected is said once, in a line under the table, and not again on each
      // row and on the cells in it: select all would nearly double a listing otherwise. The table is asked for its
      // two counts when the walk meets its first selected row, so one with nothing selected costs nothing. Only a
      // listing does this: a search lists each match with its state, and a read kept to a page lists nothing of a
      // table outside it.
      let inListing = !filtering && !(options.webOnly && !inWeb)
      if inListing, info.selected == true, info.role == "AXRow" || info.role == "AXCell", var table = rows {
        if !table.asked, info.role == "AXRow" {
          table.asked = true
          if let n = source.countRows(table.of), n > 1, source.countSelectedRows(table.of) == n {
            table.allSelected = true
            rows = table
            let note = String(repeating: "  ", count: min(table.indent, 16)) + "… all \(n) rows selected\n"
            // A read that is already cut lists nothing more: its rows are counted as the line would have shown them.
            if !counting {
              if out.utf8.count + note.utf8.count <= limit {
                appendLine(note)
                table.noteEnd = out.utf8.count
              } else {
                // No room for the line: the listing ends here, as it does at a row that does not fit.
                exhausted(limit, missing: 0)
                if capped != nil { return }
              }
            }
          }
          rows = table
        }
        if table.allSelected { info.selected = nil }
      }
      let listable: Bool
      if zero && !cut { listable = false }
      else if options.webOnly && !inWeb { listable = false }
      else if depth == 0 && raw == 0 { listable = options.includeRoot && (!filtering || options.matches(info)) }
      // A search leaves out the text that only repeats the name of the listed element it is in, when that element
      // is the one to act on: the text inside a link that matched takes no press, so the link alone is the match.
      else if filtering { listable = options.matches(info) && !isRedundantChild(info, parentLabel: parentLabel) }
      else {
        if isEmptyRowOrCell(info), !isInAState(info) { settle() }
        listable = listedInTree(info, parentLabel: parentLabel)
      }
      if cut, listable, !options.offscreen { outside += 1 }
      let show = listable && (!cut || options.offscreen)
      var nextIndent = indent
      var listed: String?
      // Where its own line stands in `pending`, when it is listed only for its state: out of it when the walk
      // leaves the element.
      var pendingAt: Int?
      defer { if let pendingAt, pending.count > pendingAt { pending.removeLast(pending.count - pendingAt) } }
      if show && counting {
        omitted += 1
      } else if show {
        settle()
        let info = info
        let r = ref(e, info)
        let requested = raw == 0 && options.includeRoot
        let lineIndent = filtering ? 0 : indent, lineContext = options.showsContext ? context : nil
        let window = options.windowFrame
        func write(_ text: LineText) -> Line {
          line(r, info, indent: lineIndent, window: window, context: lineContext, text: text, offscreen: away)
        }
        // Every line is the released helper's: a label and a value from their start, cut at the listing width. The
        // element a ref read asked for shows its value whole within the bytes, as it always did.
        // Printed without the part around a query's match: that comes from the bytes the listing leaves (`widen`).
        var text = LineText(room: requested ? limit - out.utf8.count : .max, requested: requested)
        if requested { text.value = .bytes(.max) }
        var l = write(text)
        if requested, out.utf8.count + l.text.utf8.count > limit {
          // With no room even for that, its label is cut where the bytes end, so the line still lists it.
          text.label = .bytes(.max)
          l = write(text)
        }
        if l.label?.byRoom == true || l.value?.byRoom == true { valueClipped = true }
        if out.utf8.count + l.text.utf8.count > limit {
          // A row or cell above it that is listed only for its state would be left with nothing under it.
          exhausted(limit, missing: 1)
          if capped != nil { return }
        } else {
          let start = out.utf8.count
          let stateOnly = raw > 0 && !filtering && isEmptyRowOrCell(info)
          if stateOnly { pendingAt = pending.count }
          appendLine(l.text, root: raw == 0, stateLimit: stateOnly ? limit : nil); refs += 1; nextIndent += filtering ? 0 : 1; listed = r
          lastRef = r
          if l.cuts > 0 {
            // What a read without `full` shows whole when the bytes are left over (see `widen`).
            let message = inDialog && info.role == "AXStaticText"
            cuts.append(CutLine(start: start, length: l.text.utf8.count, text: text, label: l.label, value: l.value,
                                freeLabel: requested || options.exactName != nil || message, freeValue: message, dialog: message,
                                query: needle, write: write))
          }
          if options.exactName != nil { matchRef = r }
          if let f = info.frame, !cut { marks.append((r, f)) }
        }
      }
      // Nothing inside a password field is read: some put its characters in child text.
      if info.secure { return }
      let outerDialog = inDialog
      if isDialog(info) { inDialog = true }
      defer { inDialog = outerDialog }
      // What is under a web area is the page. The web area's own line is not: it carries the page's name.
      let outerWeb = inWeb
      if info.role == "AXWebArea" {
        inWeb = true
        if !askedLoading { askedLoading = true; loading = source.isLoading(e) }
        webAreas += 1
        if pageURL == nil { pageURL = sanitizePageURL(source.url(e)) }
      }
      defer { inWeb = outerWeb }
      // The Apple menu is not gone into from above it, listing or searching (see `collapseAppleMenu`). A listing says
      // so under its line. A search says so after its matches, with the ref to read it by, listed or not.
      if options.collapseAppleMenu, raw > 0, isAppleMenu(info) || e == applePlace {
        if filtering {
          appleMenuPassed = listed ?? ref(e, info)
          appleMenu = appleMenu ?? appleMenuPassed
        } else if let listed, !counting {
          appleMenu = appleMenu ?? listed
          let note = String(repeating: "  ", count: min(nextIndent, 16)) + "… Apple menu not expanded; read it with ref \(listed)\n"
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
      // In a search the name goes down only from a match that can be acted on (a link, a button, a field): a
      // heading that repeats its page's title is a match of its own, as it was.
      let childParentLabel = nextParentLabel(info, shown: show && (!filtering || takesInput(info)), parentLabel: parentLabel)
      let childContext = contextName(info) ?? context
      let cap = !filtering && options.capCollections && collectionRoles.contains(info.role)
      let childLimit = cap ? min(limit, out.utf8.count + Int(Double(maxBytes) * options.collectionShare)) : limit
      // What is said once of all of a table's rows goes under its line, before the first of them. A table inside
      // one of its cells has rows of its own.
      let hasRows = info.role == "AXTable" || info.role == "AXOutline", outerRows = rows
      if hasRows { rows = (of: e, indent: nextIndent, asked: false, allSelected: false, noteEnd: 0) }
      defer { if hasRows { rows = outerRows } }
      if pagedRoles.contains(info.role), let paged = pagedSource(e) {
        walkPaged(e, paged, info: info, depth: childDepth, raw: raw, indent: nextIndent, limit: limit, childLimit: childLimit,
                  cap: cap, listed: listed, parentLabel: childParentLabel, context: childContext)
        return
      }
      let unordered = source.children(e)
      // Where the read starts at a menu bar, its first item is the Apple menu (see `collapseAppleMenu`): taken as the
      // app gives its items, before they are put in listing order.
      if options.collapseAppleMenu, raw == 0, info.role == "AXMenuBar" { applePlace = unordered.first }
      let kids = orderWithInfo(unordered, parent: info, source: source)
      // Safari's "Tab bar, N tabs" is a provider list of tab buttons. Its label and ref give agents the
      // count and a way to expand it. Keep other controls and tab groups inside the web page.
      let compactTabs = options.inline && !filtering && listed != nil && info.subrole == "AXOpaqueProviderList"
      for (i, (c, ci)) in kids.enumerated() where seen.insert(c).inserted {
        if compactTabs && ci.subrole == "AXTabButton" { continue }
        let before = out.utf8.count
        walk(c, ci, depth: childDepth, raw: raw + 1, indent: nextIndent, limit: childLimit, parentLabel: childParentLabel, context: childContext)
        if stopped { return }
        if capped != nil {
          // A cutoff passes up to the collection whose share ended, and every collection on its way notes what it
          // lost itself: a collection inside another never has the tighter limit, and its rows are not the outer one's.
          guard pagedRoles.contains(info.role) else { return }
          // What the cap left out, in rows where the collection has rows: its other children (a web table's columns
          // and its header group) are none. The child it stopped in is one of them when nothing of it is listed,
          // and what a collection inside that child noted is then counted with it.
          let rowsOnly = kids.contains { $0.1.role == "AXRow" }
          let counts = { (k: NodeInfo) in !rowsOnly || k.role == "AXRow" }
          let unlisted = out.utf8.count <= listedFrom(before)
          if unlisted { cutNotes.removeAll() }
          let withChild = unlisted && counts(ci)
          cutNotes.append((nextIndent, kids[(i + 1)...].filter { counts($0.1) }.count + (withChild ? 1 : 0), withChild))
          if cap, childLimit < limit { collectionNotes(limit: limit) }
          return
        }
      }
    }
    /// A collection's children as its visible rows, or as a count to read in pages; nil reads them all at once.
    /// An offscreen read wants every row, so it pages through them from the first.
    /// `counted`: its total can be held to, which that of rows an app gave out of step cannot. `headed`: the first
    /// of its rows on screen is its header.
    func pagedSource(_ e: S.Element) -> (rows: [S.Element]?, total: Int, counted: Bool, headed: Bool)? {
      if !options.offscreen, let page = source.visibleRowPage(e) {
        if page.incomplete { incompleteRows = true; unreadRows = true }
        return (page.elements, page.total, !page.incomplete, page.headed)
      }
      if let n = source.childCount(e) { return (nil, n, true, false) }
      return nil
    }
    /// Walks a big collection without reading all of it: its visible rows, or pages of children read only while the
    /// node and byte budgets last, stopping at the first row below the clip (an offscreen read goes on past it).
    /// Children never read are added to `omitted` as a floor, so a 5,000-row table costs a page of reads rather
    /// than 5,000.
    func walkPaged(_ e: S.Element, _ paged: (rows: [S.Element]?, total: Int, counted: Bool, headed: Bool), info: NodeInfo, depth: Int, raw: Int, indent: Int,
                   limit: Int, childLimit: Int, cap: Bool, listed: String?, parentLabel: String?, context: String?) {
      var page = paged.rows ?? [], at = 0, read = page.count, walked = 0
      var failed = false
      // Of the children walked, the rows. A collection read through its children holds more than rows (a web table's
      // are its rows, then its columns and a header group), and what a note calls rows are rows.
      var rowsWalked = 0
      /// What is left unread, for a note: rows (`rows` true), where the collection was read through its children and
      /// can count its rows (asked here, so only for a note), and children otherwise. One read as its visible rows
      /// has its total in rows already.
      func left() -> (count: Int, rows: Bool) {
        let unread = max(0, paged.total - walked)
        guard paged.rows == nil, let rowTotal = source.countRows(e) else { return (unread, false) }
        return (max(0, min(unread, rowTotal - rowsWalked)), true)
      }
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
        if !options.offscreen, let f = ci.frame, let clip, f.width > 0, f.height > 0,
           f.minY >= clip.maxY || (info.role == "AXBrowser" && f.minX >= clip.maxX) {
          walked -= 1; break
        }
        if ci.role == "AXRow" { rowsWalked += 1 }
        let before = out.utf8.count
        walk(c, ci, depth: depth, raw: raw + 1, indent: indent, limit: childLimit, parentLabel: parentLabel, context: context)
        if capped != nil {
          // As where a collection is read at once: this one notes its own rows, whichever collection's share ended.
          // The child the cap stopped in is left out too when nothing of it is listed, unless it is no row: the
          // header that leads the rows on screen, or what a table read through its children holds beside its rows.
          // Rows an app gave with no total it can be held to are not counted.
          let unlisted = out.utf8.count <= listedFrom(before)
          if unlisted { cutNotes.removeAll() }
          var rows: Int?, withChild = false
          if paged.counted {
            let rest = left()
            withChild = unlisted && !(rest.rows && ci.role != "AXRow") && !(paged.headed && at == 1)
            rows = rest.count + (withChild ? 1 : 0)
          }
          cutNotes.append((indent, rows, withChild))
          if cap, childLimit < limit { collectionNotes(limit: limit) }
          return
        }
      }
      let unread = max(0, paged.total - walked)
      guard unread > 0 else { return }
      omitted += unread; unreadRows = true
      // A failed page leaves the search incomplete, so no match can be called unique.
      if failed { incompleteRows = true }
      // Rows left where they are for lying outside the window, as opposed to ones a limit or a failed read left.
      let away = !failed && !counting && !stopped
      if away { rowsOutside += unread }
      if !filtering, !counting, !stopped {
        // The note says rows, so it counts rows, and is not written where only the collection's other children
        // are left. The counts above are of everything left unread, as they were.
        let rowsLeft = left().count
        guard rowsLeft > 0 else { return }
        let how = failed ? "could not be read; scroll" + (listed.map { " or read with ref " + $0 } ?? "")
          : "not read; scroll or read with " + (listed.map { "ref " + $0 + " and " } ?? "") + "offscreen"
        let note = String(repeating: "  ", count: min(indent, 16)) + "… \(rowsLeft) more rows \(how)\n"
        if out.utf8.count + note.utf8.count <= limit { appendLine(note) }
      }
    }
    seen.insert(root)
    // An open menu first, so a long window cannot crowd it out; it is listed after the window.
    var menuText = "", menuTruncated = false, menuAtLeast = false, menuVisited = 0, menuOmitted = 0, menuRowsOutside = 0
    var menuCuts: [CutLine] = []
    if let surface, seen.insert(surface).inserted {
      let menuInfo = source.info(surface)
      clip = nil; budget = budget / 2; nodeLimit = maxNodes / 2
      walk(surface, menuInfo, depth: 1, raw: 1, indent: 0, limit: budget, parentLabel: nil, context: contextName(menuInfo))
      menuAtLeast = (counting && stopped) || unreadRows
      menuTruncated = truncated; menuVisited = visited; menuOmitted = omitted; menuRowsOutside = rowsOutside
      if !out.isEmpty {
        let title = "open menu:\n"
        menuText = title + out + (menuTruncated ? "… menu truncated; raise maxBytes\n" : "")
        menuCuts = cuts.map { var l = $0; l.start += title.utf8.count; return l }
      }
      out = ""; truncated = false; stopped = false; counting = false; capped = nil; visited = 0; omitted = 0; unreadRows = false
      rowsOutside = 0; noted.removeAll()
      removable.removeAll(); cuts.removeAll()
      nodeLimit = maxNodes; clip = windowClip
      budget = max(0, maxBytes - head.utf8.count - menuText.utf8.count)
    }
    let rootInfo = source.info(root)
    // The root's own line (a ref-scoped read) is not placed in itself; what is under it is.
    walk(root, rootInfo, depth: 0, raw: 0, indent: 0, limit: budget, parentLabel: nil, context: nil)
    // Interrupted counts and unread rows give only a lower bound.
    var atLeast = (counting && stopped) || unreadRows || menuAtLeast || incompleteRows
    var notice: String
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
    // An element that did not say what it holds leaves the read incomplete, whatever else it listed.
    let unanswered = source.unanswered - unansweredBefore
    if unanswered > 0 { notice += unansweredNote(unanswered); truncated = true }
    // What lies outside the window is said once, apart from what a limit left out.
    let outsideTotal = outside + rowsOutside + menuRowsOutside
    let noPage = options.webOnly && webAreas == 0 && !stopped && unanswered == 0
    func footer() -> String {
      var text = noPage ? "… no web page in this window\n" : ""
      if let appleMenuPassed { text += appleMenuNote(ref: appleMenuPassed) }
      if outsideTotal > 0, !counting { text += outsideNote(outsideTotal, searched: filtering) }
      // Rows outside the window are in `omitted` as well; the line above has said them. So have the lines under
      // the collections a share cut, of the rows they count.
      let left = omitted - rowsOutside - noted.reduce(0) { $0 + $1.rows }
      if left > 0 {
        text += "… \(atLeast ? "at least " : "")\(left) more element\(left == 1 ? "" : "s") not listed; \(counting ? "try skeleton" : "scroll, or use query or ref")\n"
      }
      if timedOut && counting { text += "… the count stopped at the time budget\n" }
      return text + notice
    }
    var tail = footer()
    if scoped {
      // A line taken out for the footer can leave the row or cell above it, listed only for its state, with nothing
      // under it: that one goes too.
      var squeezed = false
      while truncated, let last = removable.last, out.utf8.count + tail.utf8.count > budget || (squeezed && last.stateOnly) {
        removable.removeLast(); squeezed = true
        out.removeSubrange(last.start...)
        // Lines that counted rows and went with them say nothing now: the closing line counts those rows, as a floor.
        while let block = noted.last, block.at >= out.utf8.count { noted.removeLast(); atLeast = true }
        omitted += refs - last.refs
        refs = last.refs
        marks.removeLast(marks.count - last.marks)
        cuts.removeLast(cuts.count - last.cuts)
        tail = footer()
      }
      // Only the root remains. Keep the reason when the detailed count will not fit.
      let room = budget - out.utf8.count
      if tail.utf8.count > room {
        tail = truncated && !out.isEmpty && !valueClipped
          ? [notice, "… truncated\n", "…\n"].first { $0.utf8.count <= room } ?? "" : ""
      }
    }
    // In the order listed: the open surfaces, the window, the open menu.
    let listed = headCuts + cuts.map { var l = $0; l.start += head.utf8.count; return l }
      + menuCuts.map { var l = $0; l.start += head.utf8.count + out.utf8.count; return l }
    // A cut in the lines of open surfaces is not the only match's, so the closing line stays then.
    let end = finish(head + out + menuText, listed, tail: tail) { clipped, inHead in
      filtering && !scoped && refs == 1 && inHead == 0 && clipped > 0 && !truncated && !menuTruncated
    }
    truncated = truncated || valueClipped
    // Offscreen rows do not compete with visible matches. Failed reads set truncated.
    let uniqueRef = refs == 1 && !truncated && !menuTruncated ? matchRef : nil
    // A table that said how many rows its share of the bytes left out is not a whole read either.
    return Result(text: end.text, refs: refs, truncated: truncated || menuTruncated || capNoted, visited: visited + menuVisited, uniqueRef: uniqueRef,
                  marks: marks, omitted: omitted + menuOmitted, omittedAtLeast: atLeast || capNoted, timedOut: timedOut, surfaces: surfaceList,
                  clipped: end.clipped, soleRef: end.sole ? lastRef : nil, offscreen: outsideTotal, unanswered: unanswered,
                  webAreas: webAreas, pageURL: pageURL, loading: loading, appleMenu: appleMenu)
  }

  /// Roles that represent the whole window, page, or a multi-item collection rather than a single card/row/dialog.
  private static let pageLevelContainers: Set<String> = [
    "AXWindow", "AXApplication", "AXWebArea", "AXScrollArea", "AXList", "AXTable", "AXOutline", "AXGrid", "AXBrowser", "AXSplitGroup",
  ]
  /// Explicit structural container boundaries for a single dialog, sheet, popover, row, or cell.
  private static let explicitScopeBoundaries: Set<String> = dialogRoles.union(["AXPopover", "AXRow", "AXCell"])
  /// Container roles that can directly satisfy a `within` query when they have children.
  private static let directScopeRoles: Set<String> = explicitScopeBoundaries.union(["AXGroup", "AXList", "AXTable", "AXOutline", "AXTabGroup", "AXToolbar", "AXWebArea"])

  private struct ScopedNode<E> {
    let element: E
    let info: NodeInfo
    let parent: Int?
    var children: [Int]
    let away: Bool
    let inWeb: Bool
    let context: String?
  }

  /// Walks the tree and returns elements matching `options` inside containers matching `options.within` / `options.withinRole`.
  /// When `within` matches an anchor inside an unnamed card or row (such as a product title link), climbs to the innermost
  /// enclosing container that also holds a target match, refusing to climb across a multi-card wrapper whose sibling branch
  /// has its own heading or link.
  private static func renderScoped<S: AXSource>(root: S.Element, source: S, clip: CGRect?, maxBytes: Int, maxDepth: Int,
                                                options: Options, surface: S.Element?, above: [Above],
                                                ref: (S.Element, NodeInfo) -> String) -> Result {
    let unansweredBefore = source.unanswered
    var nodes: [ScopedNode<S.Element>] = []
    var seen = Set<S.Element>()
    var visited = 0
    var truncated = false
    var stopped = false
    var timedOut = false
    var outside = 0
    var webAreas = 0
    var pageURL: String? = nil
    var loading: Bool?, askedLoading = false
    var under: [Above] = []
    var curClip = clip

    func isAway(_ info: NodeInfo) -> Bool {
      guard let c = curClip else { return false }
      let parents = sequence(state: 0) { (i: inout Int) -> Above? in
        defer { i += 1 }
        if i < under.count { return under[under.count - 1 - i] }
        return i - under.count < above.count ? above[i - under.count] : nil
      }
      return inView(info.frame, viewport: c, above: parents) == false
    }

    func collect(_ e: S.Element, _ info: NodeInfo, parent: Int?, depth: Int, raw: Int, inWeb: Bool, context: String?) {
      if stopped { return }
      visited += 1
      if visited > maxNodes { truncated = true; stopped = true; return }
      if options.expired() { truncated = true; stopped = true; timedOut = true; return }
      if depth > maxDepth || raw > maxRawDepth { return }
      let away = isAway(info)
      let empty = info.frame.map { $0.width <= 0 || $0.height <= 0 } ?? false
      if away, !empty, !options.offscreen {
        let page = info.role == "AXWebArea"
        if page { webAreas += 1 }
        if !options.webOnly || inWeb || page { outside += 1 }
        return
      }
      if isSeparator(info) { return }
      let nextInWeb = inWeb || info.role == "AXWebArea"
      if info.role == "AXWebArea" {
        if !askedLoading { askedLoading = true; loading = source.isLoading(e) }
        webAreas += 1
        if pageURL == nil { pageURL = sanitizePageURL(source.url(e)) }
      }
      let idx = nodes.count
      nodes.append(ScopedNode(element: e, info: info, parent: parent, children: [], away: away, inWeb: inWeb, context: context))
      if let parent { nodes[parent].children.append(idx) }

      under.append(Above(info))
      defer { under.removeLast() }
      let savedClip = curClip
      curClip = childClip(info, in: savedClip)
      defer { curClip = savedClip }

      let childDepth = depth + (raw > 0 && isTransparentWrapper(info) ? 0 : 1)
      if childDepth > maxDepth || raw + 1 > maxRawDepth { return }
      let childContext = contextName(info) ?? context
      let kids = orderWithInfo(source.children(e), parent: info, source: source)
      for (c, ci) in kids where seen.insert(c).inserted {
        collect(c, ci, parent: idx, depth: childDepth, raw: raw + 1, inWeb: nextInWeb, context: childContext)
        if stopped { return }
      }
    }

    if seen.insert(root).inserted {
      collect(root, source.info(root), parent: nil, depth: 0, raw: 0, inWeb: false, context: nil)
    }
    if let surface, !stopped, seen.insert(surface).inserted {
      let saved = curClip
      curClip = nil
      collect(surface, source.info(surface), parent: nil, depth: 0, raw: 0, inWeb: false, context: "Menu")
      curClip = saved
    }

    let filtering = options.filtering
    let withinRoleNorm = options.withinRole.map(normalRole)
    func allowedByWeb(_ idx: Int) -> Bool { !options.webOnly || nodes[idx].inWeb }
    func isTarget(_ idx: Int) -> Bool {
      guard allowedByWeb(idx) else { return false }
      let info = nodes[idx].info
      let empty = info.frame.map { $0.width <= 0 || $0.height <= 0 } ?? false
      if !options.allowZeroFrame && empty { return false }
      return filtering ? options.matches(info) : listedInTree(info, parentLabel: nil)
    }
    func isScopeMatch(_ idx: Int) -> Bool {
      guard allowedByWeb(idx) else { return false }
      return matches(nodes[idx].info, query: options.within, role: options.withinRole)
    }

    // Precompute subtree target indices for every node (bottom-up).
    var subTargets: [[Int]] = Array(repeating: [], count: nodes.count)
    var subHasItemAnchor: [Bool] = Array(repeating: false, count: nodes.count)
    func isItemAnchor(_ info: NodeInfo) -> Bool {
      (info.role == "AXHeading" || info.role == "AXLink") && !displayLabel(info).isEmpty
    }
    for i in stride(from: nodes.count - 1, through: 0, by: -1) {
      var list: [Int] = isTarget(i) ? [i] : []
      var hasAnchor = isItemAnchor(nodes[i].info)
      for c in nodes[i].children {
        list.append(contentsOf: subTargets[c])
        if subHasItemAnchor[c] { hasAnchor = true }
      }
      subTargets[i] = list
      subHasItemAnchor[i] = hasAnchor
    }

    /// Whether `branch` contains a heading or link distinct from `targets`.
    func hasOtherItemAnchor(_ branch: Int, excluding targets: Set<Int>) -> Bool {
      var stack = [branch]
      while let cur = stack.popLast() {
        if !targets.contains(cur), isItemAnchor(nodes[cur].info) { return true }
        stack.append(contentsOf: nodes[cur].children)
      }
      return false
    }

    /// Direct child of `ancestor` that contains `descendant`.
    func directBranch(of ancestor: Int, containing descendant: Int) -> Int? {
      var cur: Int? = descendant
      while let c = cur {
        if nodes[c].parent == ancestor { return c }
        cur = nodes[c].parent
      }
      return nil
    }

    var selectedScopes: [Int] = []
    var scopeSeen = Set<Int>()
    func addScope(_ idx: Int) {
      if scopeSeen.insert(idx).inserted { selectedScopes.append(idx) }
    }

    for s in 0..<nodes.count where isScopeMatch(s) {
      let info = nodes[s].info
      let isDirectContainer = !nodes[s].children.isEmpty && (withinRoleNorm != nil || directScopeRoles.contains(info.role) || dialogRoles.contains(info.subrole))
      if isDirectContainer && (!filtering || !subTargets[s].isEmpty) {
        addScope(s)
        continue
      }
      // If withinRole was explicitly specified and this node matched it, do not climb to a different role.
      if withinRoleNorm != nil { continue }
      var cur = nodes[s].parent
      while let c = cur {
        let cRole = nodes[c].info.role
        let cSub = nodes[c].info.subrole
        if pageLevelContainers.contains(cRole) { break }
        let targets = subTargets[c].filter { $0 != s || !filtering }
        let isExplicit = explicitScopeBoundaries.contains(cRole) || dialogRoles.contains(cSub)
        if !targets.isEmpty {
          if !isExplicit, let sBranch = directBranch(of: c, containing: s), subHasItemAnchor[sBranch] {
            let targetSet = Set(targets)
            let crossesCard = targets.contains { t in
              guard let tBranch = directBranch(of: c, containing: t), tBranch != sBranch else { return false }
              return hasOtherItemAnchor(tBranch, excluding: targetSet)
            }
            if crossesCard { break }
          }
          addScope(c)
          break
        }
        if isExplicit { break }
        cur = nodes[c].parent
      }
    }

    var out = ""
    var refs = 0
    var marks: [(ref: String, frame: CGRect)] = []
    var omitted = 0
    var matchRef: String?
    var emitted = Set<Int>()

    if filtering {
      var hits: [(idx: Int, scopeContext: String?)] = []
      for sc in selectedScopes {
        let scLabel = contextName(nodes[sc].info) ?? (options.within.map { "Scope \"" + clean($0, 40) + "\"" } ?? nodes[sc].context)
        for t in subTargets[sc] where emitted.insert(t).inserted {
          hits.append((t, nodes[t].context ?? scLabel))
        }
      }
      hits.sort { $0.idx < $1.idx }
      for hit in hits {
        let node = nodes[hit.idx]
        let r = ref(node.element, node.info)
        let l = line(r, node.info, indent: 0, window: options.windowFrame, context: options.breadcrumbs ? hit.scopeContext : nil, offscreen: node.away)
        if out.utf8.count + l.text.utf8.count > maxBytes {
          truncated = true
          omitted += 1
          continue
        }
        out += l.text
        refs += 1
        if refs == 1 { matchRef = r } else { matchRef = nil }
        if let f = node.info.frame { marks.append((r, f)) }
      }
    } else {
      // No target query/role: emit the matched scope subtrees indented so callers can inspect a card or dialog directly.
      func emitTree(_ idx: Int, indent: Int) {
        guard emitted.insert(idx).inserted else { return }
        let node = nodes[idx]
        let show = indent == 0 || isTarget(idx)
        var nextIndent = indent
        if show {
          let r = ref(node.element, node.info)
          let l = line(r, node.info, indent: indent, window: options.windowFrame, offscreen: node.away)
          if out.utf8.count + l.text.utf8.count > maxBytes {
            truncated = true
            omitted += 1
            return
          }
          out += l.text
          refs += 1
          if let f = node.info.frame { marks.append((r, f)) }
          nextIndent += 1
        }
        for c in node.children { emitTree(c, indent: nextIndent) }
      }
      for sc in selectedScopes { emitTree(sc, indent: 0) }
    }

    let unanswered = source.unanswered - unansweredBefore
    if unanswered > 0 { truncated = true }
    let uniqueRef = filtering && refs == 1 && !truncated && !timedOut ? matchRef : nil
    return Result(text: out, refs: refs, truncated: truncated, visited: visited, uniqueRef: uniqueRef,
                  marks: marks, omitted: omitted, timedOut: timedOut, clipped: 0, soleRef: nil,
                  offscreen: outside, unanswered: unanswered, webAreas: webAreas, pageURL: pageURL, loading: loading)
  }

  /// Whether a read is kept to the web page in its window, from the request's `in` field: only `web` is a scope.
  /// It goes with a whole-window read. A `ref` read is already scoped, a menu bar has no page, and a skeleton lists
  /// containers, the browser's own among them.
  public static func webScope(_ value: String?, ref: Bool, menubar: Bool, skeleton: Bool) throws -> Bool {
    guard let value else { return false }
    guard value == "web" else { throw ScreenError(.badRequest, "in takes web: only what is inside the window's web page") }
    if ref || menubar || skeleton {
      throw ScreenError(.badRequest, "in: web keeps a whole-window read to its page: not with ref, menubar or skeleton")
    }
    return true
  }

  /// The line after a read that left elements, or rows, outside the visible part of the window: how many at least
  /// (each may hold more), and how to reach them. A search says that it did not look there. A listing the byte limit
  /// cut leaves the line out, since its notes already run past that limit; the count is in the result all the same.
  static func outsideNote(_ n: Int, searched: Bool) -> String {
    let s = n == 1 ? "" : "s"
    return searched
      ? "… at least \(n) element\(s) out of view not searched; scroll, or search with offscreen\n"
      : "… at least \(n) more element\(s) out of view; scroll, or read with offscreen\n"
  }

  /// The line after a search of a menu bar, which does not look into the Apple menu: a match there is one the
  /// search did not find, and the menu is read by its ref. Like the other closing lines it names no element.
  static func appleMenuNote(ref: String) -> String {
    "… the Apple menu was not searched; read it with ref \(ref)\n"
  }

  /// The line after a read in which elements did not answer when asked for their children.
  static func unansweredNote(_ n: Int) -> String {
    "… \(n) element\(n == 1 ? "" : "s") did not answer and may hold more; read again\n"
  }

  /// The line after a listing whose labels or values were cut: how many. How to read one whole is in the tool's
  /// description, so every listing does not pay for it again. The line has no quoted name and its second word is a
  /// number, never a role, so no reader of the tree takes it for an element.
  static func shortenedNote(_ n: Int) -> String {
    "… \(n) text\(n == 1 ? "" : "s") cut short\n"
  }

  /// The skeleton: the root and each major container under it, indented by nesting, with how many elements an
  /// ordinary read would list beneath it and how many of those can be acted on. Containers with nothing beneath them
  /// are left out. The whole tree is walked (within the node limit, raw depth and deadline) but only containers get refs.
  /// Nil for a compact panel: no container under the root and at most `compactSkeleton` elements (Control Center),
  /// where a count alone gives nothing to act on and the ordinary read fits. No ref is given out then.
  /// `cuts` gets the lines that cut a text; the caller counts them and says so after this text (`render`).
  static func renderSkeleton<S: AXSource>(root: S.Element, source: S, clip: CGRect?, maxBytes: Int, options: Options,
                                          above: [Above] = [], cuts: inout [CutLine], ref: (S.Element, NodeInfo) -> String) -> Result? {
    typealias Entry = SkeletonEntry<S.Element>
    let unansweredBefore = source.unanswered
    var entries: [Entry] = []
    var visited = 1
    let flags = SkeletonFlags()
    var seen: Set<S.Element> = [root]
    // Tables and outlines asked whether every row of theirs is selected, which a listing says once (see `render`).
    var selectAll: [S.Element: Bool] = [:]
    // As in `render`: the elements the walk is under, and the one test for what is out of view.
    var under: [Above] = []
    func isAway(_ info: NodeInfo, _ clip: CGRect?) -> Bool {
      guard let clip else { return false }
      let parents = sequence(state: 0) { (i: inout Int) -> Above? in
        defer { i += 1 }
        if i < under.count { return under[under.count - 1 - i] }
        return i - under.count < above.count ? above[i - under.count] : nil
      }
      return inView(info.frame, viewport: clip, above: parents) == false
    }
    func walk(_ e: S.Element, _ info: NodeInfo, raw: Int, level: Int, parentLabel: String?, inheritedClip: CGRect?, table: S.Element?) -> (Int, Int) {
      let clip = childClip(info, in: inheritedClip)
      let table = info.role == "AXTable" || info.role == "AXOutline" ? e : table
      var total = 0, actionable = 0
      if raw + 1 > maxRawDepth || info.secure || flags.stopped { return (0, 0) }
      under.append(Above(info))
      defer { under.removeLast() }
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
      // As in `render`: the first item of the menu bar the read starts at is the Apple menu, whatever its title.
      let applePlace = options.collapseAppleMenu && raw == 0 && info.role == "AXMenuBar" ? children.first : nil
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
      for (c, read) in ordered where seen.insert(c).inserted {
        if flags.stopped { break }
        visited += 1
        if visited > maxNodes { flags.stopped = true; break }
        if options.expired() { flags.stopped = true; flags.timedOut = true; break }
        var ci = read
        let away = isAway(ci, clip)
        // As in `render`: an empty frame is not listed and what is under it is read; in a page it is out of view.
        let empty = ci.frame.map { $0.width <= 0 || $0.height <= 0 } ?? false
        if away, !empty, !options.offscreen { flags.outside += 1; continue }
        if isSeparator(ci) { continue }
        let zero = !options.allowZeroFrame && empty
        let cut = zero && away
        let hidden = zero && !(cut && options.offscreen)
        // What a listing lists or counts as out of view: not an empty frame outside a page, which shows nowhere.
        let counted = !zero || cut
        // Counted as a listing shows it (see `render`): rows that are all selected say so once and not each, and a
        // row with no name counts when it is collapsed, which is asked of that row alone, and only where it can count.
        if let table, ci.selected == true, ci.role == "AXRow" || ci.role == "AXCell" {
          if selectAll[table] == nil, ci.role == "AXRow" {
            selectAll[table] = source.countRows(table).map { $0 > 1 && source.countSelectedRows(table) == $0 } ?? false
          }
          if selectAll[table] == true { ci.selected = nil }
        }
        if counted, isEmptyRowOrCell(ci), !isInAState(ci) { ci = settled(ci) { source.canOpen(c) } }
        let listable = counted && listedInTree(ci, parentLabel: parentLabel)
        if cut, listable, !options.offscreen { flags.outside += 1 }
        let shown = !hidden && listable
        if shown { total += 1; if isActionable(ci) { actionable += 1 } }
        // A count goes no further into the Apple menu than a listing does (see `collapseAppleMenu`).
        if options.collapseAppleMenu, isAppleMenu(ci) || c == applePlace { continue }
        let container = !hidden && isSkeletonContainer(ci)
        var index: Int?
        if container { index = entries.count; entries.append(Entry(element: c, info: ci, level: level + 1, away: away)) }
        let (t, a) = walk(c, ci, raw: raw + 1, level: container ? level + 1 : level,
                          parentLabel: nextParentLabel(ci, shown: shown, parentLabel: parentLabel), inheritedClip: clip, table: table)
        if let index { entries[index].total = t; entries[index].actionable = a }
        total += t; actionable += a
      }
      if hitLimit { flags.stopped = true }
      if hitTimeout { flags.stopped = true; flags.timedOut = true }
      total += unreadRows
      return (total, actionable)
    }
    // The root's own line is written, so a row asked for by ref says whether it is collapsed.
    let rootInfo = settled(source.info(root)) { source.canOpen(root) }
    entries.append(Entry(element: root, info: rootInfo, level: 0))
    let (t, a) = walk(root, rootInfo, raw: 0, level: 0, parentLabel: nil, inheritedClip: clip, table: nil)
    entries[0].total = t; entries[0].actionable = a
    var out = "", refs = 0, marks: [(ref: String, frame: CGRect)] = [], left = 0, truncated = flags.stopped
    let listedEntries = entries.enumerated().filter { $0.offset == 0 || $0.element.total > 0 }.map(\.element)
    if listedEntries.count == 1, !flags.stopped, (1...compactSkeleton).contains(t) { return nil }
    for en in listedEntries {
      if left > 0 { left += 1; continue }
      let r = ref(en.element, en.info)
      let info = en.info, level = en.level, counts = (en.total, en.actionable), window = options.windowFrame
      let away = en.away
      func write(_ text: LineText) -> Line { line(r, info, indent: level, window: window, counts: counts, text: text, offscreen: away) }
      // As in `render`: the released helper's line, with the value of the container a ref read asked for whole
      // within the bytes, and its label cut where they end only when the line has no room otherwise.
      let requested = options.includeRoot && level == 0
      var text = LineText(room: requested ? maxBytes : .max, requested: requested)
      if requested { text.value = .bytes(.max) }
      var l = write(text)
      if requested, l.text.utf8.count > maxBytes {
        text.label = .bytes(.max)
        l = write(text)
      }
      if l.label?.byRoom == true || l.value?.byRoom == true { truncated = true }
      if options.includeRoot && l.text.utf8.count > maxBytes { left = 1; truncated = true; continue }
      if out.utf8.count + l.text.utf8.count + 80 > maxBytes, out.utf8.count > 0 { left = 1; truncated = true; continue }
      if l.cuts > 0 {
        cuts.append(CutLine(start: out.utf8.count, length: l.text.utf8.count, text: text, label: l.label, value: l.value,
                            freeLabel: requested, write: write))
      }
      out += l.text; refs += 1
      if let f = info.frame, !(away && f.isEmpty) { marks.append((r, f)) }
    }
    let body = out
    if left > 0 { out += "… \(left) more container\(left == 1 ? "" : "s"); read one by ref or raise maxBytes\n" }
    if flags.timedOut { out += "… counts are partial: the walk stopped at the time budget\n" }
    else if flags.stopped { out += "… counts are partial: the walk stopped at the \(maxNodes)-element limit\n" }
    if flags.incompleteRows { truncated = true; out += "… counts are partial: row coverage unknown\n" }
    let unanswered = source.unanswered - unansweredBefore
    if unanswered > 0 { truncated = true; out += "… counts are partial: \(unanswered) element\(unanswered == 1 ? "" : "s") did not answer\n" }
    if options.includeRoot && out.utf8.count > maxBytes { out = body; truncated = true }
    let outside = outsideNote(flags.outside, searched: false)
    if flags.outside > 0, !options.includeRoot || out.utf8.count + outside.utf8.count <= maxBytes { out += outside }
    return Result(text: out, refs: refs, truncated: truncated, visited: visited, uniqueRef: nil, marks: marks, timedOut: flags.timedOut,
                  offscreen: flags.outside, unanswered: unanswered)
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

  /// The most bytes of a label and of a value in the `element` of a search's only match. A search asked for a line,
  /// so what comes beside it stays small: 512 bytes, the smallest limit a window read takes, hold a dialog's message
  /// or a path. A longer text says how much of it is left, and a read of the element by ref has it within `maxBytes`.
  public static let soleElementBytes = 512

  /// The most bytes of each text in a read's `element`: the read's own limit for the element a ref names, and
  /// `soleElementBytes` at most for the only match of a search.
  public static func elementBytes(maxBytes: Int, sole: Bool) -> Int { sole ? min(maxBytes, soleElementBytes) : maxBytes }

  /// One element's label, value and selected text for a read of that element, in a form a caller can compare: as the
  /// app has them, line breaks and quotes included, each whole up to `maxBytes`. A text that limit cut says how many
  /// of its UTF-8 bytes are left. A line of the tree cannot give this: it is one line, inside double quotes.
  /// A password field (`secure`) gives its label only, whatever else was handed in: no value, no selection, and no
  /// count that would tell how long either is.
  public static func elementText(label: String, value: String?, selectedText: String? = nil, secure: Bool = false, maxBytes: Int) -> JSON {
    let shownLabel = bounded(label, bytes: maxBytes)
    var j: JSON = ["label": shownLabel]
    if shownLabel.utf8.count < label.utf8.count { j["labelLeft"] = label.utf8.count - shownLabel.utf8.count }
    if secure {
      j["secure"] = true
      return j
    }
    if let value {
      let shown = bounded(value, bytes: maxBytes)
      let left = value.utf8.count - shown.utf8.count
      j["value"] = shown
      j["valueTruncated"] = left > 0
      if left > 0 { j["valueLeft"] = left }
    }
    if let selectedText, !selectedText.isEmpty {
      let shown = bounded(selectedText, bytes: maxBytes)
      let left = selectedText.utf8.count - shown.utf8.count
      j["selectedText"] = shown
      if left > 0 { j["selectedTextLeft"] = left }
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
  /// containing the point). First match wins: something pressable that is neither a container nor a page's canvas,
  /// a selectable row, then a text field to focus. Follows Peekaboo's BackgroundInputDriver (MIT, Peter Steinberger).
  public enum PointPick: Equatable { case press, showMenu, select, focus }
  static let containerRoles: Set<String> = ["AXApplication", "AXGroup", "AXLayoutArea", "AXRadioGroup", "AXScrollArea", "AXWebArea", "AXWindow"]
  /// Where the point is the message: a page's canvas (a spreadsheet grid, a drawing) is an AXImage, and a press on
  /// it carries no coordinates. A click by point on one goes as a pointer event at that point.
  static let canvasRoles: Set<String> = ["AXImage"]

  /// Whether an element is a page's canvas. An image of a page that names a source of its own (AXURL: an `<img>`
  /// in both browsers) is a picture with a click handler, and keeps its press. One that names none is drawn by the
  /// page: a canvas.
  public static func isCanvas(role: String, inPage: @autoclosure () -> Bool, listsURL: @autoclosure () -> Bool) -> Bool {
    canvasRoles.contains(role) && inPage() && !listsURL()
  }

  static let combinedRoles: Set<String> = ["AXStaticText", "AXHeading", "AXButton"]

  /// Whether an element outside a page stands for several controls drawn inside it, such as a SwiftUI stack combined
  /// into one element (`accessibilityElement(children: .combine)`). Its buttons are left only as named actions, with
  /// no frames, and its press is the first of them or nothing, whichever one the point is on. An ordinary button
  /// with a named action of its own reads the same and takes a pointer event as well. AppKit gives every toolbar
  /// button such actions ("Move next", "Remove from Toolbar"), so a button in a toolbar keeps its press.
  public static func isCombined(_ info: NodeInfo, inPage: @autoclosure () -> Bool, inToolbar: @autoclosure () -> Bool) -> Bool {
    combinedRoles.contains(info.role) && info.actions.contains("AXPress") && info.actions.contains { $0.hasPrefix("Name:") }
      && !inToolbar() && !inPage()
  }

  /// A right click picks an element only with `showMenu` (method ax): AXShowMenu opened a modal context menu that
  /// stole focus in TextEdit, while a window-targeted right-click event works in the background. `canvas` says
  /// whether a candidate is a page's canvas (isCanvas), which is never pressed for a point on it. `combined` says
  /// whether one stands for several controls (isCombined): the point says which, so nothing is picked there, not
  /// the row or the button around it either.
  public static func pick(_ candidates: [(info: NodeInfo, selectable: Bool, focusable: Bool)], right: Bool, showMenu: Bool = false,
                          canvas: (Int) -> Bool = { _ in false },
                          combined: (Int) -> Bool = { _ in false }) -> (index: Int, how: PointPick)? {
    if right, !showMenu { return nil }
    for (i, c) in candidates.enumerated() where c.info.enabled {
      if !right, combined(i) { return nil }
      if right, c.info.actions.contains("AXShowMenu") { return (i, .showMenu) }
      if !right, c.info.actions.contains("AXPress"), !containerRoles.contains(c.info.role),
         !canvas(i) { return (i, .press) }
    }
    if right { return nil }
    for (i, c) in candidates.enumerated() where c.info.enabled && c.info.role == "AXRow" && c.selectable { return (i, .select) }
    for (i, c) in candidates.enumerated() where c.focusable && (textRoles.contains(c.info.role) || c.info.subrole == "AXSearchField") {
      return (i, .focus)
    }
    return nil
  }
}
