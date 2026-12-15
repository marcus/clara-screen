import Foundation

extension Runner {
  /// What a menu bar and its menus are made of: shown along the top of the screen, not in the window.
  static var menuRoles: Set<String> { ["AXMenuBar", "AXMenuBarItem", "AXMenu", "AXMenuItem"] }

  /// Whether an act may still go to what it was approved on: the facts read now against the facts the host was
  /// shown, which are equal but for `offscreen`. That one says whether the person could see the element, and it is
  /// held one way only. Approved in view (`false`), the act is not sent to an element that has since left the view:
  /// nobody was told. Approved out of view (`true`), it goes wherever the element is now, so a person who scrolled
  /// to look at it before answering has not undone the answer. A host from before the fact was told sends none, and
  /// is held to the facts it knows.
  static func unchanged(_ current: JSON, since approved: JSON) -> Bool {
    func held(_ now: JSON, _ then: JSON) -> (now: JSON, then: JSON)? {
      if then["offscreen"] as? Bool == false, now["offscreen"] as? Bool == true { return nil }
      var now = now, then = then
      now["offscreen"] = nil
      then["offscreen"] = nil
      return (now, then)
    }
    guard var (now, then) = held(current, approved) else { return false }
    if let end = now["destination"] as? JSON, let was = then["destination"] as? JSON {
      guard let ends = held(end, was) else { return false }
      now["destination"] = ends.now
      then["destination"] = ends.then
    }
    return NSDictionary(dictionary: now).isEqual(to: then)
  }

  /// Read-only companion to act. Called again under the app lock before dispatch.
  public func describe(_ a: ActRequest, expectedPid: Int? = nil, expectedBundle: String? = nil) throws -> JSON {
    let deadline = Date().addingTimeInterval(2)
    func checkTime() throws {
      if Date() >= deadline { throw ScreenError(.timeout, "target read timed out") }
    }
    guard !platform.isLocked() else { throw ScreenError(.locked) }
    guard let w = platform.window(a.window), !w.systemChrome || a.systemChrome else { throw ScreenError(.noWindow) }
    guard !w.minimized else { throw ScreenError(.minimized) }
    guard !platform.isHidden(bundle: w.bundle) else { throw ScreenError(.hiddenApp) }
    guard expectedPid == nil || expectedPid == Int(w.pid), expectedBundle == nil || expectedBundle == w.bundle else {
      throw ScreenError(.staleGeneration, "window owner changed")
    }
    let generation = refs.observe(w.id, size: w.frame.size).generation
    if let expected = a.generation, expected != generation { throw ScreenError(.staleGeneration) }
    func metadata(_ value: String) throws -> String {
      guard value.utf16.count <= 512 else { throw ScreenError(.failed, "target metadata is too long") }
      // A browser can use its URL as the window title or the label of a link.
      let path = #"(?:^|\s)(?:[^\s/]+\.[^\s/]+)?/\S"#
      if value.contains("://") || value.range(of: path, options: .regularExpression) != nil { return "" }
      return value
    }
    func facts(_ element: P.Element, _ node: NodeInfo) throws -> JSON {
      try checkTime()
      if let pid = platform.elementPid(element), pid != w.pid { throw ScreenError(.staleRef, "different element owner") }
      let windows = platform.elementWindowIDs(element)
      if !w.systemChrome && !windows.isEmpty && !windows.contains(w.id) && platform.sheetHost(element) != w.id {
        throw ScreenError(.staleRef, "different target window")
      }
      let label = try metadata(node.secure ? "" : AXTree.displayLabel(node))
      var result: JSON = ["role": try metadata(node.role), "label": label, "secure": node.secure]
      if node.role == "AXMenuItem" || node.role == "AXMenuBarItem" {
        result["menuPath"] = try menuItemsAbove(element, step: checkTime).map { try metadata($0.info.label) } + [label]
      }
      return result
    }
    /// Whether the element is out of view, by the test a read marks a line `offscreen` by (`AXTree.inView`): the
    /// person asked to approve an act cannot look at what it goes to. Said either way, so the act can be held to
    /// it. Not said of a menu bar or a menu, which are not in the window.
    func away(_ element: P.Element, _ node: NodeInfo) -> Bool? {
      if Self.menuRoles.contains(node.role) { return nil }
      return AXTree.inView(node.frame, viewport: w.frame, above: parents(of: element, until: deadline)) == false
    }
    func target(_ t: Target) throws -> JSON {
      try checkTime()
      switch t {
      case .ref(let ref):
        let (element, node) = try live(ref, window: w, generation: generation)
        var result = try facts(element, node)
        result["ref"] = ref
        if let away = away(element, node) { result["offscreen"] = away }
        return result
      case .point:
        guard let global = try point(t, element: nil, window: w),
              let hit = platform.policyHit(w, at: global), case .ok(let node) = platform.liveInfo(hit.element) else {
          throw ScreenError(.staleRef, "no live target at point")
        }
        var result = try facts(hit.element, node)
        if !node.secure && !hit.labels.isEmpty { result["pointLabels"] = try hit.labels.map(metadata) }
        return result
      }
    }

    var result: JSON = ["window": Int(w.id), "bundle": w.bundle, "pid": Int(w.pid),
                        "generation": generation, "title": try metadata(w.title)]
    if a.op == .keys && a.target != nil {
      throw ScreenError(.badRequest, "key input needs the focused target")
    }
    if let t = a.target {
      result.merge(try target(t)) { _, new in new }
    } else if a.op == .type || a.op == .keys {
      if let focused = platform.focusedElement(pid: w.pid) {
        guard case .ok(let node) = platform.liveInfo(focused) else { throw ScreenError(.staleRef) }
        result.merge(try facts(focused, node)) { _, new in new }
        // Text and keys go to the element that has the keyboard, wherever the window has scrolled it.
        if let away = away(focused, node) { result["offscreen"] = away }
      } else if a.op == .type { throw ScreenError(.staleRef, "no live typing target") }
    }
    if let end = a.to { result["destination"] = try target(end) }
    if a.op == .keys {
      guard (1...16).contains(a.keys.count) else { throw ScreenError(.badRequest, "describe needs 1 to 16 keys") }
      result["keys"] = a.keys.map(Keys.display)
      let commands = a.keys.filter { $0.mods.contains(.cmd) }
      guard commands.isEmpty || a.keys.count == 1 else { throw ScreenError(.badRequest, "send menu shortcuts separately") }
      if let combo = commands.first {
        switch platform.menuEquivalent(pid: w.pid, combo: combo) {
        case .item(let path, _): result["menuPath"] = try path.components(separatedBy: " > ").map(metadata)
        case .unlisted: break
        // What the keys would press is not known, so there is nothing to show whoever approves them, and nothing
        // to hold the act to. The act itself would be refused for the same reason (Runner.menuUnread).
        case .unread: throw ScreenError(.timeout, "the menu bar was not read to the end, so what the shortcut presses is not known")
        }
      }
    }
    try checkTime()
    if let host = platform.documentHost(w) { result["browserHost"] = try metadata(host) }
    try checkTime()
    guard generation == refs.generation(w.id) else { throw ScreenError(.staleGeneration) }
    return result
  }
}
