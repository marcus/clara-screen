// Matching a window-server window to an accessibility window when the app does not tie the two together.
// Cross-platform toolkits (wxWidgets, as in Audacity's discard dialog) can show a modal dialog the window server
// lists while _AXUIElementGetWindow fails for its accessibility element, or answers for none of the app's windows.
import CoreGraphics
import Foundation

public enum WindowMatch {
  public static func isWindow(role: String, subrole: String) -> Bool {
    role == "AXWindow" || AXTree.dialogRoles.contains(role) || AXTree.dialogRoles.contains(subrole)
  }

  /// Search AXSheets first. Liveness checks stop there. A read can also follow AXChildren
  /// because AppKit sometimes exposes an attached sheet only as a child of its parent.
  public static func hierarchy<E: Hashable>(roots: [E], target: UInt32, number: (E) -> UInt32?,
                                             sheets: (E) -> [E], children: (E) -> [E], isWindow: (E) -> Bool,
                                             scanChildren: Bool = true, applicationWindows: () -> [E] = { [] })
    -> (exact: E?, candidates: [E]) {
    var seen = Set<E>()
    var queue: [(element: E, depth: Int)] = []
    var exact: E?
    func add(_ e: E, depth: Int) {
      guard exact == nil, queue.count < 96, seen.insert(e).inserted else { return }
      queue.append((e, depth))
      if number(e) == target { exact = e }
    }
    for root in roots { add(root, depth: 0) }
    // Each new window's sheets take priority over more child scans. Each edge list is read once.
    var nextSheet = 0, nextChild = 0
    var checkedApplication = false
    while exact == nil && queue.count < 96 {
      if nextSheet < queue.count {
        let (e, depth) = queue[nextSheet]; nextSheet += 1
        guard depth < 6 else { continue }
        for sheet in sheets(e).prefix(8) { add(sheet, depth: depth + 1) }
      } else if !scanChildren {
        break
      } else if !checkedApplication {
        checkedApplication = true
        for root in applicationWindows() { add(root, depth: 0) }
      } else if nextChild < queue.count {
        let (e, depth) = queue[nextChild]; nextChild += 1
        guard depth < 6 else { continue }
        for c in children(e).prefix(48) where !seen.contains(c) && isWindow(c) {
          add(c, depth: depth + 1)
          if exact != nil { break }
        }
      } else {
        break
      }
    }
    return (exact, queue.map(\.element))
  }

  /// AppKit can keep the AXSheet's backing window offscreen and draw it in a separate window
  /// with a uniform transparent border. Only a unique host of the same app can stand in for it.
  public static func sheetHost(backing: UInt32, parent: UInt32, frame: CGRect, windows: [WindowInfo]) -> UInt32? {
    guard !frame.isEmpty, let sheet = windows.first(where: { $0.id == backing }), !sheet.onscreen,
          abs(sheet.frame.minX - frame.minX) <= 1, abs(sheet.frame.minY - frame.minY) <= 1,
          abs(sheet.frame.maxX - frame.maxX) <= 1, abs(sheet.frame.maxY - frame.maxY) <= 1,
          windows.contains(where: { $0.id == parent && $0.pid == sheet.pid && $0.onscreen && $0.frame.intersects(frame) })
    else { return nil }
    let hosts = windows.filter { w in
      guard w.pid == sheet.pid, w.onscreen, w.id != parent, w.frame.contains(frame) else { return false }
      let pad = frame.minX - w.frame.minX
      return pad > tolerance && pad <= 100 && abs(frame.minY - w.frame.minY - pad) <= 1
        && abs(w.frame.maxX - frame.maxX - pad) <= 1 && abs(w.frame.maxY - frame.maxY - pad) <= 1
    }
    return hosts.count == 1 ? hosts.first?.id : nil
  }

  /// Some visible dialog numbers have no AX root. Only suggest a visible sibling with a sheet,
  /// never borrow its refs. If several have sheets, only a matching sheet frame can disambiguate.
  public static func sheetParent(of target: WindowInfo, among windows: [WindowInfo],
                                 sheets: (WindowInfo) -> [CGRect?]) -> UInt32? {
    guard !target.systemChrome else { return nil }
    var candidates = Set<UInt32>(), matching = Set<UInt32>()
    for w in windows where w.pid == target.pid && w.id != target.id && w.onscreen && !w.minimized && !w.systemChrome {
      for frame in sheets(w) {
        candidates.insert(w.id)
        if let frame, sameFrame(frame, target.frame) { matching.insert(w.id) }
      }
    }
    if matching.count == 1 { return matching.first }
    return candidates.count == 1 ? candidates.first : nil
  }

  /// One accessibility window, sheet or dialog of the app. `windowID` is what the element says its window number
  /// is, nil when it cannot say. `claimedElsewhere`: that number belongs to another live window of the app, so the
  /// element is certainly not the one looked for.
  public struct Candidate: Equatable {
    public var frame: CGRect?
    public var title: String
    public var windowID: UInt32?
    public var claimedElsewhere: Bool
    public init(frame: CGRect?, title: String = "", windowID: UInt32? = nil, claimedElsewhere: Bool = false) {
      self.frame = frame; self.title = title; self.windowID = windowID; self.claimedElsewhere = claimedElsewhere
    }
  }

  public static let minIoU: CGFloat = 0.85
  public static let tolerance: CGFloat = 12

  /// Intersection over union of two rects; 0 when either is empty.
  public static func iou(_ a: CGRect, _ b: CGRect) -> CGFloat {
    guard a.width > 0, a.height > 0, b.width > 0, b.height > 0 else { return 0 }
    let i = a.intersection(b)
    guard !i.isNull else { return 0 }
    let inter = i.width * i.height
    return inter / (a.width * a.height + b.width * b.height - inter)
  }

  /// Whether two frames are the same window's: they overlap almost wholly, or their centers and sizes agree within
  /// `tolerance` points (a window server frame can include a border the accessibility frame leaves out).
  public static func sameFrame(_ a: CGRect, _ b: CGRect) -> Bool {
    guard a.width > 0, a.height > 0, b.width > 0, b.height > 0 else { return false }
    if iou(a, b) >= minIoU { return true }
    return abs(a.midX - b.midX) <= tolerance && abs(a.midY - b.midY) <= tolerance
      && abs(a.width - b.width) <= tolerance && abs(a.height - b.height) <= tolerance
  }

  /// The index of the candidate that is the window with `frame` and `title`, or nil. Never one that says it is
  /// another live window. By frame first: the closest overlap wins, and two that fit equally well (stacked windows
  /// of one size) are told apart by the title, or left unmatched. Then by an exact, non-empty title only one
  /// candidate carries. A wrong match would aim an agent's input at another window, so a doubt is no match.
  public static func pick(frame: CGRect, title: String, candidates: [Candidate]) -> Int? {
    let open = candidates.enumerated().filter { !$0.element.claimedElsewhere }
    let byFrame = open.filter { c in c.element.frame.map { sameFrame($0, frame) } ?? false }
    if byFrame.count == 1 { return byFrame[0].offset }
    if byFrame.count > 1 {
      if !title.isEmpty {
        let titled = byFrame.filter { $0.element.title == title }
        if titled.count == 1 { return titled[0].offset }
        if titled.count > 1 { return nil }
      }
      let scored = byFrame.map { ($0.offset, iou($0.element.frame!, frame)) }.sorted { $0.1 > $1.1 }
      return scored[0].1 - scored[1].1 > 0.05 ? scored[0].0 : nil
    }
    guard !title.isEmpty else { return nil }
    let titled = open.filter { $0.element.title == title }
    return titled.count == 1 ? titled[0].offset : nil
  }

  /// Whether `element` sits inside a dialog surface (`AXTree.isDialog`) that is currently attached
  /// inside `hostRoot`'s own live accessibility tree (outside web content).
  ///
  /// Chromium Views (Chrome, Electron) exposes tab-modal dialogs (`window.alert`, `window.confirm`,
  /// `window.prompt`) as an `AXGroup` with subrole `AXApplicationDialog` directly in the parent
  /// browser window's `AXChildren`, while upward `AXParent` and `AXWindow` point only to the
  /// dialog's own child `AXWindow` (`AXUnknown`) and then `AXApplication`. Because the downward
  /// tree read emits refs for those controls under the host window, liveness checks verify live
  /// that the element's enclosing dialog is still attached under `hostRoot`.
  public static func attachedDialog<E: Hashable>(
    element: E,
    hostRoot: E,
    hostWindowID: UInt32,
    parent: (E) -> E?,
    role: (E) -> (role: String, subrole: String)?,
    windowID: (E) -> UInt32?,
    children: (E) -> [E]
  ) -> Bool {
    // 1. Walk up from `element` to its enclosing dialog surface. Stop at any web area, menu,
    //    popover, application, or non-dialog window so an ordinary element of another window
    //    (or an ARIA dialog inside another window's web page) is never accepted.
    var cur: E? = element
    var seenUp: Set<E> = []
    var dialog: E?
    for _ in 0..<32 {
      guard let e = cur, seenUp.insert(e).inserted else { break }
      guard let rs = role(e) else { return false }
      if rs.role == "AXWebArea" || rs.role == "AXApplication"
        || rs.role == "AXMenu" || rs.role == "AXMenuItem" || rs.role == "AXMenuBar"
        || rs.role == "AXPopover" || rs.subrole == "AXPopover" {
        return false
      }
      if AXTree.isDialog(NodeInfo(role: rs.role, subrole: rs.subrole)) {
        dialog = e
        break
      }
      if rs.role == "AXWindow" { return false }
      cur = parent(e)
    }
    guard let dialog else { return false }
    // Verify the dialog itself is not inside a web area.
    var above: E? = parent(dialog)
    for _ in 0..<16 {
      guard let e = above, seenUp.insert(e).inserted else { break }
      guard let rs = role(e) else { break }
      if rs.role == "AXWebArea" { return false }
      if rs.role == "AXWindow" || rs.role == "AXApplication" { break }
      above = parent(e)
    }
    let dialogWid = windowID(dialog)
    // 2. Bounded shallow BFS downward from `hostRoot` (never descending into web content,
    //    menus, scrollable containers, tab strips, or unrelated windows) to confirm `dialog`
    //    is live in `hostRoot`'s tree right now.
    let skipDescend: Set<String> = [
      "AXWebArea", "AXMenu", "AXMenuBar", "AXScrollArea", "AXTable", "AXOutline", "AXList", "AXBrowser", "AXTabGroup",
    ]
    var seenDown: Set<E> = [hostRoot]
    var queue: [(e: E, depth: Int)] = [(hostRoot, 0)]
    var head = 0
    while head < queue.count, head < 64 {
      let (node, depth) = queue[head]; head += 1
      guard depth < 6 else { continue }
      for child in children(node).prefix(48) {
        if child == dialog { return true }
        guard seenDown.count < 64, seenDown.insert(child).inserted else { continue }
        if let wid = windowID(child), wid != hostWindowID, wid != dialogWid { continue }
        guard let rs = role(child), !skipDescend.contains(rs.role) else { continue }
        queue.append((child, depth + 1))
      }
    }
    return false
  }
}

/// The optional `app` filter of the `windows` op: a trimmed, case-insensitive substring of an app's name, its bundle
/// id, or the app an Open or Save panel is shown for.
public enum WindowFilter {
  /// The filter to apply, or nil for none (absent, or only whitespace).
  public static func normalize(_ s: String?) -> String? {
    guard let t = s?.trimmingCharacters(in: .whitespacesAndNewlines), !t.isEmpty else { return nil }
    return t
  }
  /// Open and quit poll one bundle. Keep panel candidates for the caller to match by host app.
  public static func candidate(bundle: String, owner: String?, onscreen: Bool, onScreenOnly: Bool) -> Bool {
    if onScreenOnly && !onscreen { return false }
    guard let owner else { return true }
    return bundle.caseInsensitiveCompare(owner) == .orderedSame ||
      bundle.caseInsensitiveCompare(Stacking.openSavePanelBundle) == .orderedSame
  }

  public static func matches(_ filter: String, app: String, bundle: String, panelFor: String?) -> Bool {
    [app, bundle, panelFor ?? ""].contains { $0.range(of: filter, options: [.caseInsensitive, .diacriticInsensitive]) != nil }
  }
}
