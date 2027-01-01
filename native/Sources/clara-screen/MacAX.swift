// Accessibility: live elements, window lookup, tree reads, actions run detached with a timeout, Chromium enabling.
import AppKit
import ApplicationServices
import ScreenCore

/// An AXUIElement compared by CFEqual, so the same live element gets the same ref across reads.
struct El: Hashable {
  let e: AXUIElement
  static func == (a: El, b: El) -> Bool { CFEqual(a.e, b.e) }
  func hash(into h: inout Hasher) { h.combine(CFHash(e)) }
}

typealias AXGetWindowFn = @convention(c) (AXUIElement, UnsafeMutablePointer<CGWindowID>) -> AXError
private let axGetWindow: AXGetWindowFn? = {
  let h = dlopen("/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices", RTLD_LAZY)
  return dlsym(h, "_AXUIElementGetWindow").map { unsafeBitCast($0, to: AXGetWindowFn.self) }
}()

enum AX {
  static var available: Bool { axGetWindow != nil }

  static func attr(_ e: AXUIElement, _ a: String) -> AnyObject? {
    var v: AnyObject?
    return AXUIElementCopyAttributeValue(e, a as CFString, &v) == .success ? v : nil
  }
  static func settable(_ e: AXUIElement, _ a: String) -> Bool {
    var b: DarwinBoolean = false
    return AXUIElementIsAttributeSettable(e, a as CFString, &b) == .success && b.boolValue
  }
  /// Whether an element lists `a` among its attributes. A web view answers for attributes it does not list, so its
  /// false means something only when this is true.
  static func lists(_ e: AXUIElement, _ a: String) -> Bool {
    var names: CFArray?
    return AXUIElementCopyAttributeNames(e, &names) == .success && ((names as? [String])?.contains(a) ?? false)
  }
  /// As `lists`, with nil where the app did not answer in time: "it did not say" is not "it does not list it".
  static func listsRead(_ e: AXUIElement, _ a: String) -> Bool? {
    var names: CFArray?
    let err = AXUIElementCopyAttributeNames(e, &names)
    return listsAnswer(code: err.rawValue, names: names as? [String], a)
  }
  /// What a read of an element's attribute names says of `a`: nil where the read left the question open
  /// (`AXCode.unanswered`). Any other error is an answer, and the answer is no.
  static func listsAnswer(code: Int32, names: [String]?, _ a: String) -> Bool? {
    if AXCode.unanswered(code) { return nil }
    return code == AXCode.success && (names?.contains(a) ?? false)
  }
  /// How many values an array attribute holds, counted without fetching them; nil when the app does not say.
  static func count(_ e: AXUIElement, _ a: String) -> Int? {
    var n: CFIndex = 0
    return AXUIElementGetAttributeValueCount(e, a as CFString, &n) == .success ? n : nil
  }
  /// An element's children. When AXChildren fails, AXChildrenInNavigationOrder and then AXContents stand in; an
  /// element that is gone or hung is not asked twice. Follows vercel-labs/agent-desktop (Apache-2.0),
  /// tree/properties/element.rs.
  static func children(_ e: AXUIElement) -> [AXUIElement] { childrenRead(e).elements }

  /// As `children`, with whether the app answered. One too busy to say (cannotComplete) may have children all the
  /// same, so a tree walk marks its read incomplete instead of taking the element for an empty one.
  static func childrenRead(_ e: AXUIElement) -> (elements: [AXUIElement], answered: Bool) {
    var v: AnyObject?
    let err = AXUIElementCopyAttributeValue(e, kAXChildrenAttribute as CFString, &v)
    if err == .success { return (v as? [AXUIElement] ?? [], true) }
    if AXCode.unanswered(err.rawValue) { return ([], false) }
    if err == .invalidUIElement { return ([], true) }
    for a in ["AXChildrenInNavigationOrder", kAXContentsAttribute] {
      if let kids = attr(e, a) as? [AXUIElement] { return (kids, true) }
    }
    return ([], true)
  }

  /// The attribute a collection's children are read from, with how many it holds: AXColumns for a browser,
  /// otherwise AXChildren, AXChildrenInNavigationOrder, then AXContents. Follows vercel-labs/agent-desktop
  /// (Apache-2.0), tree/properties/element.rs and tree/query/child_read.rs.
  static func childSource(_ e: AXUIElement) -> (attribute: String, count: Int)? {
    let role = attr(e, kAXRoleAttribute) as? String
    let names = role == kAXBrowserRole ? [kAXColumnsAttribute, kAXChildrenAttribute]
      : [kAXChildrenAttribute, "AXChildrenInNavigationOrder", kAXContentsAttribute]
    for a in names {
      var n: CFIndex = 0
      let err = AXUIElementGetAttributeValueCount(e, a as CFString, &n)
      if err == .success { return (a, n) }
      if err == .invalidUIElement || err == .cannotComplete { return nil }
    }
    return nil
  }

  /// Up to `maxCount` of `attribute`'s values from `index`, read in pages of at most `AXTree.pageSize`. Nil when
  /// the first page fails; a later failure returns what was read.
  static func values(_ e: AXUIElement, _ attribute: String, from index: Int, maxCount: Int) -> [AXUIElement]? {
    var out: [AXUIElement] = []
    while out.count < maxCount {
      var page: CFArray?
      let want = min(AXTree.pageSize, maxCount - out.count)
      guard AXUIElementCopyAttributeValues(e, attribute as CFString, index + out.count, want, &page) == .success,
            let got = page as? [AXUIElement] else { return out.isEmpty ? nil : out }
      out += got
      if got.count < want { break }
    }
    return out
  }

  /// A table's or outline's on-screen rows, with its header first, when their AXIndex values run contiguously;
  /// nil otherwise, so the caller pages through AXChildren instead. Follows vercel-labs/agent-desktop (Apache-2.0),
  /// tree/query/visible_rows.rs.
  static func visibleRows(_ e: AXUIElement) -> AXRowPage<El>? {
    let role = attr(e, kAXRoleAttribute) as? String
    guard role == kAXTableRole || role == kAXOutlineRole,
          let rows = attr(e, kAXVisibleRowsAttribute) as? [AXUIElement], let first = rows.first, let last = rows.last,
          let i0 = (attr(first, kAXIndexAttribute) as? NSNumber)?.intValue,
          let i1 = (attr(last, kAXIndexAttribute) as? NSNumber)?.intValue,
          i0 >= 0, i1 >= i0, i1 - i0 == rows.count - 1 else { return nil }
    // AXChildren can include columns even on a headerless table. Count AXRows without fetching them.
    var count: CFIndex = 0
    let result = AXUIElementGetAttributeValueCount(e, kAXRowsAttribute as CFString, &count)
    var headerValue: AnyObject?
    let status = AXUIElementCopyAttributeValue(e, kAXHeaderAttribute as CFString, &headerValue)
    let header = element(headerValue).map(El.init)
    let headerKnown = header != nil || status == .noValue || status == .attributeUnsupported
    return AXRowPage(rows: rows.map(El.init), header: header, firstIndex: i0,
                     total: result == .success ? count : nil, headerKnown: headerKnown)
  }
  static func actions(_ e: AXUIElement) -> [String] {
    var a: CFArray?
    return AXUIElementCopyActionNames(e, &a) == .success ? (a as? [String] ?? []) : []
  }
  static func windowID(_ e: AXUIElement) -> UInt32? {
    var id: CGWindowID = 0
    guard let axGetWindow, axGetWindow(e, &id) == .success, id != 0 else { return nil }
    return id
  }
  static func element(_ v: AnyObject?) -> AXUIElement? {
    guard let v, CFGetTypeID(v) == AXUIElementGetTypeID() else { return nil }
    return (v as! AXUIElement)
  }

  /// Roles and subroles of what opens over a window and belongs to it.
  private static let ownedOverlays = AXTree.dialogRoles.union(["AXPopover"])

  /// The window number of `e`, walking out through any attached sheet, popover, dialog or alert to the top-level
  /// window that owns it: first through its AXWindow attribute, then up its parents to a window or sheet. A focused
  /// popover then resolves to its owner rather than counting as another key window.
  /// Follows vercel-labs/agent-desktop (Apache-2.0), system/window/window_ax_state.rs.
  static func owningWindowID(_ e: AXUIElement) -> UInt32? {
    var cur = e
    for _ in 0..<8 {
      let role = attr(cur, kAXRoleAttribute) as? String ?? ""
      let subrole = attr(cur, kAXSubroleAttribute) as? String ?? ""
      guard ownedOverlays.contains(role) || ownedOverlays.contains(subrole) else { break }
      if let w = element(attr(cur, kAXWindowAttribute)), !CFEqual(w, cur) { cur = w; continue }
      var p = element(attr(cur, kAXParentAttribute)), owner: AXUIElement?
      for _ in 0..<8 {
        guard let el = p else { break }
        let pRole = attr(el, kAXRoleAttribute) as? String
        if pRole == kAXWindowRole || pRole == kAXSheetRole { owner = el; break }
        if pRole == kAXApplicationRole { break }
        p = element(attr(el, kAXParentAttribute))
      }
      guard let owner else { break }
      cur = owner
    }
    return windowID(cur) ?? windowID(e)
  }
  static func frame(_ e: AXUIElement) -> CGRect? { frame(attr(e, kAXPositionAttribute), attr(e, kAXSizeAttribute)) }
  static func string(_ v: AnyObject?) -> String? {
    if let s = v as? String { return s }
    if let n = v as? NSNumber { return n.stringValue }
    return nil
  }

  /// The attributes a tree read needs, fetched in one round trip. AXValue is not among them: it is read after, and
  /// only when the role is not a password field's, so a secure field is never asked for its value. The last six are
  /// the element's state, for the words its line carries (`AXTree.stateMarks`).
  /// Follows vercel-labs/agent-desktop (Apache-2.0), node_attribute_names.rs and ax_ipc.rs.
  private static let infoAttrList = [kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute, kAXDescriptionAttribute,
                                     "AXPlaceholderValue", kAXHelpAttribute, kAXEnabledAttribute, kAXFocusedAttribute,
                                     kAXPositionAttribute, kAXSizeAttribute, kAXMenuItemCmdCharAttribute,
                                     kAXMenuItemCmdVirtualKeyAttribute, kAXMenuItemCmdModifiersAttribute,
                                     kAXTitleUIElementAttribute,
                                     kAXSelectedAttribute, "AXDisclosing", kAXExpandedAttribute, "AXDisclosureLevel",
                                     "AXMenuItemMarkChar", "AXIsApplicationRunning"]
  private static let infoAttrs = infoAttrList as CFArray

  /// The AXError a batched read put in place of a value, or nil for a real value.
  static func errorIn(_ v: AnyObject?) -> AXError? {
    guard let v, CFGetTypeID(v) == AXValueGetTypeID(), AXValueGetType(v as! AXValue) == .axError else { return nil }
    var err = AXError.success
    AXValueGetValue(v as! AXValue, .axError, &err)
    return err
  }

  enum ReadError: Error { case gone, denied, unresponsive }

  /// Fetches `attrs` in one round trip, distinguishing a vanished element (`gone`), revoked Accessibility (`denied`)
  /// and a hung app (`unresponsive`). Single-attribute reads stand in only when the app rejects the batch call itself
  /// (illegalArgument, notImplemented, failure): after a timeout they would each wait the full messaging timeout,
  /// about 26 s a node. A cannotComplete that came back fast is retried twice; a slow one means a hung app and is not.
  /// Follows vercel-labs/agent-desktop (Apache-2.0), tree/properties/node_attribute_fetch.rs and tree/read_recovery.rs.
  private static func copyAttributesResult(_ e: AXUIElement, _ names: [String], _ cfNames: CFArray) -> Result<[AnyObject?], ReadError> {
    var out: CFArray?
    var err = AXError.success
    for attempt in 0...2 {
      out = nil
      let start = DispatchTime.now().uptimeNanoseconds
      err = AXUIElementCopyMultipleAttributeValues(e, cfNames, [], &out)
      guard err == .cannotComplete else { break }
      let fast = DispatchTime.now().uptimeNanoseconds - start < 250_000_000
      if !fast || attempt == 2 { return .failure(.unresponsive) }
    }
    if err == .apiDisabled { return .failure(.denied) }
    if err == .invalidUIElement { return .failure(.gone) }
    if err == .success, let raw = out as? [AnyObject], raw.count == names.count {
      if let first = raw.first {
        if errorIn(first) == .invalidUIElement { return .failure(.gone) }
        if errorIn(first) == .apiDisabled { return .failure(.denied) }
      }
      return .success(raw.map { errorIn($0) == nil ? $0 : nil })
    }
    guard err == .success || err == .illegalArgument || err == .notImplemented || err == .failure else { return .failure(.unresponsive) }
    var role: AnyObject?
    let roleErr = AXUIElementCopyAttributeValue(e, kAXRoleAttribute as CFString, &role)
    if roleErr == .apiDisabled { return .failure(.denied) }
    if roleErr == .invalidUIElement { return .failure(.gone) }
    return .success(names.enumerated().map { i, name in i == 0 ? role : attr(e, name) })
  }

  private static func copyAttributes(_ e: AXUIElement, _ names: [String], _ cfNames: CFArray) -> [AnyObject?]? {
    try? copyAttributesResult(e, names, cfNames).get()
  }

  static func infoResult(_ e: AXUIElement) -> Result<NodeInfo, ReadError> {
    switch copyAttributesResult(e, infoAttrList, infoAttrs) {
    case .failure(let err): return .failure(err)
    case .success(let v):
      func at(_ i: Int) -> AnyObject? { i < v.count ? v[i] : nil }
      let r = at(0) as? String ?? "AXUnknown"
      let subrole = at(1) as? String ?? ""
      let labels = [at(2), at(3), at(4), at(5)].map { $0 as? String }
      let secure = NodeInfo.isSecure(role: r, subrole: subrole)
      // The value is read when it is shown, or names an element with no label (a static text's string). Help never
      // names one, so it does not count.
      let needValue = !secure && (AXTree.valueRoles.contains(r) || !labels.prefix(3).contains { !($0 ?? "").isEmpty })
      let titleElement = element(at(13))
      var (label, value) = AXTree.labelAndValue(role: r, subrole: subrole, labels: labels, value: needValue ? value(e, role: r, secure: secure) : nil,
                                                childText: { childText(e) }) {
        // AXTitleUIElement came in the batch: only an element that has one costs a read.
        guard let titleElement else { return nil }
        return attr(titleElement, kAXValueAttribute) as? String ?? attr(titleElement, kAXTitleAttribute) as? String
      }
      // A status item that says nothing of itself (Docker's, Ollama's) is at least its app's.
      if label.isEmpty, r == kAXMenuBarItemRole {
        var pid: pid_t = 0
        if AXUIElementGetPid(e, &pid) == .success, let name = Windows.app(pid)?.localizedName { label = name }
      }
      var shortcut: MenuShortcut?
      if r == kAXMenuItemRole {
        let char = at(10) as? String, vk = (at(11) as? NSNumber)?.intValue
        if !(char ?? "").isEmpty || vk != nil { shortcut = MenuShortcut(char: char, virtualKey: vk, modifiers: (at(12) as? NSNumber)?.intValue ?? 0) }
      }
      // State came in the same round trip. One thing it cannot say: whether a row that answered "not expanded" can
      // open, since a web view answers false for a row that cannot too. That is a request of its own (the row's
      // attribute names), and it is not made here, where every act and every lookup reads elements: the row is
      // noted, and the read that shows its line asks (`LiveAX.canOpen`).
      let expansion = AXTree.expansionRead(role: r, disclosing: at(15) as? Bool, expanded: at(16) as? Bool)
      return .success(NodeInfo(role: r, subrole: subrole, label: label, value: value, actions: actions(e), frame: frame(at(8), at(9)),
                               enabled: (at(6) as? Bool) ?? true, focused: (at(7) as? Bool) ?? false, shortcut: shortcut,
                               selected: at(14) as? Bool, expanded: expansion.expanded, level: (at(17) as? NSNumber)?.intValue,
                               mark: at(18) as? String, running: (at(19) as? Bool) ?? false, mayBeCollapsed: expansion.mayBeCollapsed))
    }
  }

  static func info(_ e: AXUIElement) -> NodeInfo? { try? infoResult(e).get() }

  private static let boxAttrList = [kAXRoleAttribute, kAXPositionAttribute, kAXSizeAttribute]
  private static let boxAttrs = boxAttrList as CFArray
  /// An element's role and frame in one round trip, for a walk up its parents.
  static func box(_ e: AXUIElement) -> (role: String, frame: CGRect?)? {
    guard let v = copyAttributes(e, boxAttrList, boxAttrs), v.count == boxAttrList.count else { return nil }
    return (v[0] as? String ?? "AXUnknown", frame(v[1], v[2]))
  }

  private static let glanceList = [kAXRoleAttribute, kAXTitleAttribute, kAXDescriptionAttribute, kAXChildrenAttribute]
  private static let glanceAttrs = glanceList as CFArray
  /// Role, name and children in one round trip, for a look through a whole page: `info` costs several. The name is
  /// the title, else the description, else a static text's own string. No other element is asked for its value, so
  /// a field's text (a password field's above all) is never read here.
  static func glance(_ e: AXUIElement) -> (role: String, name: String, children: [AXUIElement])? {
    guard let v = copyAttributes(e, glanceList, glanceAttrs) else { return nil }
    let role = v[0] as? String ?? "AXUnknown"
    var name = [v[1], v[2]].compactMap { $0 as? String }.first { !$0.isEmpty } ?? ""
    if name.isEmpty, role == kAXStaticTextRole { name = attr(e, kAXValueAttribute) as? String ?? "" }
    return (role, name, v[3] as? [AXUIElement] ?? [])
  }

  /// The elements a control points at as its own: what aria-controls and aria-owns name in a page, a combo box's
  /// list among them. At most 8.
  static func linked(_ e: AXUIElement) -> [AXUIElement] {
    var out: [AXUIElement] = []
    for a in [kAXLinkedUIElementsAttribute, "AXOwns"] {
      for l in attr(e, a) as? [AXUIElement] ?? [] where out.count < 8 && !out.contains(where: { CFEqual($0, l) }) { out.append(l) }
    }
    return out
  }

  /// Sample rows, their first cells and the text nodes inside those cells. Ask for
  /// values separately so neither a secure field nor its children are ever read.
  static func sortSample(_ rows: [AXUIElement]) -> [[String]]? {
    let names = [kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute]
    let attrs = names as CFArray
    let deadline = DispatchTime.now() + 0.15
    func sample(_ item: AXUIElement, depth: Int) throws -> [String] {
      guard DispatchTime.now() < deadline else { throw ReadError.unresponsive }
      let v = try copyAttributesResult(item, names, attrs).get()
      guard let role = v[0] as? String, !NodeInfo.isSecure(role: role, subrole: v[1] as? String ?? "") else { return [] }
      let text = [v[2] as? String, value(item, role: role, secure: false)]
      var parts = text.compactMap { $0 }.map { String($0.prefix(128)) }
      if depth < 2, let children = values(item, kAXChildrenAttribute, from: 0, maxCount: depth == 0 ? 3 : 2) {
        for child in children { parts += try sample(child, depth: depth + 1) }
      }
      return parts
    }
    return try? rows.prefix(4).map { try sample($0, depth: 0) }
  }

  /// The static text inside a control, for naming one that names itself nowhere else: its own children and theirs,
  /// a dozen elements at most, joined in order.
  static func childText(_ e: AXUIElement) -> String? {
    var parts: [String] = [], seen = 0
    func walk(_ el: AXUIElement, _ depth: Int) {
      for c in children(el).prefix(8) {
        guard seen < 12, parts.count < 3 else { return }
        seen += 1
        let role = attr(c, kAXRoleAttribute) as? String
        if role == kAXStaticTextRole {
          if let t = (attr(c, kAXValueAttribute) as? String) ?? (attr(c, kAXTitleAttribute) as? String), !t.isEmpty { parts.append(t) }
        } else if depth < 2, role == kAXGroupRole || role == kAXCellRole || role == "AXGenericElement" || role == kAXUnknownRole {
          walk(c, depth + 1)
        }
      }
    }
    walk(e, 1)
    return parts.isEmpty ? nil : parts.joined(separator: " ")
  }

  static func frame(_ pv: AnyObject?, _ sv: AnyObject?) -> CGRect? {
    guard let pv, let sv, CFGetTypeID(pv) == AXValueGetTypeID(), CFGetTypeID(sv) == AXValueGetTypeID() else { return nil }
    var p = CGPoint.zero, s = CGSize.zero
    guard AXValueGetValue(pv as! AXValue, .cgPoint, &p), AXValueGetValue(sv as! AXValue, .cgSize, &s) else { return nil }
    return CGRect(origin: p, size: s)
  }

  /// An element's AXValue as text, never read for a secure field. An empty text field that answers noValue
  /// (-25212) with no characters is "", so it still lists and its typing readback still runs.
  /// Follows vercel-labs/agent-desktop (Apache-2.0), tree/properties/empty_text.rs.
  static func value(_ e: AXUIElement, role: String, secure: Bool) -> String? {
    guard !secure else { return nil }
    var v: AnyObject?
    let err = AXUIElementCopyAttributeValue(e, kAXValueAttribute as CFString, &v)
    if err == .success { return string(v) }
    if err == .noValue, AXTree.textRoles.contains(role), (attr(e, kAXNumberOfCharactersAttribute) as? NSNumber)?.intValue == 0 {
      return ""
    }
    return nil
  }

  static func isSecure(_ e: AXUIElement) -> Bool {
    NodeInfo.isSecure(role: attr(e, kAXRoleAttribute) as? String ?? "", subrole: attr(e, kAXSubroleAttribute) as? String ?? "")
  }

  private static let stateAttrList = [kAXRoleAttribute, kAXSubroleAttribute, kAXSelectedAttribute, "AXDisclosing", kAXExpandedAttribute,
                                      kAXFocusedAttribute, kAXEnabledAttribute]
  private static let stateAttrs = stateAttrList as CFArray

  /// The light state an action is checked against. A secure field's value is never read.
  /// Every element has a role. One whose role does not read here did not answer, and it has no state: a state made
  /// without the role would say that a field which was not looked at is no password field.
  static func state(_ e: AXUIElement) -> AXState? {
    guard let v = copyAttributes(e, stateAttrList, stateAttrs), v.count == stateAttrList.count else { return nil }
    guard let role = v[0] as? String else { return nil }
    let subrole = v[1] as? String ?? ""
    let secure = NodeInfo.isSecure(role: role, subrole: subrole)
    let value = value(e, role: role, secure: secure)
    var expanded = AXState.open(disclosing: v[3] as? Bool, expanded: v[4] as? Bool)
    if expanded == nil, role == "AXDisclosureTriangle", let value { expanded = value != "0" }
    return AXState(value: value, selected: v[2] as? Bool, expanded: expanded, focused: v[5] as? Bool, enabled: v[6] as? Bool, secure: secure)
  }

  /// The menu the app has open for `window` (a context menu or pop-up button's menu). Checks app-level menus,
  /// keyboard-focus ancestors, and the target window's own AX tree (AppKit attaches context menus to views like
  /// AXTextArea with a 0×0 AXMenu frame while its AXMenuItem children carry on-screen frames). Scoped to the leased
  /// window so an agent leasing one window never sees or cancels a menu open in another.
  static func openMenu(window: WindowInfo, root: AXUIElement? = nil) -> AXUIElement? {
    let a = app(window.pid)
    let windowFocused = isFocusedWindow(window, app: a)
    func shown(_ m: AXUIElement, checkWindow: Bool) -> Bool { menuShown(m, window: window, windowFocused: windowFocused, checkWindow: checkWindow) }
    for c in children(a) where shown(c, checkWindow: true) { return c }
    // Focus inside an open menu: its nearest menu.
    var el = focusedElement(pid: window.pid)
    for _ in 0..<6 {
      guard let e = el else { break }
      let role = attr(e, kAXRoleAttribute) as? String
      if role == kAXMenuRole, shown(e, checkWindow: true) { return e }
      guard role == kAXMenuItemRole || role == kAXMenuRole, let p = attr(e, kAXParentAttribute), CFGetTypeID(p) == AXUIElementGetTypeID() else { break }
      el = (p as! AXUIElement)
    }
    // AppKit context menu inside the window's own AX tree (e.g. under AXTextArea).
    if let win = root ?? AX.window(window) {
      var queue: [(AXUIElement, Int)] = [(win, 0)]
      var visited = 0
      while !queue.isEmpty, visited < 120 {
        let (e, d) = queue.removeFirst(); visited += 1
        let r = attr(e, kAXRoleAttribute) as? String ?? ""
        if r == kAXMenuRole {
          if shown(e, checkWindow: false) { return e }
          continue
        }
        if r == "AXWebArea" || d >= 6 { continue }
        for c in children(e) { queue.append((c, d + 1)) }
      }
    }
    return nil
  }

  /// Whether `window` is its app's focused window, or the window a focused sheet or popover belongs to.
  static func isFocusedWindow(_ window: WindowInfo, app a: AXUIElement) -> Bool {
    guard let el = element(attr(a, kAXFocusedWindowAttribute)) else { return false }
    return windowID(el) == window.id || owningWindowID(el) == window.id
  }

  /// Whether `m` is a menu on screen, over `window` when `checkWindow` (or anywhere when the window is focused).
  /// A menu's own frame decides, else its first items': AppKit context menus can report 0×0 on AXMenu itself.
  /// Menus are never clipped by AXTopLevelUIElement, which for a menu is the 29 pt menu bar.
  static func menuShown(_ m: AXUIElement, window: WindowInfo, windowFocused: Bool, checkWindow: Bool) -> Bool {
    guard attr(m, kAXRoleAttribute) as? String == kAXMenuRole else { return false }
    if (attr(m, "AXVisible") as? Bool) == false || (attr(m, "AXHidden") as? Bool) == true { return false }
    let reach = window.frame.insetBy(dx: -8, dy: -8)
    if let f = frame(attr(m, kAXPositionAttribute), attr(m, kAXSizeAttribute)), f.width > 0, f.height > 0 {
      return !checkWindow || windowFocused || f.intersects(reach)
    }
    for child in children(m).prefix(6) {
      if let cf = frame(attr(child, kAXPositionAttribute), attr(child, kAXSizeAttribute)), cf.width > 0, cf.height > 0 {
        return !checkWindow || windowFocused || cf.intersects(reach)
      }
    }
    return false
  }

  private static let dialogFree: Set<String> = [kAXToolbarRole, kAXTableRole, kAXOutlineRole, kAXListRole, kAXBrowserRole, kAXGridRole, "AXCollection"]

  /// What is open over `window` and belongs to it alone: attached sheets, dialogs and alerts the window owns, popovers
  /// in its tree, and its open menu. An app window counts only when its own id or the id of the window its sheet
  /// chain hangs from is `window.id`; a popover or sheet counts when it is found inside this window's own tree, or
  /// that same id check passes. Another window's sheet, or a free-standing alert of the same app, is never listed.
  /// `found` is told each one as it is found, and ends the read by answering true. A read with it leaves out what is
  /// inside lists, tables and toolbars, which hold most of a large window and no dialog.
  static func openSurfaces(window: WindowInfo, root knownRoot: AXUIElement? = nil, sheetDeadline: DispatchTime? = nil,
                           searchInsideSheets: Bool = false, found: ((AXUIElement) -> Bool)? = nil) -> [AXUIElement] {
    guard let root = knownRoot ?? AX.window(window) else { return sheetDeadline == nil ? openMenu(window: window).map { [$0] } ?? [] : [] }
    if let sheetDeadline, DispatchTime.now() >= sheetDeadline { return [] }
    var out: [AXUIElement] = []
    var seen: Set<El> = [El(e: root)]
    var ended = false
    func add(_ e: AXUIElement) {
      guard !ended, seen.insert(El(e: e)).inserted else { return }
      out.append(e)
      if let found, found(e) { ended = true }
    }
    func surfaceInfo(_ e: AXUIElement) -> (role: String, subrole: String) {
      (attr(e, kAXRoleAttribute) as? String ?? "", attr(e, kAXSubroleAttribute) as? String ?? "")
    }
    func isOverlay(_ e: AXUIElement) -> Bool {
      let (r, s) = surfaceInfo(e)
      return ownedOverlays.contains(r) || ownedOverlays.contains(s)
    }
    func owned(_ e: AXUIElement) -> Bool {
      if CFEqual(e, root) { return false }
      return owningWindowID(e) == window.id
    }
    // Sheets the window reports, and sheet or dialog windows of the app whose owner is this window.
    for s in attr(root, "AXSheets") as? [AXUIElement] ?? [] where owned(s) { add(s) }
    for w in attr(app(window.pid), kAXWindowsAttribute) as? [AXUIElement] ?? [] where isOverlay(w) && owned(w) { add(w) }
    // Sheets, dialogs and popovers inside the window's own tree, a few levels deep and outside web content.
    var queue: [(AXUIElement, Int)] = [(root, 0)]
    var visited = 0
    while !ended, !queue.isEmpty, visited < 200 {
      if let sheetDeadline, DispatchTime.now() >= sheetDeadline { return [] }
      let (e, d) = queue.removeFirst(); visited += 1
      if !CFEqual(e, root), isOverlay(e) {
        let wid = windowID(e)
        // An overlay in this tree is this window's unless it reports a window that belongs to someone else.
        if wid == nil || wid == window.id || owningWindowID(e) == window.id || surfaceInfo(e).role == "AXPopover" { add(e) }
        // A SwiftUI popover can be nested under its presenting sheet. Stay
        // within the same depth, node and time limits during a parent lookup.
        guard searchInsideSheets, seen.contains(El(e: e)), surfaceInfo(e).role == kAXSheetRole else { continue }
      }
      let r = surfaceInfo(e).role
      if r == "AXWebArea" || r == kAXMenuRole || d >= 6 || (found != nil && dialogFree.contains(r)) { continue }
      let room = 200 - visited - queue.count
      guard room > 0 else { continue }
      if !searchInsideSheets {
        for c in children(e).prefix(room) { queue.append((c, d + 1)) }
      } else if let src = childSource(e) {
        for c in values(e, src.attribute, from: 0, maxCount: min(room, src.count)) ?? [] { queue.append((c, d + 1)) }
      }
    }
    if sheetDeadline != nil { return out }
    if let m = openMenu(window: window, root: root) { add(m) }
    // Menus the app lists in AXMenus, and a menu-bar menu: the AXMenu under a selected AXMenuBarItem, counted only
    // for the app's focused window. Follows vercel-labs/agent-desktop (Apache-2.0), tree/app_menu.rs.
    let a = app(window.pid)
    let focused = isFocusedWindow(window, app: a)
    for m in attr(a, "AXMenus") as? [AXUIElement] ?? []
    where menuShown(m, window: window, windowFocused: focused, checkWindow: true) { add(m) }
    if focused, let bar = menuBar(pid: window.pid) {
      for item in children(bar) where (attr(item, kAXSelectedAttribute) as? Bool) == true {
        for m in children(item) where menuShown(m, window: window, windowFocused: true, checkWindow: false) { add(m) }
      }
    }
    return out
  }

  private static let placeAttrList = [kAXRoleAttribute, kAXSubroleAttribute, kAXPositionAttribute, kAXSizeAttribute]
  private static let placeAttrs = placeAttrList as CFArray

  /// Where a read that starts at `root` is shown: the viewport its elements are clipped to (the window's frame, or
  /// that of the popover the root is in: `AXTree.scopedClip`) and the root's parents, nearest first, for the test of
  /// what is in view (`AXTree.inView`). One walk up serves both, at two round trips a level: a parent, then its
  /// role, subrole and frame together. It ends at the window, or at what else the root is shown in. A popover that
  /// is not this window's gives no frame, so it is no viewport for either.
  static func placed(_ root: AXUIElement, window: WindowInfo, deadline: Date?) -> (viewport: CGRect, above: [AXTree.Above]) {
    typealias Read = (role: String, subrole: String, frame: CGRect?)
    var up: [(e: El, read: Read?)] = []   // read is nil for a parent that did not answer
    var current = root
    var seen: Set<El> = [El(e: root)]
    for _ in 0..<64 {
      if let deadline, Date() >= deadline { break }
      guard let p = element(attr(current, kAXParentAttribute)), seen.insert(El(e: p)).inserted else { break }
      current = p
      guard let v = copyAttributes(p, placeAttrList, placeAttrs), v.count == placeAttrList.count else { up.append((El(e: p), nil)); continue }
      let role = v[0] as? String ?? "", subrole = v[1] as? String ?? ""
      up.append((El(e: p), (role, subrole, frame(v[2], v[3]))))
      if role == "AXWindow" || role == "AXApplication" || AXTree.isSurface(NodeInfo(role: role, subrole: subrole)) { break }
    }
    let at = Dictionary(up.enumerated().map { ($1.e, $0) }, uniquingKeysWith: { first, _ in first })
    var owned: [El: Bool] = [:]
    func belongs(_ p: El) -> Bool {
      if let known = owned[p] { return known }
      let mine = windowID(p.e) == window.id || owningWindowID(p.e) == window.id
      owned[p] = mine
      return mine
    }
    let start = El(e: root)
    let viewport = AXTree.scopedClip(root: start, window: window, parent: { p in
      let next = p == start ? 0 : (at[p].map { $0 + 1 } ?? up.count)
      return next < up.count ? up[next].e : nil
    }, role: { p in at[p].flatMap { up[$0].read }.map { ($0.role, $0.subrole) } },
       frame: { p in at[p].flatMap { up[$0].read }?.frame }, belongs: belongs)
    let above = up.map { parent -> AXTree.Above in
      guard let read = parent.read else { return AXTree.Above(role: nil, frame: nil) }
      guard read.role == "AXPopover" || read.subrole == "AXPopover" else { return AXTree.Above(role: read.role, frame: read.frame) }
      return AXTree.Above(role: "AXPopover", frame: belongs(parent.e) ? read.frame : nil)
    }
    return (viewport, above)
  }

  private static let sheetLookup = SheetParentLookup()

  /// Look only in the owning process, using the same sheet discovery as the suggested parent read.
  static func sheetParent(of w: WindowInfo, popoverOnly: Bool = false) -> UInt32? {
    guard !w.systemChrome else { return nil }
    let displays = Windows.displayFrames()
    let siblings = Windows.raw([.optionOnScreenOnly, .excludeDesktopElements]).compactMap { r -> WindowInfo? in
      guard r.pid == w.pid, r.id != w.id, r.alpha > 0, Windows.isAppWindow(r, displays: displays) else { return nil }
      return WindowInfo(id: r.id, pid: r.pid, bundle: w.bundle, app: r.app, title: r.title, frame: r.frame)
    }
    return sheetLookup.parent(of: w, among: siblings) { candidate, deadline in
      var frames: [CGRect?] = []
      // The ordinary lookup already redirects a sheet. Save its time budget
      // for sibling windows. A filtered miss requires explicit popover evidence.
      for surface in openSurfaces(window: candidate, sheetDeadline: deadline, searchInsideSheets: popoverOnly) {
        guard DispatchTime.now() < deadline else { break }
        let role = attr(surface, kAXRoleAttribute) as? String
        if role == kAXSheetRole, !popoverOnly { frames.append(frame(surface)) }
        // A child number and its AX owner provide the link. Overlap alone is
        // never evidence that a popover belongs to the requested window.
        if role == "AXPopover" || attr(surface, kAXSubroleAttribute) as? String == "AXPopover",
           windowID(surface) == w.id, owningWindowID(surface) == candidate.id { return [w.frame] }
      }
      return frames
    }
  }

  /// A menu item's key equivalent, or nil when it has none.
  static func shortcut(_ e: AXUIElement) -> MenuShortcut? {
    let char = attr(e, kAXMenuItemCmdCharAttribute) as? String
    let vk = (attr(e, kAXMenuItemCmdVirtualKeyAttribute) as? NSNumber)?.intValue
    guard !(char ?? "").isEmpty || vk != nil else { return nil }
    return MenuShortcut(char: char, virtualKey: vk, modifiers: (attr(e, kAXMenuItemCmdModifiersAttribute) as? NSNumber)?.intValue ?? 0)
  }

  /// The app's menu bar element.
  static func menuBar(pid: pid_t) -> AXUIElement? {
    guard let m = attr(app(pid), kAXMenuBarAttribute), CFGetTypeID(m) == AXUIElementGetTypeID() else { return nil }
    return (m as! AXUIElement)
  }

  /// The first item of the bar the app names as its menu bar (AXMenuBar), where macOS puts the Apple menu, and
  /// whether the app answered. A status item hangs from the app's other bar (AXExtrasMenuBar), which is not asked
  /// for its items: an app that names that bar as its menu bar too has no Apple menu in it, and no first item
  /// here. An app too busy to say (cannotComplete), for its bar or for the bar's items, may have a menu bar all the
  /// same: that is no answer, where an app that names no menu bar has given one.
  static func firstMenuBarItem(pid: pid_t) -> (item: AXUIElement?, answered: Bool) {
    let a = app(pid)
    var v: AnyObject?
    let err = AXUIElementCopyAttributeValue(a, kAXMenuBarAttribute as CFString, &v)
    if AXCode.unanswered(err.rawValue) { return (nil, false) }
    guard err == .success, let bar = v, CFGetTypeID(bar) == AXUIElementGetTypeID() else { return (nil, true) }
    if let extras = attr(a, "AXExtrasMenuBar"), CFEqual(extras, bar) { return (nil, true) }
    let items = childrenRead(bar as! AXUIElement)
    return (items.elements.first, items.answered)
  }

  /// The app's keyboard focus, for marking the one focused element: Open panels report AXFocused on dozens of cells.
  static func focusedElement(pid: pid_t) -> AXUIElement? {
    guard let f = attr(app(pid), kAXFocusedUIElementAttribute), CFGetTypeID(f) == AXUIElementGetTypeID() else { return nil }
    return (f as! AXUIElement)
  }

  /// Presses the menu item a key combination is the equivalent of; its path, or nil when no item was pressed: none
  /// matches, the menu bar was not read to the end (MenuShortcuts.search), or the item certainly refused the press.
  /// Only where the caller knows that no menu lists the combination can the keys go as events instead.
  ///
  /// The item that is pressed is the one this search found. `press` is asked between the two: the search of a slow
  /// menu bar takes seconds, and what the act asks before it sends anything is asked of the moment of the press.
  /// What it throws is thrown on, and nothing was pressed.
  static func triggerMenuShortcut(pid: pid_t, combo: Keys.Combo, matching path: String? = nil, before press: () throws -> Void) throws -> String? {
    guard let bar = menuBar(pid: pid), let hit = MenuShortcuts.find(root: El(e: bar), source: MenuAX(), combo: combo) else { return nil }
    if let path, path != hit.path { return nil }
    try press()
    let outcome = perform(hit.element.e, kAXPressAction, timeout: 2)
    if outcome.isDenied { return nil }
    switch outcome {
    case .ok, .stillRunning: return hit.path   // a command that opens a modal sheet can hold the press open
    // An uncertain press may have run the command: sending the keys as well could run it twice.
    case .failed: return hit.path
    case .unsupported: return nil
    }
  }

  /// Same as MenuAX, but marks items enabled so MenuShortcuts.find can check whether a shortcut exists at all
  /// before putting transient string data on the pasteboard (when the clipboard is empty or holds non-text data,
  /// AppKit/WebKit disables Edit > Paste until plain text is present).
  private struct AnyMenuAX: AXSource {
    let base = MenuAX()
    var unanswered: Int { base.unanswered }
    func info(_ e: El) -> NodeInfo { var n = base.info(e); n.enabled = true; return n }
    func children(_ e: El) -> [El] { base.children(e) }
  }

  /// Copies `text` to the general pasteboard, presses the app's Edit > Paste menu item, waits briefly for the app to
  /// read it, and restores the prior pasteboard contents if nothing else changed them. Never called for secure fields.
  ///
  /// `press` is asked with the text staged and the item found, right before the item is pressed: the menu bar is
  /// searched up to three times on the way there, and the text is staged behind whatever holds the pasteboard. What
  /// it throws is thrown on once the pasteboard is put back (heldPaste), and nothing was pasted.
  ///
  /// `landed` is asked once the item was pressed, with the text still on the pasteboard, which is put back when it
  /// answers (Clipboard.paste). It is given a look at the press: whether the app has answered it by the time that
  /// is asked. A caller with nothing to read answers false, and the app gets `Clipboard.readTime` as before.
  static func pasteText(_ text: String, pid: pid_t, restoration: (String) -> Void = { _ in }, before press: () throws -> Void,
                        landed: (_ answered: () -> Bool) -> Bool = { _ in false }) throws -> String? {
    guard let cmdV = (try? Keys.parseSequence("cmd+v"))?.first else { return nil }
    let pb = NSPasteboard.general
    // Reading the pasteboard to restore it must never show the user a privacy prompt: without Always Allow the paste
    // fallback is unsupported and the caller reports what it has. Follows vercel-labs/agent-desktop (Apache-2.0),
    // input/clipboard/clipboard_runtime.rs.
    // A board that another operation is holding is not free for a paste either: the caller reports what it has.
    if #available(macOS 15.4, *), Clipboard.onBoardIfFree({ pb.accessBehavior != .alwaysAllow }) != false { return nil }
    guard let bar = menuBar(pid: pid) else { return nil }
    var hit = MenuShortcuts.find(root: El(e: bar), source: MenuAX(), combo: cmdV)
    if hit == nil {
      // If the clipboard already has plain text, Edit > Paste is disabled for this target; do not touch the pasteboard.
      guard Clipboard.onBoardIfFree({ pb.types?.contains(.string) == true }) == false,
            MenuShortcuts.find(root: El(e: bar), source: AnyMenuAX(), combo: cmdV) != nil else { return nil }
    }
    // The look at the press that `landed` is given, kept from the press to the read that follows it.
    final class Pressed { var answered: (() -> Bool)? }
    let pressed = Pressed()
    return try heldPaste(text, on: pb, restoration: restoration, press: { staged in
      if hit == nil {
        hit = MenuShortcuts.find(root: El(e: bar), source: MenuAX(), combo: cmdV)
      }
      guard let target = hit else { return nil }
      pressed.answered = try pressStaged(staged, before: press) { performKept(target.element.e, kAXPressAction, timeout: 2) }
      return pressed.answered == nil ? nil : target.path
    }, shown: { landed { pressed.answered?() ?? true } })
  }

  /// The press of a paste, with the item found and the text staged, in the order that matters. First what the act
  /// asks before it sends anything (`hold`, which throws to refuse): that can take a moment, and it is asked of the
  /// moment of the press. Then one more look at the pasteboard (`staged`): somebody who copied since the text was
  /// staged has their copy there now, the app would paste that into the act's field, and so nothing is pressed.
  /// Then the press, which counts as pressed unless the item certainly refused it. nil when nothing was pressed.
  /// Otherwise a look to take later: whether the app has answered the press by then.
  static func pressStaged(_ staged: () -> Bool, before hold: () throws -> Void,
                          perform: () -> (outcome: AXOutcome, answered: () -> Bool)) throws -> (() -> Bool)? {
    try hold()
    guard staged() else { return nil }
    let press = perform()
    if press.outcome.isDenied { return nil }
    if case .unsupported = press.outcome { return nil }
    return press.answered
  }

  /// A paste whose press can be held: `pressPaste` runs with the text staged, and what it throws is kept until the
  /// pasteboard is put back, as it is after a press that found nothing to press, and thrown on then. So a refusal
  /// between the staging and the press leaves the pasteboard as it was, and `restoration` says so.
  static func heldPaste(_ text: String, on pb: NSPasteboard, restoration: (String) -> Void = { _ in },
                        press pressPaste: () throws -> String?) throws -> String? {
    try heldPaste(text, on: pb, restoration: restoration, press: { _ in try pressPaste() }, shown: { false })
  }

  /// As above, for a paste that is read back: `pressPaste` is given the look at the pasteboard, and `shown` is asked
  /// after a press, with the text still staged (Clipboard.paste).
  static func heldPaste(_ text: String, on pb: NSPasteboard, restoration: (String) -> Void = { _ in },
                        press pressPaste: (_ staged: () -> Bool) throws -> String?, shown: () -> Bool) throws -> String? {
    var held: Error?
    let path = pasteText(text, on: pb, restoration: restoration, press: { staged in
      // The look is handed on to the caller's press, itself a closure that does not outlive this call.
      withoutActuallyEscaping(staged) { staged -> String? in
        do { return try pressPaste(staged) } catch { held = error; return nil }
      }
    }, shown: shown)
    if let held { throw held }
    return path
  }

  /// Give the application time to read the temporary text after a delivered or uncertain press.
  static func pasteText(_ text: String, on pb: NSPasteboard, restoration: (String) -> Void = { _ in },
                        pressPaste: () -> String?) -> String? {
    pasteText(text, on: pb, restoration: restoration, press: { _ in pressPaste() }, shown: { false })
  }

  /// The same with the look `Clipboard.paste` gives the press and the question it asks after one.
  static func pasteText(_ text: String, on pb: NSPasteboard, restoration: (String) -> Void = { _ in },
                        press: (_ staged: () -> Bool) -> String?, shown: () -> Bool) -> String? {
    switch Clipboard(on: pb).paste(text, press: press, shown: shown) {
    case .success(let receipt):
      restoration(receipt.restoration.rawValue)
      return receipt.path
    case .failure(let failure):
      restoration(failure.restoration.rawValue)
      return nil
    }
  }

  /// The value a read of one element sends: what `read` got from the app, and nothing when it got none. Nothing is
  /// not an empty value, and the element then has no `value` at all. A caller types into a field that reads empty,
  /// and what it types lands beside what the field holds: a field that could not be read must not reach it as "".
  /// A password field is never asked.
  static func elementValue(secure: Bool, read: () -> String?) -> String? {
    secure ? nil : read()
  }

  /// One element in full for a read of that element: its label, value and selected text as the app has them (each
  /// whole up to `maxBytes`, with what is left when that cut one) and both frames. A value the app did not give is
  /// left out.
  static func elementJSON(_ e: AXUIElement, ref: String, window: CGRect, focused: AXUIElement?, maxBytes: Int) -> JSON? {
    guard var i = info(e) else { return nil }
    if let focused { i.focused = CFEqual(e, focused) }
    var j: JSON = ["ref": ref, "role": i.role, "subrole": i.subrole,
                   "actions": i.actions.filter { !$0.hasPrefix("AXScrollToVisible") }.map(AXTree.shortAction),
                   "enabled": i.enabled, "focused": i.focused]
    // Selected or not, when the app says: a line can only say selected. A cell's row is asked when the cell does not.
    let isSelected = AXTree.selectedState(i) {
      guard let row = element(attr(e, kAXParentAttribute)), attr(row, kAXRoleAttribute) as? String == kAXRowRole else { return nil }
      return attr(row, kAXSelectedAttribute) as? Bool
    }
    if let isSelected { j["selected"] = isSelected }
    // A password field: its value and selection are never read.
    let value = elementValue(secure: i.secure) { Self.value(e, role: i.role, secure: i.secure) }
    let selection = i.secure ? nil : attr(e, kAXSelectedTextAttribute) as? String
    j.merge(AXTree.elementText(label: AXTree.displayLabel(i), value: value, selectedText: selection, secure: i.secure, maxBytes: maxBytes)) { _, text in text }
    if let f = i.frame {
      j["frame"] = rectJSON(f)
      j["localFrame"] = rectJSON(CGRect(x: f.minX - window.minX, y: f.minY - window.minY, width: f.width, height: f.height))
    }
    if let s = i.shortcut { j["shortcut"] = s.display }
    return j
  }

  /// An app's accessibility element. Off the main thread the helper's own pid gets an element that names no process
  /// (OwnProcess): a call on one's own process is answered inside it on the calling thread, and AppKit's
  /// accessibility code must not run beside the main thread. Every call on that element fails, as for an app that
  /// is gone.
  static func app(_ pid: pid_t) -> AXUIElement {
    let a = AXUIElementCreateApplication(OwnProcess.askable(pid, own: selfPid, mainThread: Thread.isMainThread))
    AXUIElementSetMessagingTimeout(a, 2)
    return a
  }

  /// Liveness checks require an exact window number. Reads may also accept a unique frame or title.
  static func window(pid: pid_t, id: UInt32) -> AXUIElement? { windowRead(pid: pid, id: id).element }

  static func window(_ w: WindowInfo) -> AXUIElement? { windowRead(w).element }

  /// As `window`, with whether the app answered where none was found. One too busy to say (AXCode.hung) may have the
  /// window all the same, so a refusal can tell it from an app that has no accessibility window.
  static func windowRead(pid: pid_t, id: UInt32) -> (element: AXUIElement?, answered: Bool) {
    var answered = true
    let found = findWindow(pid: pid, id: id, matching: nil, answered: &answered)
    return (found, found != nil || answered)
  }

  static func windowRead(_ w: WindowInfo) -> (element: AXUIElement?, answered: Bool) {
    var answered = true
    let found = findWindow(pid: w.pid, id: w.id, matching: w.systemChrome ? nil : w, answered: &answered)
    return (found, found != nil || answered)
  }

  private static let roleAttrs = [kAXRoleAttribute, kAXSubroleAttribute]
  private static let roleNames = roleAttrs as CFArray
  private static func isWindow(_ e: El) -> Bool {
    guard let values = copyAttributes(e.e, roleAttrs, roleNames) else { return false }
    return WindowMatch.isWindow(role: values[0] as? String ?? "", subrole: values[1] as? String ?? "")
  }

  /// Resolve the visible host again before using a ref. A previous observation cannot establish
  /// that the same alert is still attached or that its host window is still on screen.
  static func sheetHost(_ e: AXUIElement, windows: [Windows.Raw]? = nil) -> UInt32? {
    guard attr(e, kAXRoleAttribute) as? String == kAXSheetRole,
          let backing = windowID(e), let parent = element(attr(e, kAXParentAttribute)).flatMap(windowID),
          let frame = frame(e) else { return nil }
    var pid: pid_t = 0
    guard AXUIElementGetPid(e, &pid) == .success else { return nil }
    let all = windows ?? Windows.raw([.optionAll, .excludeDesktopElements])
    let siblings = all.compactMap { w -> WindowInfo? in
      guard w.pid == pid, w.layer == 0, w.alpha > 0 else { return nil }
      return WindowInfo(id: w.id, pid: pid, bundle: "", app: w.app, frame: w.frame, onscreen: w.onscreen)
    }
    return WindowMatch.sheetHost(backing: backing, parent: parent, frame: frame, windows: siblings)
  }

  /// Verify live that `e` sits inside a child-window dialog currently attached inside `w`'s own accessibility tree.
  static func attachedDialogIn(_ e: AXUIElement, host w: WindowInfo) -> Bool {
    var pid: pid_t = 0
    guard AXUIElementGetPid(e, &pid) == .success, pid == w.pid else { return false }
    guard let hostRoot = window(pid: w.pid, id: w.id) else { return false }
    return WindowMatch.attachedDialog(
      element: El(e: e),
      hostRoot: El(e: hostRoot),
      hostWindowID: w.id,
      parent: { element(attr($0.e, kAXParentAttribute)).map(El.init) },
      role: {
        guard let values = copyAttributes($0.e, roleAttrs, roleNames), values.count == 2,
              let r = values[0] as? String else { return nil }
        return (r, values[1] as? String ?? "")
      },
      windowID: { windowID($0.e) },
      children: { children($0.e).map(El.init) }
    )
  }

  /// `answered` turns false when the app was too busy to say what windows it has, or what they hold.
  private static func findWindow(pid: pid_t, id: UInt32, matching w: WindowInfo?, answered: inout Bool) -> AXUIElement? {
    let a = app(pid)
    func ask(_ name: String) -> AnyObject? {
      var v: AnyObject?
      let asked = Date()
      let err = AXUIElementCopyAttributeValue(a, name as CFString, &v)
      if AXCode.hung(err.rawValue, after: -asked.timeIntervalSinceNow) { answered = false }
      return err == .success ? v : nil
    }
    func kids(_ e: AXUIElement) -> [AXUIElement] {
      let asked = Date()
      let read = childrenRead(e)
      if !read.answered, AXCode.hung(AXCode.cannotComplete, after: -asked.timeIntervalSinceNow) { answered = false }
      return read.elements
    }
    let wins = ask(kAXWindowsAttribute) as? [AXUIElement] ?? []
    if let direct = wins.first(where: { windowID($0) == id }) { return direct }
    // Main and focused windows can be absent from AXWindows on another Space or in full screen.
    // Follows vercel-labs/agent-desktop (Apache-2.0), tree/application_windows.rs.
    let extra = [kAXFocusedWindowAttribute, kAXMainWindowAttribute].compactMap { element(ask($0)) }
    if let direct = extra.first(where: { windowID($0) == id }) { return direct }
    let roots = (extra + wins.prefix(32)).map(El.init)
    let search = WindowMatch.hierarchy(roots: roots, target: id, number: { windowID($0.e) },
      sheets: { (attr($0.e, "AXSheets") as? [AXUIElement] ?? []).prefix(8).map(El.init) },
      children: { kids($0.e).prefix(48).map(El.init) }, isWindow: isWindow, scanChildren: w != nil,
      applicationWindows: { kids(a).prefix(48).map(El.init).filter(isWindow) })
    if let direct = search.exact { return direct.e }
    guard let w, !search.candidates.isEmpty else { return nil }
    let found = search.candidates.map(\.e)
    // The app's other windows the window server knows: an element that says it is one of those is not this one.
    let siblings = Windows.raw([.optionAll, .excludeDesktopElements]).filter { $0.pid == w.pid }
    let offscreen = Set(siblings.filter { !$0.onscreen }.map(\.id))
    if w.onscreen, !offscreen.isEmpty {
      let sheets = found.filter { e in
        windowID(e).map(offscreen.contains) == true && sheetHost(e, windows: siblings) == id
      }
      if !sheets.isEmpty { return sheets.count == 1 ? sheets[0] : nil }
    }
    let others = Set(siblings.filter { $0.id != w.id }.map(\.id))
    let candidates = found.map { e -> WindowMatch.Candidate in
      let id = windowID(e)
      return WindowMatch.Candidate(frame: frame(e), title: attr(e, kAXTitleAttribute) as? String ?? "", windowID: id,
                                   claimedElsewhere: id.map(others.contains) ?? false)
    }
    guard let i = WindowMatch.pick(frame: w.frame, title: w.title, candidates: candidates) else { return nil }
    log("ax window \(w.id) (\(w.app)): no element has its number; matched by \(candidates[i].frame.map { WindowMatch.sameFrame($0, w.frame) } == true ? "frame" : "title")")
    return found[i]
  }

  /// The element an accessibility read of `w` starts from. An app window's is its AX window. System chrome has none
  /// (the Dock's items hang straight off its application element, as do an open Dock menu and a status item's), so
  /// there it is the application's child that lies most within the window's frame, else the application itself; the
  /// read is clipped to the window's frame either way. Nil for a process with no accessibility tree (the window
  /// server, which owns the menu bar's own window).
  static func root(window w: WindowInfo) -> AXUIElement? {
    if let direct = window(w) { return direct }
    guard w.systemChrome else { return nil }
    let a = app(w.pid)
    guard attr(a, kAXRoleAttribute) != nil else { return nil }
    func overlap(_ e: AXUIElement) -> CGFloat {
      guard let f = frame(e) else { return 0 }
      let i = f.intersection(w.frame)
      return i.isNull ? 0 : i.width * i.height
    }
    let best = children(a).prefix(64).map { ($0, overlap($0)) }.filter { $0.1 > 0 }.max { $0.1 < $1.1 }
    return best?.0 ?? a
  }

  static func isMinimized(pid: pid_t, window: UInt32) -> Bool {
    guard let w = AX.window(pid: pid, id: window) else { return false }
    return (attr(w, kAXMinimizedAttribute) as? Bool) ?? false
  }

  /// Whether accessibility marks the window modal (an app-modal dialog takes all of its app's input).
  static func isModal(pid: pid_t, window: UInt32) -> Bool {
    guard let w = AX.window(pid: pid, id: window) else { return false }
    return (attr(w, kAXModalAttribute) as? Bool) ?? false
  }

  // MARK: Chromium and Electron expose web content only when asked.

  typealias Kind = AppKind

  /// The kind of every app that was asked about, by process and launch.
  static let kinds: AppKinds = {
    let kinds = AppKinds()
    kinds.trace = { log($0) }
    return kinds
  }()

  /// The kind that holds for the app that a process is, by the rules of AppKindRules: its bundle identifier, the
  /// keys of its Info.plist, and a known web engine among its own frameworks or among those of a helper app it
  /// keeps. The bundle is read once for each launch of a process, on a thread of its own, and the caller waits for
  /// it no longer than AppKindRules.readCeiling: an app whose bundle has not answered by then is taken by its
  /// identifier alone until it has. An app that only the rule for a helper app marks is an AppKit app here until a
  /// read came to a page in one of its windows (`sawPage`).
  static func kind(pid: pid_t) -> Kind {
    kinds.kind(pid: pid, launch: launch(pid)) {
      guard let app = Windows.app(pid) else { return AppKinds.Facts(identifier: nil, read: nil) }
      let identifier = app.bundleIdentifier
      guard let bundle = app.bundleURL else { return AppKinds.Facts(identifier: identifier, read: nil) }
      return AppKinds.Facts(identifier: identifier, read: { AX.reading(bundle: bundle, identifier: identifier) })
    }
  }

  /// When a process started, in microseconds: what tells one launch from a later one that got the same process
  /// id. 0 for a process that is gone.
  static func launch(_ pid: pid_t) -> UInt64 {
    var info = kinfo_proc(), size = MemoryLayout<kinfo_proc>.stride
    var name = [CTL_KERN, KERN_PROC, KERN_PROC_PID, pid]
    guard sysctl(&name, UInt32(name.count), &info, &size, nil, 0) == 0, size > 0 else { return 0 }
    let at = info.kp_proc.p_un.__p_starttime
    return UInt64(bitPattern: Int64(at.tv_sec)) &* 1_000_000 &+ UInt64(bitPattern: Int64(at.tv_usec))
  }

  /// A read of `w` came to a web area. For an app that only the rule for a helper app marks, that is what shows
  /// that it draws pages itself: from here on it is asked for its pages as any Chromium or Electron app is.
  static func sawPage(in w: WindowInfo) {
    guard kinds.sawPage(pid: w.pid, launch: launch(w.pid)) else { return }
    log("web content: \(w.app) (pid \(w.pid)) keeps a web engine in a helper app and has shown a page; it is asked for its pages from now on")
  }

  /// The kind that the bundle at `bundle` says, whatever holds for a process that runs from it.
  static func kind(bundle: URL?, identifier: String?) -> Kind { reading(bundle: bundle, identifier: identifier).kind }

  /// What the bundle at `bundle` says of its app. What AppKindRules asks for is read off the disk here, each path
  /// taken from the bundle's root: whether a folder lies there, and the folders in one folder, which is not walked
  /// (BundleDisk, which follows no link out of the bundle). The Info.plist is Foundation's to find and read. A
  /// process with no bundle is told by its identifier alone.
  static func reading(bundle: URL?, identifier: String?) -> AppKindRules.Reading {
    let disk = bundle.map { BundleDisk(root: $0.path) }
    return AppKindRules.reading(
      identifier: identifier,
      plist: { bundle.flatMap { Bundle(url: $0)?.infoDictionary } ?? [:] },
      exists: { disk?.isFolder($0) ?? false },
      list: { disk?.folders(in: $0) ?? [] })
  }

  /// The live side of WebContent: the application element's two flags, read and written, and a bounded look for a
  /// web area in a window. When to read, when to write and how long to wait is WebContentGate's.
  final class LiveWebContent: WebContentHost {
    func buildsPagesOnRequest(pid: Int32) -> Bool {
      let k = AX.kind(pid: pid)
      return k == .chromium || k == .electron
    }
    func isOn(_ flag: WebContent.Flag, pid: Int32) -> Bool { (AX.attr(AX.app(pid), flag.rawValue) as? Bool) == true }
    func isSettable(_ flag: WebContent.Flag, pid: Int32) -> Bool { AX.settable(AX.app(pid), flag.rawValue) }
    func turnOn(_ flag: WebContent.Flag, pid: Int32) {
      AXUIElementSetAttributeValue(AX.app(pid), flag.rawValue as CFString, kCFBooleanTrue)
    }
    func page(in w: WindowInfo) -> WebContent.Probe {
      guard let root = AX.root(window: w) else { return .unknown }
      return WebContent.probe(root: root, role: { AX.attr($0, kAXRoleAttribute) as? String }, children: {
        let kids = AX.childrenRead($0)
        return kids.answered ? kids.elements : nil
      })
    }
    /// The second look, for a tree the first could not see all of: whether a web area lies under one point of the
    /// window, through only what covers that point (WebContent.pageCovers).
    func page(in w: WindowInfo, covers point: CGPoint) -> Bool {
      guard let root = AX.root(window: w) else { return false }
      return WebContent.pageCovers(point, under: root, box: { AX.box($0) }, children: { AX.children($0) })
    }
  }

  static let webContent = WebContentGate(host: LiveWebContent())

  /// Asks a Chromium or Electron app for its web content before a read of `w`, or before an act looks its target
  /// up in it: AXManualAccessibility when the app lets it be set, else AXEnhancedUserInterface, which slows
  /// Electron's window animations and is not set when the manual flag works. A flag already true is not written.
  /// The flags are read every time, since an app can switch them off again while it runs, and after a write the
  /// window's page is waited for within WebContent's bound. Follows vercel-labs/agent-desktop (Apache-2.0),
  /// tree/renderer_probe.rs and system/renderer_activation.rs.
  @discardableResult
  static func askForWebContent(_ w: WindowInfo, awaitPage: Bool = true) -> WebContent.Look {
    let look = webContent.look(w, awaitPage: awaitPage)
    if look.asked {
      let page = look.page.map { "; window \(w.id) \($0 ? "had its page" : "had no page") after \(Int(look.seconds * 1000)) ms" } ?? ""
      log("web content: \(w.app) (pid \(w.pid)) was not giving its pages to accessibility and was asked for them\(page)")
    }
    return look
  }

  /// Why the page of `w` is not in its tree now, or may not be, for an act that would send text to wherever the
  /// keyboard is: the answer a whole read of the window gives, from one bounded look through the tree, and where
  /// that look could not see all of the tree a second one for a web area under the middle of the window
  /// (WebContentGate.missingBeforeText). What the gate remembers of the window counts as well: a page that a read
  /// or an act just found out of the tree is awaited here as it is there. The act asked the app before it looked
  /// its target up, and `settling` is what that ask answered. Nothing is written here and nothing is waited for.
  static func missingPage(_ w: WindowInfo, settling: Bool) -> WebContent.Missing? {
    guard !w.systemChrome, webContent.host.buildsPagesOnRequest(pid: w.pid) else { return nil }
    return webContent.missingBeforeText(in: w, look: WebContent.Look(applies: true, settling: settling),
                                        middle: { webContent.host.page(in: w, covers: CGPoint(x: w.frame.midX, y: w.frame.midY)) },
                                        covered: { !Windows.occludedBy(w.id, region: w.frame).isEmpty })
  }

  /// AXPress and friends can block until the target app answers (or until an opened menu closes),
  /// so they run on their own thread and the caller waits at most `timeout`. Peekaboo's DetachedAXActionRunner does the same.
  static func perform(_ e: AXUIElement, _ action: String, timeout: TimeInterval) -> AXOutcome {
    let done = DispatchSemaphore(value: 0)
    final class Box: @unchecked Sendable { var r: AXError = .success }
    let box = Box()
    Thread.detachNewThread {
      box.r = AXUIElementPerformAction(e, action as CFString)
      done.signal()
    }
    if done.wait(timeout: .now() + timeout) == .timedOut { return .stillRunning }
    return AXCode.grade(box.r.rawValue, write: false)
  }

  /// As `perform`, for a caller that goes on working and looks at the call again later. `outcome` is what `perform`
  /// answers. `answered` says, whenever it is asked, whether the app has answered the call by then
  /// (AXCode.answered): it has not while the call is out, nor when the call came back as the one error that says
  /// the app did not answer in the time a call is given. The helper sets that time to 2 s for the process, so with
  /// a `timeout` of 2 s a call that is still out when the wait ends comes back with that error a moment later.
  static func performKept(_ e: AXUIElement, _ action: String, timeout: TimeInterval) -> (outcome: AXOutcome, answered: () -> Bool) {
    kept(timeout: timeout) { AXUIElementPerformAction(e, action as CFString).rawValue }
  }

  /// The same for any call that answers an AXError's raw value. The call runs on a thread of its own, which is left
  /// to end by itself when the wait for it runs out. What it comes back with is kept under a lock, since the look
  /// at it is taken from the caller's thread.
  static func kept(timeout: TimeInterval, _ call: @escaping @Sendable () -> Int32) -> (outcome: AXOutcome, answered: () -> Bool) {
    final class Box: @unchecked Sendable {
      private let lock = NSLock()
      private var result: Int32?
      func came(_ r: Int32) { lock.lock(); result = r; lock.unlock() }
      var code: Int32? { lock.lock(); defer { lock.unlock() }; return result }
    }
    let done = DispatchSemaphore(value: 0)
    let box = Box()
    Thread.detachNewThread {
      box.came(call())
      done.signal()
    }
    let outcome: AXOutcome = done.wait(timeout: .now() + timeout) == .timedOut
      ? .stillRunning : AXCode.grade(box.code ?? AXCode.failure, write: false)
    return (outcome, { AXCode.answered(box.code) })
  }
}

/// The tree walk's view of live elements. `focused` is the app's keyboard focus: only that element is marked focused,
/// since cells in an Open panel all report AXFocused. Without it, cells are never marked.
struct LiveAX: AXSource {
  var focused: AXUIElement?
  /// Reads an app did not answer, kept by reference so every copy of a source counts into one place.
  final class Silence { var count = 0 }
  /// The elements that left a read open (`LiveReads`), kept by reference in the same way.
  let reads = LiveReads<El>()
  var unanswered: Int { reads.unanswered }
  func info(_ e: El) -> NodeInfo {
    guard var i = reads.info(e, AX.infoResult(e.e)) else { return NodeInfo(role: "AXUnknown") }
    if let focused { i.focused = CFEqual(e.e, focused) }
    else if i.role == "AXCell" { i.focused = false }
    return i
  }
  func children(_ e: El) -> [El] {
    reads.children(e, AX.childrenRead(e.e)).map(El.init)
  }
  // Collections are read a page at a time. Follows vercel-labs/agent-desktop (Apache-2.0), tree/query/child_read.rs.
  func visibleRowPage(_ e: El) -> AXRowPage<El>? { AX.visibleRows(e.e) }
  func childCount(_ e: El) -> Int? { AX.childSource(e.e)?.count }
  func children(_ e: El, from index: Int, maxCount: Int) -> [El]? {
    guard let src = AX.childSource(e.e) else { return nil }
    return AX.values(e.e, src.attribute, from: index, maxCount: maxCount)?.map(El.init)
  }
  // A web view answers "not expanded" for attributes it does not list, so its false counts only when it lists this one.
  func canOpen(_ e: El) -> Bool { reads.canOpen(e, lists: AX.listsRead(e.e, kAXExpandedAttribute)) }
  func countRows(_ e: El) -> Int? { AX.count(e.e, kAXRowsAttribute) }
  func countSelectedRows(_ e: El) -> Int? { AX.count(e.e, kAXSelectedRowsAttribute) }
  func url(_ e: El) -> String? {
    guard let v = AX.attr(e.e, "AXURL") else { return nil }
    if let u = v as? URL { return u.absoluteString }
    if let s = v as? String { return s }
    return nil
  }
  func isLoading(_ e: El) -> Bool? {
    var v: AnyObject?
    let err = AXUIElementCopyAttributeValue(e.e, "AXLoaded" as CFString, &v)
    return reads.isLoading(e, loaded: v as? Bool, answered: !AXCode.unanswered(err.rawValue))
  }
}

/// What a live source makes of the three reads a walk asks of an element, in the order it asks them: its
/// attributes, whether a row can open, its children. A read the app did not answer leaves the walk's read open
/// (`AXSource.unanswered`), and the walk says so in its closing line: an element whose attributes did not come has no
/// line, a row that did not say whether it can open reads as one that cannot, and one that did not give its children
/// reads as empty. Each element counts once, however many of its reads went unanswered. Generic, so that the tests
/// reach it with made-up elements.
struct LiveReads<Element: Hashable> {
  final class Open {
    var count = 0
    var elements: Set<Element> = []
  }
  private let open = Open()
  init() {}
  /// How many elements left a read open, over the life of the source: a walk takes the difference.
  var unanswered: Int { open.count }

  /// Whether a read of an element's attributes left its question open: the app did not answer. An element that is
  /// gone, or one read with Accessibility taken away, is answered.
  static func leftOpen<T>(_ read: Result<T, AX.ReadError>) -> Bool {
    if case .failure(.unresponsive) = read { return true }
    return false
  }
  /// An element's attributes, nil where they did not come. Silence counts every time: a second walk of the same
  /// source that finds the element silent again is as open as the first. Attributes that came end what the
  /// element left open before.
  func info(_ e: Element, _ read: Result<NodeInfo, AX.ReadError>) -> NodeInfo? {
    if Self.leftOpen(read) {
      open.elements.insert(e)
      open.count += 1
    } else if !open.elements.isEmpty {
      open.elements.remove(e)
    }
    return try? read.get()
  }
  /// Whether a row can open, from whether it lists the attribute that says so: false where the app did not say.
  func canOpen(_ e: Element, lists: Bool?) -> Bool {
    guard let lists else { left(e); return false }
    return lists
  }
  /// A page too busy to say whether it has loaded is not one that has.
  func isLoading(_ e: Element, loaded: Bool?, answered: Bool) -> Bool? {
    if !answered { left(e) }
    return loaded.map { !$0 }
  }
  /// An element's children, none where the app did not answer.
  func children<Child>(_ e: Element, _ read: (elements: [Child], answered: Bool)) -> [Child] {
    if !read.answered { left(e) }
    return read.elements
  }
  /// A read after the element's attributes went unanswered: counted unless the element is counted already.
  private func left(_ e: Element) {
    if open.elements.insert(e).inserted { open.count += 1 }
  }
}

/// A light view of menus for the shortcut search: role, title, enabled and key equivalent in one round trip per item.
struct MenuAX: AXSource {
  static let attrs = [kAXRoleAttribute, kAXTitleAttribute, kAXEnabledAttribute, kAXMenuItemCmdCharAttribute,
                      kAXMenuItemCmdVirtualKeyAttribute, kAXMenuItemCmdModifiersAttribute] as CFArray
  /// Reads the app left unanswered: an item's attributes, or the items of a menu. The item a search looks for may
  /// be among them, so the search does not take such a bar for one that lists no such item (MenuShortcuts.search).
  let silence = LiveAX.Silence()
  var unanswered: Int { silence.count }
  func info(_ e: El) -> NodeInfo {
    var out: CFArray?
    let answer = AXUIElementCopyMultipleAttributeValues(e.e, Self.attrs, [], &out)
    guard answer == .success, let v = out as? [AnyObject], v.count == 6 else {
      if AXCode.unanswered(answer.rawValue) { silence.count += 1 }
      return NodeInfo(role: "AXUnknown", enabled: false)
    }
    // Missing attributes come back as AXValue errors, which the casts below turn into nil.
    let role = v[0] as? String ?? "AXUnknown"
    let char = v[3] as? String, vk = (v[4] as? NSNumber)?.intValue
    let shortcut = (role == kAXMenuItemRole && (!(char ?? "").isEmpty || vk != nil))
      ? MenuShortcut(char: char, virtualKey: vk, modifiers: (v[5] as? NSNumber)?.intValue ?? 0) : nil
    return NodeInfo(role: role, label: v[1] as? String ?? "", enabled: (v[2] as? Bool) ?? true, shortcut: shortcut)
  }
  func children(_ e: El) -> [El] {
    let read = AX.childrenRead(e.e)
    if !read.answered { silence.count += 1 }
    return read.elements.map(El.init)
  }
}

extension MacPlatform {
  /// AppKit exposes sort direction on the header button or its column. Otherwise
  /// continue up to the table, since the column itself may have no visible rows.
  func columnHeader(_ e: El) -> ColumnHeaderState<El>? {
    Self.classifyHeader(direction: AX.attr(e.e, kAXSortDirectionAttribute) as? String) { structuralHeader(e) }
  }

  // WebKit exposes AXUnknownSortDirection even on ordinary form buttons.
  static func classifyHeader<Element>(
    direction: String?, structural: () -> ColumnHeaderState<Element>?
  ) -> ColumnHeaderState<Element>? {
    if direction == kAXAscendingSortDirectionValue || direction == kAXDescendingSortDirectionValue {
      return ColumnHeaderState(direction: direction)
    }
    guard let header = structural() else { return nil }
    return ColumnHeaderState(direction: header.direction ?? direction, rows: header.rows, rowText: header.rowText)
  }

  private func structuralHeader(_ e: El) -> ColumnHeaderState<El>? {
    var columnDirection: String?
    let subrole = AX.attr(e.e, kAXSubroleAttribute) as? String
    var isHeader = subrole == kAXSortButtonSubrole || subrole == "AXColumnHeader" || AX.attr(e.e, kAXRoleAttribute) as? String == "AXColumnHeader"
    var path = Set([e]), current = e
    for _ in 0..<5 {
      guard let p = parent(current), let role = AX.attr(p.e, kAXRoleAttribute) as? String else { break }
      if role == kAXTableRole || role == kAXOutlineRole || role == kAXScrollAreaRole || role == kAXColumnRole {
        let header = AX.element(AX.attr(p.e, kAXHeaderAttribute)).map(El.init)
        let buttons = AX.attr(p.e, kAXColumnHeaderUIElementsAttribute) as? [AXUIElement] ?? []
        if isHeader || header.map(path.contains) == true || buttons.contains(where: { CFEqual($0, e.e) }) {
          isHeader = true
          if role == kAXColumnRole, let sort = AX.attr(p.e, kAXSortDirectionAttribute) as? String {
            if sort != kAXUnknownSortDirectionValue { return ColumnHeaderState(direction: sort) }
            columnDirection = sort
          }
          if let rows = AX.values(p.e, kAXVisibleRowsAttribute, from: 0, maxCount: 12), !rows.isEmpty {
            return ColumnHeaderState(direction: columnDirection, rows: rows.map(El.init), rowText: AX.sortSample(rows))
          }
        }
      }
      guard role == kAXGroupRole || role == kAXColumnRole || role == "AXTableHeader" || role == "AXColumnHeader" else { break }
      guard path.insert(p).inserted else { break }
      current = p
    }
    return isHeader ? ColumnHeaderState(direction: columnDirection) : nil
  }
}
