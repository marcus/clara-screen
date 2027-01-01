// The Runner's macOS adapter: window-targeted events, foreground events, AX writes, focus, effect probes and cursors.
// Background pointer events follow Peekaboo's WindowRoutedPointerDriver (MIT, Peter Steinberger): window location,
// target pid, window number in fields 51, 91 and 92, a click group in field 58, and SkyLight's per-process posting
// for Chromium, Electron and Catalyst apps.
import AppKit
import ApplicationServices
import ScreenCore

private let skyLight = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_LAZY | RTLD_GLOBAL)
typealias SLPostToPidFn = @convention(c) (pid_t, CGEvent) -> Void
typealias SetWindowLocationFn = @convention(c) (CGEvent, CGFloat, CGFloat) -> Void
let slPostToPid: SLPostToPidFn? = dlsym(skyLight, "SLEventPostToPid").map { unsafeBitCast($0, to: SLPostToPidFn.self) }
let setWindowLocation: SetWindowLocationFn? = (dlsym(UnsafeMutableRawPointer(bitPattern: -2), "CGEventSetWindowLocation")
  ?? dlsym(skyLight, "SLEventSetWindowLocation")).map { unsafeBitCast($0, to: SetWindowLocationFn.self) }

final class MacPlatform: Platform {
  typealias Element = El
  let overlay: Overlay
  init(overlay: Overlay) { self.overlay = overlay }

  func documentHost(_ w: WindowInfo) -> String? {
    guard !w.systemChrome, let root = AX.window(w),
          let document = AX.attr(root, kAXDocumentAttribute) as? String,
          document.utf8.count <= 8192, let url = URL(string: document),
          let scheme = url.scheme?.lowercased(), ["http", "https"].contains(scheme) else { return nil }
    return url.host?.lowercased()
  }

  // One hit and at most six ancestors. Never walk all descendants for policy.
  func policyHit(_ w: WindowInfo, at point: CGPoint) -> (element: El, labels: [String])? {
    var hit: AXUIElement?
    guard AXUIElementCopyElementAtPosition(AX.app(w.pid), Float(point.x), Float(point.y), &hit) == .success,
          let hit else { return nil }
    let first = El(e: hit)
    var element = first
    var labels = [String]()
    for _ in 0..<6 {
      guard let node = info(element) else { return nil }
      if node.secure { return (element, []) }
      let label = AXTree.displayLabel(node)
      if !label.isEmpty && labels.last != label { labels.append(label) }
      if node.actions.contains("AXPress") || node.role == "AXButton" { return (element, labels) }
      guard let next = parent(element), next != element else { break }
      element = next
    }
    return (first, labels)
  }

  func window(_ id: UInt32) -> WindowInfo? { Windows.info(id) }
  func topWindow(at p: CGPoint) -> WindowInfo? { Windows.top(at: p) }
  func pointerWindow(at p: CGPoint) -> WindowInfo? { Windows.top(at: p, includingChrome: true) }
  func overlapping(_ w: WindowInfo, behind: Bool) -> Set<UInt32> { Windows.overlapping(w, behind: behind) }
  func blockers(_ w: WindowInfo) -> [Blocker] { Windows.blockers(w) }
  private static let dialogLook = BoundedLook<(element: El, info: NodeInfo)>()
  func openDialog(over w: WindowInfo, skip: @escaping (El, NodeInfo) -> Bool) -> (element: El, info: NodeInfo)? {
    Self.dialogLook.first(pid: w.pid, timeout: 0.25) { deadline, found in
      _ = AX.openSurfaces(window: w, sheetDeadline: deadline) { e in
        guard let info = AX.info(e), AXTree.isDialog(info), !skip(El(e: e), info) else { return false }
        found((El(e: e), info))
        return true
      }
    }
  }
  func chromeWindows() -> Set<UInt32> { Windows.chromeWindows() }
  func appWindows(pid: Int32) -> Set<UInt32> { Windows.appWindows(pid: pid) }
  func keyboardFocusPid() -> Int32? { Focus.keyboardPid() }
  func requestForegroundApproval(agent: Agent, reason: String?, timeout: TimeInterval) -> ForegroundDecision {
    overlay.requestForegroundApproval(agent: agent, reason: reason, timeout: timeout)
  }
  func notifyForegroundDone(agent: Agent, reason: String?) { overlay.notifyForegroundDone(agent: agent, reason: reason) }
  func isLocked() -> Bool { Session.shared.locked }
  func isHidden(bundle: String) -> Bool { hiddenApps.contains(bundle) }

  func info(_ e: El) -> NodeInfo? { AX.info(e.e) }
  func liveInfo(_ e: El) -> ElementRead {
    switch AX.infoResult(e.e) {
    case .success(let info): .ok(info)
    case .failure(.gone): .gone
    case .failure(.denied): .denied
    case .failure(.unresponsive): .unresponsive
    }
  }
  func perform(_ e: El, action: String, timeout: TimeInterval) -> AXOutcome { AX.perform(e.e, action, timeout: timeout) }
  /// AXValue typed for the control: its current value's type and its role decide between a number, a boolean and
  /// text, so "true" checks a checkbox and "0.5" moves a slider. Follows vercel-labs/agent-desktop (Apache-2.0),
  /// chain_value_write.rs.
  func setValue(_ e: El, _ s: String) -> AXOutcome { setValue(e, s, otherKind: false) }
  /// `otherKind` writes a number control's value as the kind the first write did not: text for a number, or the
  /// reverse. A web page's number input holds text and is emptied by a number.
  func setValue(_ e: El, _ s: String, otherKind: Bool) -> AXOutcome {
    if Self.isFileName(e) { return Self.fileNameRefusal }
    let role = AX.attr(e.e, kAXRoleAttribute) as? String ?? "", subrole = AX.attr(e.e, kAXSubroleAttribute) as? String ?? ""
    // A secure field's current value is never read; it takes text.
    let current: ValueKind
    if NodeInfo.isSecure(role: role, subrole: subrole) { current = .string }
    else {
      switch AX.attr(e.e, kAXValueAttribute) {
      case let n as NSNumber: current = CFGetTypeID(n) == CFBooleanGetTypeID() ? .bool : .number
      case is String: current = .string
      default: current = .none
      }
    }
    guard let v = ValueCoercion.coerce(s, role: role, subrole: subrole, current: current, otherKind: otherKind) else {
      return .unsupported(otherKind ? "\(AXTree.shortRole(role)) takes one kind of value" : "\"\(AXTree.clean(s, 20))\" is not a value for \(AXTree.shortRole(role))")
    }
    return setAttribute(e, kAXValueAttribute, v)
  }
  func insertText(_ e: El, _ s: String) -> AXOutcome {
    if Self.isFileName(e) { return Self.fileNameRefusal }
    return AXCode.grade(AXUIElementSetAttributeValue(e.e, kAXSelectedTextAttribute as CFString, s as CFString).rawValue, write: true)
  }
  /// Only an attribute the element says is settable is written: Chromium crashes on some writes it never offered.
  /// An element that could not be asked is not written either, and is not called read-only: `AXOutcome.unwritable`.
  /// Follows vercel-labs/agent-desktop (Apache-2.0), toggle_state.rs and chain_disclosure_steps.rs.
  func setAttribute(_ e: El, _ name: String, _ v: AXAttrValue) -> AXOutcome {
    var settable: DarwinBoolean = false
    let asked = AXUIElementIsAttributeSettable(e.e, name as CFString, &settable)
    if let unsent = AXOutcome.unwritable(asked.rawValue, settable: settable.boolValue, name) { return unsent }
    let value: CFTypeRef = switch v {
    case .bool(let b): b ? kCFBooleanTrue : kCFBooleanFalse
    case .int(let i): NSNumber(value: i)
    case .double(let d): NSNumber(value: d)
    case .string(let s): s as CFString
    }
    return AXCode.grade(AXUIElementSetAttributeValue(e.e, name as CFString, value).rawValue, write: true)
  }
  /// A Finder name cell takes AXValue and AXSelectedText writes into its display only; the file is renamed only by
  /// typing, so the runner falls through to key events. Follows vercel-labs/agent-desktop (Apache-2.0),
  /// chain_value_write.rs (refuse_file_name_field).
  static func isFileName(_ e: El) -> Bool { AX.attr(e.e, "AXFilename") != nil }
  static let fileNameRefusal = AXOutcome.unsupported("file-name field requires keyboard events")

  /// Selects all of the field's text through AXSelectedTextRange, checks the selection took, then replaces it through
  /// AXSelectedText; no key window is needed. Follows vercel-labs/agent-desktop (Apache-2.0), cell_editor.rs.
  /// A range the app answered with ok that does not read back as the whole text is a write that went: the text
  /// is not written after it, and the outcome says that the write was answered (AXOutcome.answeredNotShown).
  func replaceTextViaSelection(_ e: El, _ s: String) -> AXOutcome {
    if Self.isFileName(e) { return Self.fileNameRefusal }
    if AX.isSecure(e.e) { return .unsupported("a password field is never read") }
    guard AX.settable(e.e, kAXSelectedTextRangeAttribute), AX.settable(e.e, kAXSelectedTextAttribute) else {
      return .unsupported("the selection is not settable")
    }
    let whole = FieldRange.whole(of: Self.rangedText(e) ?? "")
    let count = whole.length
    guard let wrote = Self.writeSelectedRange(e, whole) else { return .unsupported("no range value") }
    let r = AXCode.grade(wrote.rawValue, write: true)
    guard r == .ok else { return r }
    var back = CFRange(location: -1, length: -1)
    guard let got = AX.attr(e.e, kAXSelectedTextRangeAttribute), CFGetTypeID(got) == AXValueGetTypeID(),
          AXValueGetValue(got as! AXValue, .cfRange, &back), back.location == 0, back.length == count else {
      return .answeredNotShown("the selection did not cover the text")
    }
    return AXCode.grade(AXUIElementSetAttributeValue(e.e, kAXSelectedTextAttribute as CFString, s as CFString).rawValue, write: true)
  }

  /// The three accessibility calls under a field's selected range. What is written and what a read means is worked
  /// out apart from them, in FieldRange. None of them is made for a password field: the callers below turn it away
  /// first.
  ///
  /// The text a range is counted in: the field's value as it reads.
  private static func rangedText(_ e: El) -> String? { AX.string(AX.attr(e.e, kAXValueAttribute)) }
  /// The selected range a field reports; nil when it reports none.
  private static func selectedRange(_ e: El) -> FieldRange.Span? {
    var range = CFRange(location: -1, length: -1)
    guard let got = AX.attr(e.e, kAXSelectedTextRangeAttribute), CFGetTypeID(got) == AXValueGetTypeID(),
          AXValueGetValue(got as! AXValue, .cfRange, &range) else { return nil }
    return FieldRange.Span(location: range.location, length: range.length)
  }
  /// Writes a field's selected range: what the app answered, or nil when no range value could be made.
  private static func writeSelectedRange(_ e: El, _ span: FieldRange.Span) -> AXError? {
    var range = CFRange(location: span.location, length: span.length)
    guard let rv = AXValueCreate(.cfRange, &range) else { return nil }
    return AXUIElementSetAttributeValue(e.e, kAXSelectedTextRangeAttribute as CFString, rv)
  }

  /// Whether a field reports the whole of its text as selected: its selected range starts at 0 and is as long as
  /// its text, which is not empty (FieldRange.covers). nil when it reports no selected range. A password field is
  /// never asked.
  func selectionCovers(_ e: El) -> Bool? {
    if AX.isSecure(e.e) { return nil }
    guard let selected = Self.selectedRange(e) else { return nil }
    return FieldRange.covers(selected, characters: AX.attr(e.e, kAXNumberOfCharactersAttribute) as? Int, text: Self.rangedText(e))
  }

  /// Where an element sits: the sheet, dialog or window above it, inside a menu or popover (whose own windows are
  /// not the target's), or under nothing that says.
  private enum Surface { case element(AXUIElement), floating, unknown }
  private func surface(of e: El) -> Surface {
    var cur: AXUIElement? = e.e
    for _ in 0..<32 {
      guard let el = cur else { break }
      let role = AX.attr(el, kAXRoleAttribute) as? String ?? ""
      let subrole = AX.attr(el, kAXSubroleAttribute) as? String ?? ""
      if role == kAXMenuRole || role == kAXMenuItemRole || role == kAXMenuBarRole || role == "AXPopover" { return .floating }
      if role == kAXWindowRole || AXTree.dialogRoles.contains(role) || AXTree.dialogRoles.contains(subrole) { return .element(el) }
      if role == kAXApplicationRole { break }
      guard let p = AX.attr(el, kAXParentAttribute), CFGetTypeID(p) == AXUIElementGetTypeID() else { break }
      cur = (p as! AXUIElement)
    }
    return .unknown
  }

  /// The element's window through any sheet, or nil inside a menu or popover, whose own windows are not the target's.
  func elementWindowID(_ e: El) -> UInt32? {
    switch surface(of: e) {
    case .floating: return nil
    case .element(let s): return AX.owningWindowID(s)
    case .unknown:
      if let win = AX.element(AX.attr(e.e, kAXWindowAttribute)) { return AX.owningWindowID(win) }
      return AX.owningWindowID(e.e)
    }
  }

  /// Both numbers a sheet's element answers to: the sheet's own window (it has one, and a read of it gives refs
  /// against that number) and the window it is attached to. An ordinary window's element has the one.
  func elementWindowIDs(_ e: El) -> Set<UInt32> {
    let found: [UInt32?]
    switch surface(of: e) {
    case .floating: found = []
    case .element(let s): found = [AX.windowID(s), AX.owningWindowID(s)]
    case .unknown:
      let win = AX.element(AX.attr(e.e, kAXWindowAttribute))
      found = [win.flatMap(AX.windowID), win.flatMap(AX.owningWindowID), AX.windowID(e.e), win == nil ? AX.owningWindowID(e.e) : nil]
    }
    return Set(found.compactMap { $0 })
  }
  func popoverHost(_ w: WindowInfo) -> UInt32? { AX.sheetParent(of: w, popoverOnly: true) }
  func sheetHost(_ e: El) -> UInt32? {
    guard case .element(let surface) = surface(of: e) else { return nil }
    return AX.sheetHost(surface)
  }
  func attachedDialogIn(_ e: El, host w: WindowInfo) -> Bool {
    AX.attachedDialogIn(e.e, host: w)
  }
  func focusedElement(pid: Int32) -> El? { AX.focusedElement(pid: pid).map(El.init) }
  /// The same read with its error kept: only an app that answers that it has no focused element names nothing, and
  /// a timeout or any other failure is unread (FocusReading.read).
  func focusReading(pid: Int32) -> FocusReading<El> {
    var value: AnyObject?
    let code = AXUIElementCopyAttributeValue(AX.app(pid), kAXFocusedUIElementAttribute as CFString, &value).rawValue
    return FocusReading.read(code: code, element: AX.element(value).map(El.init))
  }

  /// The text selected in a field: empty for a caret alone, nil when the app does not say. The runner asks this
  /// only of a text control that is not a password field (resolveTypeTarget).
  func selectedText(_ e: El) -> String? {
    AX.isSecure(e.e) ? nil : AX.attr(e.e, kAXSelectedTextAttribute) as? String
  }

  /// Sets AXSelectedTextRange to an empty range after the last character. The count is the value's, as in
  /// replaceTextViaSelection. False for a password field and a field that does not take the range. Where the field
  /// reports its caret afterwards is read apart (caretAtEnd), since an app can show it a moment later.
  func caretToEnd(_ e: El) -> Bool {
    guard !AX.isSecure(e.e), AX.settable(e.e, kAXSelectedTextRangeAttribute) else { return false }
    return Self.writeSelectedRange(e, FieldRange.end(of: Self.rangedText(e) ?? "")) == .success
  }

  /// Whether the field's selected range is the empty one after the last character of its value, which is what
  /// caretToEnd writes. False for a password field and for a field that reports no selected range.
  func caretAtEnd(_ e: El) -> Bool {
    guard !AX.isSecure(e.e), let selected = Self.selectedRange(e) else { return false }
    return FieldRange.isEnd(selected, of: Self.rangedText(e) ?? "")
  }

  /// Sets AXSelectedTextRange to the whole of the field's text. The count is the value's, as in caretToEnd. False
  /// for a password field, an empty field and a field that does not take the range. What the field reports
  /// afterwards is read apart (selectionCovers), since an app can show it a moment later.
  func selectWholeText(_ e: El) -> Bool {
    guard !AX.isSecure(e.e), AX.settable(e.e, kAXSelectedTextRangeAttribute) else { return false }
    let whole = FieldRange.whole(of: Self.rangedText(e) ?? "")
    guard whole.length > 0 else { return false }
    return Self.writeSelectedRange(e, whole) == .success
  }

  /// The option an element names as its active one (AXActiveElement, as WebKit has it for a field with an active
  /// descendant) and what it owns (AXOwns: in Chromium the list that holds a text field's active option).
  func ownedElements(_ e: El) -> [El] {
    var out: [El] = []
    if let active = AX.element(AX.attr(e.e, "AXActiveElement")) { out.append(El(e: active)) }
    if let owns = AX.attr(e.e, "AXOwns") as? [AnyObject] { out += owns.compactMap { AX.element($0).map(El.init) } }
    return out
  }

  /// Whether `e` is part of the selection of `container`: it says so itself (AXSelected), or the container lists it
  /// among its selected rows, cells or children. Every read keeps its error, so that one that failed is not taken
  /// for an element that is not selected (SelectionReading.unheld). One read where the element says it is selected,
  /// up to three more where it does not.
  func selectionReading(of e: El, in container: El) -> SelectionReading {
    var own: AnyObject?
    var codes = [AXUIElementCopyAttributeValue(e.e, kAXSelectedAttribute as CFString, &own).rawValue]
    if codes[0] == AXCode.success, (own as? Bool) == true { return .selected }
    for attribute in [kAXSelectedRowsAttribute, kAXSelectedCellsAttribute, kAXSelectedChildrenAttribute] {
      var listed: AnyObject?
      let code = AXUIElementCopyAttributeValue(container.e, attribute as CFString, &listed).rawValue
      if code == AXCode.success, (listed as? [AXUIElement])?.contains(where: { CFEqual($0, e.e) }) == true { return .selected }
      codes.append(code)
    }
    return SelectionReading.unheld(codes: codes)
  }

  func setFocused(_ e: El) -> Bool { AXUIElementSetAttributeValue(e.e, kAXFocusedAttribute as CFString, kCFBooleanTrue) == .success }
  func setSelected(_ e: El) -> Bool { AXUIElementSetAttributeValue(e.e, kAXSelectedAttribute as CFString, kCFBooleanTrue) == .success }
  func value(_ e: El) -> String? { AX.isSecure(e.e) ? nil : AX.string(AX.attr(e.e, kAXValueAttribute)) }
  func state(_ e: El) -> AXState? { AX.state(e.e) }
  func parent(_ e: El) -> El? {
    guard let p = AX.attr(e.e, kAXParentAttribute), CFGetTypeID(p) == AXUIElementGetTypeID() else { return nil }
    return El(e: p as! AXUIElement)
  }
  func box(_ e: El) -> (role: String, frame: CGRect?)? { AX.box(e.e) }
  func children(_ e: El) -> [El] { AX.children(e.e).map(El.init) }
  func linkedElements(_ e: El) -> [El] { AX.linked(e.e).map(El.init) }
  /// What the list answers for AXIsMultiSelectable. A browser on WebKit answers it for any element of a page that
  /// is asked, though the element does not list the attribute.
  func keepsSeveralChoices(_ e: El) -> Bool? { AX.attr(e.e, "AXIsMultiSelectable") as? Bool }
  func glance(_ e: El) -> (role: String, name: String, children: [El])? {
    AX.glance(e.e).map { ($0.role, $0.name, $0.children.map(El.init)) }
  }
  /// Selects `child` through the nearest of up to 6 ancestors that takes it: a table or outline's AXSelectedRows (with
  /// the child's row), AXSelectedCells (for a cell), or AXSelectedChildren (with the ancestor's own child on the way
  /// down). Only settable attributes are written, and a write counts once the selection reads back with the element.
  /// An uncertain write stops the walk, so nothing is selected twice. Follows vercel-labs/agent-desktop (Apache-2.0),
  /// select/container_select.rs and select/selection_write.rs.
  ///
  /// A write a container answered with ok and did not show lets the walk go on. Where no later write shows either,
  /// the outcome says that a write was answered (AXOutcome.answeredNotShown): it went, and may have selected
  /// something else.
  func selectChild(_ child: El, in parent: El) -> AXOutcome {
    func role(_ e: AXUIElement) -> String { AX.attr(e, kAXRoleAttribute) as? String ?? "" }
    func up(_ e: AXUIElement) -> AXUIElement? {
      guard let p = AX.attr(e, kAXParentAttribute), CFGetTypeID(p) == AXUIElementGetTypeID() else { return nil }
      return (p as! AXUIElement)
    }
    let childRole = role(child.e)
    let row: AXUIElement? = childRole == kAXRowRole ? child.e : (role(parent.e) == kAXRowRole ? parent.e : nil)
    var item = child.e
    var ancestor: AXUIElement? = parent.e
    var refusal = "no container takes its selection"
    var answered: String?   // the first write a container answered with ok and did not show
    for _ in 0..<6 {
      guard let a = ancestor else { break }
      let ar = role(a)
      if ar == kAXWindowRole || ar == kAXApplicationRole { break }
      var tries: [(String, AXUIElement)] = []
      if let row, ar == kAXTableRole || ar == kAXOutlineRole { tries.append((kAXSelectedRowsAttribute, row)) }
      if childRole == kAXCellRole { tries.append((kAXSelectedCellsAttribute, child.e)) }
      tries.append((kAXSelectedChildrenAttribute, item))
      for (attr, el) in tries where AX.settable(a, attr) {
        let r = AXCode.grade(AXUIElementSetAttributeValue(a, attr as CFString, [el] as CFArray).rawValue, write: true)
        switch r {
        case .failed, .stillRunning: return r
        case .unsupported(let why): refusal = why; continue
        case .ok:
          if (AX.attr(a, attr) as? [AXUIElement])?.contains(where: { CFEqual($0, el) }) == true { return .ok }
          refusal = "\(attr) did not take it"
          answered = answered ?? refusal
        }
      }
      item = a
      ancestor = up(a)
    }
    return answered.map(AXOutcome.answeredNotShown) ?? .unsupported(refusal)
  }
  func openMenu(window: WindowInfo) -> El? { AX.openMenu(window: window).map(El.init) }

  /// The hit element, its descendants (breadth first, up to 256, depth 8) and up to 8 ancestors, each containing the point.
  func pickCandidates(pid: Int32, at p: CGPoint) -> [(element: El, info: NodeInfo, selectable: Bool, focusable: Bool, window: UInt32?)] {
    var hit: AXUIElement?
    guard AXUIElementCopyElementAtPosition(AX.app(pid), Float(p.x), Float(p.y), &hit) == .success, let hit else { return [] }
    var out: [(El, NodeInfo, Bool, Bool, UInt32?)] = []
    var winCache: [El: UInt32?] = [:]
    func ownerWindow(_ e: AXUIElement) -> UInt32? {
      if let w = AX.element(AX.attr(e, kAXWindowAttribute)) {
        let key = El(e: w)
        if let cached = winCache[key] { return cached }
        let id = AX.owningWindowID(w)
        winCache[key] = id
        return id
      }
      return AX.owningWindowID(e)
    }
    @discardableResult
    func add(_ e: AXUIElement, always: Bool = false) -> Bool {
      guard let i = AX.info(e) else { return false }
      if !always, let f = i.frame, !f.contains(p) { return !i.secure }
      if !always, i.frame == nil { return !i.secure }
      out.append((El(e: e), i, AX.settable(e, kAXSelectedAttribute), AX.settable(e, kAXFocusedAttribute), ownerWindow(e)))
      return !i.secure
    }
    let descendHit = add(hit, always: true)
    var queue = descendHit ? AX.children(hit).map { ($0, 1) } : [], seen = 0
    while !queue.isEmpty, seen < 256 {
      let (e, d) = queue.removeFirst(); seen += 1
      let descend = add(e)
      if descend, d < 8 { queue += AX.children(e).map { ($0, d + 1) } }
    }
    var parent = AX.attr(hit, kAXParentAttribute)
    for _ in 0..<8 {
      guard let p = parent, CFGetTypeID(p) == AXUIElementGetTypeID() else { break }
      add(p as! AXUIElement)
      parent = AX.attr(p as! AXUIElement, kAXParentAttribute)
    }
    return out.map { (element: $0.0, info: $0.1, selectable: $0.2, focusable: $0.3, window: $0.4) }
  }

  // MARK: events

  private var clickGroup: Int64 = 0
  private let groupLock = NSLock()

  func post(_ ev: InputEvent, pid: Int32, window w: WindowInfo, foreground: Bool) {
    // Both foreground and hid use the real pointer. Only the runner's foreground plan activates the app.
    if foreground { return postHID(ev) }
    let src = CGEventSource(stateID: .hidSystemState)
    let skylight = slPostToPid != nil && AX.kind(pid: pid) != .appKit
    func send(_ e: CGEvent) {
      e.setIntegerValueField(.eventSourceUserData, value: TapClassifier.tag)
      e.setIntegerValueField(.eventTargetUnixProcessID, value: Int64(pid))
      if skylight, let slPostToPid { slPostToPid(pid, e) } else { e.postToPid(pid) }
    }
    func route(_ e: CGEvent, _ local: CGPoint) {
      setWindowLocation?(e, local.x, local.y)
      for f: UInt32 in [51, 91, 92] { e.setIntegerValueField(CGEventField(rawValue: f)!, value: Int64(w.id)) }
      e.setIntegerValueField(CGEventField(rawValue: 58)!, value: groupLock.withLock { clickGroup })
    }
    switch ev {
    case let .mouse(kind, button, global, local, clickState, flags):
      groupLock.withLock { if kind == .move || (kind == .down && clickState == 1) { clickGroup = Int64(bitPattern: DispatchTime.now().uptimeNanoseconds) } }
      guard let e = CGEvent(mouseEventSource: src, mouseType: mouseType(kind, button), mouseCursorPosition: global, mouseButton: button == .right ? .right : .left) else { return }
      route(e, local)
      e.flags = flags
      e.setIntegerValueField(.mouseEventClickState, value: Int64(clickState))
      e.setIntegerValueField(.mouseEventButtonNumber, value: button == .right ? 1 : 0)
      e.setIntegerValueField(.mouseEventSubtype, value: 3)
      send(e)
    case let .scroll(dx, dy, unit, global, local):
      guard let e = CGEvent(scrollWheelEvent2Source: src, units: unit == .line ? .line : .pixel, wheelCount: 2, wheel1: dy, wheel2: dx, wheel3: 0) else { return }
      e.location = global
      groupLock.withLock { clickGroup = Int64(bitPattern: DispatchTime.now().uptimeNanoseconds) }
      route(e, local)
      send(e)
    case let .key(k):
      guard let e = keyEvent(src, k) else { return }
      send(e)
    }
  }

  private func postHID(_ ev: InputEvent) {
    let src = CGEventSource(stateID: .privateState)
    src?.userData = TapClassifier.tag
    let e: CGEvent?
    switch ev {
    case let .mouse(kind, button, global, _, clickState, flags):
      e = CGEvent(mouseEventSource: src, mouseType: mouseType(kind, button), mouseCursorPosition: global, mouseButton: button == .right ? .right : .left)
      e?.flags = flags
      e?.setIntegerValueField(.mouseEventClickState, value: Int64(clickState))
    case let .scroll(dx, dy, unit, global, _):
      e = CGEvent(scrollWheelEvent2Source: src, units: unit == .line ? .line : .pixel, wheelCount: 2, wheel1: dy, wheel2: dx, wheel3: 0)
      e?.location = global
    case let .key(k):
      e = keyEvent(src, k)
    }
    guard let e else { return }
    e.setIntegerValueField(.eventSourceUserData, value: TapClassifier.tag)
    e.post(tap: .cghidEventTap)
  }

  private func mouseType(_ k: MouseKind, _ b: Button) -> CGEventType {
    switch (k, b) {
    case (.move, _): .mouseMoved
    case (.down, .left): .leftMouseDown
    case (.up, .left): .leftMouseUp
    case (.drag, .left): .leftMouseDragged
    case (.down, .right): .rightMouseDown
    case (.up, .right): .rightMouseUp
    case (.drag, .right): .rightMouseDragged
    }
  }

  private func keyEvent(_ src: CGEventSource?, _ k: KeyEventSpec) -> CGEvent? {
    guard let e = CGEvent(keyboardEventSource: src, virtualKey: k.keyCode, keyDown: k.down) else { return nil }
    e.flags = k.flags
    if let u = k.unicode {
      let utf16 = Array(u.utf16)
      utf16.withUnsafeBufferPointer { e.keyboardSetUnicodeString(stringLength: $0.count, unicodeString: $0.baseAddress) }
    }
    return e
  }

  // MARK: focus and pointer

  func elementPid(_ e: El) -> Int32? {
    var pid: pid_t = 0
    guard AXUIElementGetPid(e.e, &pid) == .success, pid > 0, pid != selfPid,
          !StatusItems.systemHosts.contains(Windows.bundle(pid)) else { return nil }
    return pid
  }
  func isMenuBar(_ w: WindowInfo) -> Bool { StatusBar.isMenuBar(w, displays: Windows.displayFrames()) }
  func appIdentity(pid: Int32) -> (app: String, bundle: String)? {
    guard let app = Windows.app(pid), !hiddenApps.contains(app.bundleIdentifier ?? "") else { return nil }
    return (app.localizedName ?? "", app.bundleIdentifier ?? "")
  }
  func focusedPid() -> Int32? { Focus.focusedPid() }
  func systemShortcuts() -> [SystemShortcuts.Entry]? { MacShortcuts.list() }
  /// The app whose menu bar is on screen, as the workspace has it, or the app in front where it names none. Read on
  /// the main thread, like the app in front (Focus.focusedPid).
  func menuBarOwner() -> Int32? {
    onMain { (NSWorkspace.shared.menuBarOwningApplication ?? NSWorkspace.shared.frontmostApplication)?.processIdentifier }
  }
  /// The first item of the bar that app `pid` names as its menu bar (AX.firstMenuBarItem). The helper is not asked:
  /// off the main thread it does not ask accessibility about itself (OwnProcess), and no act is sent into its own
  /// menu bar. It answers as an app that names no menu bar.
  func firstMenuBarItem(pid: Int32) -> (item: El?, answered: Bool) {
    guard pid > 0, pid != selfPid else { return (nil, true) }
    let first = AX.firstMenuBarItem(pid: pid)
    return (first.item.map(El.init), first.answered)
  }
  /// The element of app `pid` under a global point, by one hit test of that app and with nothing else read. An app
  /// too busy to say (cannotComplete) has not answered. Any other failure is its answer: it has nothing there. The
  /// helper is not asked, as above, and neither is the system as a whole: a hit test that lands in one of the
  /// helper's own panels would run in the helper off the main thread.
  func element(at p: CGPoint, pid: Int32) -> (element: El?, answered: Bool) {
    guard pid > 0, pid != selfPid else { return (nil, true) }
    var hit: AXUIElement?
    let err = AXUIElementCopyElementAtPosition(AX.app(pid), Float(p.x), Float(p.y), &hit)
    if AXCode.unanswered(err.rawValue) { return (nil, false) }
    return (err == .success ? hit.map(El.init) : nil, true)
  }
  func frontmostWindow(pid: Int32) -> UInt32? { Windows.frontmostWindow(pid: pid) }
  func focusedWindow(pid: Int32) -> UInt32? {
    guard let fw = AX.attr(AX.app(pid), kAXFocusedWindowAttribute), CFGetTypeID(fw) == AXUIElementGetTypeID() else { return nil }
    return AX.windowID(fw as! AXUIElement)
  }
  func ownsFocusedWindow(_ w: WindowInfo) -> Bool {
    guard let fw = AX.attr(AX.app(w.pid), kAXFocusedWindowAttribute), CFGetTypeID(fw) == AXUIElementGetTypeID() else { return false }
    let el = fw as! AXUIElement
    return AX.windowID(el) == w.id || AX.owningWindowID(el) == w.id
  }
  /// What the app says about its keyboard focus by window, asked when it names no focused window (KeyTarget.resolve).
  /// An element in a sheet or a dialog counts as its owner's, as `elementWindowID` has it; one in a menu or a
  /// popover has no window to give. The windows on screen are the ones an agent is shown.
  func keyFocus(pid: Int32) -> KeyFocus {
    let app = AX.app(pid)
    func read(_ attribute: String, _ window: (AXUIElement) -> UInt32?) -> WindowReading {
      var value: AnyObject?
      let code = AXUIElementCopyAttributeValue(app, attribute as CFString, &value).rawValue
      return WindowReading.read(code: code, window: AX.element(value).flatMap(window))
    }
    let displays = Windows.displayFrames()
    let onScreen = Windows.raw([.optionOnScreenOnly, .excludeDesktopElements]).filter {
      $0.pid == pid && $0.onscreen && $0.alpha > 0 && $0.frame.width >= 40 && $0.frame.height >= 40
        && Windows.isAppWindow($0, displays: displays)
    }.map(\.id)
    return KeyFocus(element: read(kAXFocusedUIElementAttribute) { self.elementWindowID(El(e: $0)) },
                    focused: read(kAXFocusedWindowAttribute, AX.windowID), main: read(kAXMainWindowAttribute, AX.windowID),
                    onScreen: onScreen)
  }
  func activate(pid: Int32) -> Bool { Focus.activate(pid) }
  func raise(window w: WindowInfo) -> Bool {
    if w.systemChrome { return false }
    guard let el = AX.window(w) else { return false }
    AXUIElementSetAttributeValue(el, kAXMainAttribute as CFString, kCFBooleanTrue)
    return AXUIElementPerformAction(el, kAXRaiseAction as CFString) == .success
  }
  func pointer() -> CGPoint { Focus.pointer() }
  func warp(_ p: CGPoint) { CGWarpMouseCursorPosition(p); CGAssociateMouseAndMouseCursorPosition(1) }

  func effectProbe(window w: WindowInfo, around local: CGPoint) -> (thumb: [UInt8], region: [UInt8])? {
    Capture.probe(window: w, around: local)
  }

  func glide(agent: Agent, window w: WindowInfo, to global: CGPoint?, label: String) {
    let d = overlay.glide(agent: agent, window: w, to: global, label: label)
    if d > 0 { Thread.sleep(forTimeInterval: d) }
  }

  func finishCursor(agent: Agent, interrupted: Bool) {
    overlay.hide(agent: agent.id, linger: !interrupted)
  }

  func pause(_ s: Double) { if s > 0 { Thread.sleep(forTimeInterval: s) } }

  func isFocusedSecure(pid: Int32) -> Bool { AX.focusedElement(pid: pid).map(AX.isSecure) ?? false }
  func askForWebContent(in w: WindowInfo) -> Bool { AX.askForWebContent(w, awaitPage: !w.systemChrome).settling }
  func missingPage(in w: WindowInfo, settling: Bool) -> WebContent.Missing? { AX.missingPage(w, settling: settling) }
  /// Walks up to the top looking for a browser's AXWebArea, at most ClickLadder.depth parents: a control of an
  /// app-like page sits under a dozen wrappers and more.
  func isInsideWebArea(_ e: El) -> Bool {
    var cur: AXUIElement? = e.e
    for _ in 0...ClickLadder.depth {
      guard let el = cur else { return false }
      if AX.attr(el, kAXRoleAttribute) as? String == "AXWebArea" { return true }
      guard let p = AX.attr(el, kAXParentAttribute), CFGetTypeID(p) == AXUIElementGetTypeID() else { return false }
      cur = (p as! AXUIElement)
    }
    return false
  }
  /// The panel, its button and its file views are told by the identifiers AppKit gives them, which are the same in
  /// every language. The sidebar is not one of the views: a folder selected there opens, and enables nothing.
  func openPanelIgnores(_ e: El) -> Bool {
    func identifier(_ el: AXUIElement) -> String? { AX.attr(el, kAXIdentifierAttribute) as? String }
    var cur: AXUIElement? = e.e
    var inView = false, focused = false
    var button: AXUIElement?
    for _ in 0..<16 {
      guard let el = cur else { return false }
      let id = identifier(el)
      // The button is beside the view, in the panel or in a split group on the way up to it.
      if inView, button == nil { button = AX.children(el).first { identifier($0) == "OKButton" } }
      if id == "open-panel" {
        guard inView, !focused, let button else { return false }
        return AX.attr(button, kAXEnabledAttribute) as? Bool == false
      }
      if !inView {
        // A cell can say it is focused when nothing is, so only the list and what holds it are asked.
        let role = AX.attr(el, kAXRoleAttribute) as? String
        if [kAXOutlineRole, kAXListRole, kAXBrowserRole].contains(role) { focused = focused || AX.attr(el, kAXFocusedAttribute) as? Bool == true }
        inView = ["ListView", "ColumnView", "IconView"].contains(id)
      }
      cur = AX.element(AX.attr(el, kAXParentAttribute))
    }
    return false
  }
  /// The element's own list of attribute names, which a read of the value does not show.
  func listsAttribute(_ e: El, _ attribute: String) -> Bool {
    var names: CFArray?
    guard AXUIElementCopyAttributeNames(e.e, &names) == .success else { return false }
    return (names as? [String])?.contains(attribute) == true
  }
  /// The walk toward a web area with the error of every read kept, to the top of the tree (PageWalk.inPage): nil
  /// when the app did not answer on the way, so that the element is not known to be in a page or out of one.
  func webAreaAbove(_ e: El) -> Bool? {
    PageWalk.inPage(from: e.e, role: { (el: AXUIElement) -> (code: Int32, role: String?) in
      var value: AnyObject?
      let code = AXUIElementCopyAttributeValue(el, kAXRoleAttribute as CFString, &value).rawValue
      return (code: code, role: value as? String)
    }, parent: { (el: AXUIElement) -> (code: Int32, element: AXUIElement?) in
      var value: AnyObject?
      let code = AXUIElementCopyAttributeValue(el, kAXParentAttribute as CFString, &value).rawValue
      return (code: code, element: AX.element(value))
    })
  }
  /// The same list with the error of the read kept (AttributeNames.hold): nil when it did not come.
  func attributeListed(_ e: El, _ attribute: String) -> Bool? {
    var names: CFArray?
    let code = AXUIElementCopyAttributeNames(e.e, &names).rawValue
    return AttributeNames.hold(attribute, code: code, names: names as? [String])
  }

  func triggerMenuShortcut(pid: Int32, combo: Keys.Combo, matching path: String, before press: () throws -> Void) throws -> String? {
    try AX.triggerMenuShortcut(pid: pid, combo: combo, matching: path, before: press)
  }
  func triggerMenuShortcut(pid: Int32, combo: Keys.Combo, before press: () throws -> Void) throws -> String? {
    try AX.triggerMenuShortcut(pid: pid, combo: combo, before: press)
  }
  /// The first item of the bar that the app of `e` names as its menu bar (AX.firstMenuBarItem). The app is the
  /// process the element itself belongs to, not the one of the window it was reached through: a status item is
  /// reached through the menu bar's own window. The helper's own elements are in no app's menu bar, and the helper
  /// does not ask itself.
  func firstMenuBarItem(appOf e: El) -> (item: El?, answered: Bool) {
    var pid: pid_t = 0
    guard AXUIElementGetPid(e.e, &pid) == .success, pid > 0, pid != selfPid else { return (nil, true) }
    let first = AX.firstMenuBarItem(pid: pid)
    return (first.item.map(El.init), first.answered)
  }
  func pasteText(_ text: String, pid: Int32, before press: () throws -> Void) throws -> String? {
    try AX.pasteText(text, pid: pid, before: press)
  }
  func pasteText(_ text: String, pid: Int32, restoration: (String) -> Void, before press: () throws -> Void) throws -> String? {
    try AX.pasteText(text, pid: pid, restoration: restoration, before: press)
  }
  func pasteText(_ text: String, pid: Int32, restoration: (String) -> Void, before press: () throws -> Void,
                 landed: (_ answered: () -> Bool) -> Bool) throws -> String? {
    try AX.pasteText(text, pid: pid, restoration: restoration, before: press, landed: landed)
  }
}
