import Foundation

extension Runner {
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
        var path = [label], current = element
        for _ in 0..<15 {
          try checkTime()
          guard let parent = platform.parent(current) else { break }
          guard let item = platform.info(parent) else { throw ScreenError(.staleRef) }
          if item.role == "AXMenuItem" || item.role == "AXMenuBarItem" {
            path.insert(try metadata(item.label), at: 0)
          } else if item.role != "AXMenu" { break }
          current = parent
        }
        result["menuPath"] = path
      }
      return result
    }
    func target(_ t: Target) throws -> JSON {
      try checkTime()
      switch t {
      case .ref(let ref):
        let (element, node) = try live(ref, window: w, generation: generation)
        var result = try facts(element, node)
        result["ref"] = ref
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
      } else if a.op == .type { throw ScreenError(.staleRef, "no live typing target") }
    }
    if let end = a.to { result["destination"] = try target(end) }
    if a.op == .keys {
      guard (1...16).contains(a.keys.count) else { throw ScreenError(.badRequest, "describe needs 1 to 16 keys") }
      result["keys"] = a.keys.map(Keys.display)
      let commands = a.keys.filter { $0.mods.contains(.cmd) }
      guard commands.isEmpty || a.keys.count == 1 else { throw ScreenError(.badRequest, "send menu shortcuts separately") }
      if let combo = commands.first, let hit = platform.menuEquivalent(pid: w.pid, combo: combo) {
        result["menuPath"] = try hit.path.components(separatedBy: " > ").map(metadata)
      }
    }
    try checkTime()
    if let host = platform.documentHost(w) { result["browserHost"] = try metadata(host) }
    try checkTime()
    guard generation == refs.generation(w.id) else { throw ScreenError(.staleGeneration) }
    return result
  }
}
