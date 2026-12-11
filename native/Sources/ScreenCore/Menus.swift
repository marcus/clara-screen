// Menu key equivalents. A background app drops Cmd key events posted to its process (AppKit matches menu equivalents
// only for the key app), so a Cmd combo is first looked up in the app's menu bar and pressed there through
// accessibility. AXMenuItemCmdModifiers is Apple's kAXMenuItemModifier* mask: 0 is Command alone; Shift 1, Option 2,
// Control 4, and 8 means no Command.
import Foundation

public struct MenuShortcut: Equatable {
  public var char: String?      // AXMenuItemCmdChar, usually upper case ("S")
  public var virtualKey: Int?   // AXMenuItemCmdVirtualKey, when the equivalent is not a character
  public var modifiers: Int     // AXMenuItemCmdModifiers
  public static let shift = 1, option = 2, control = 4, noCommand = 8

  public init(char: String? = nil, virtualKey: Int? = nil, modifiers: Int = 0) {
    self.char = char; self.virtualKey = virtualKey; self.modifiers = modifiers
  }

  /// Key equivalents that are not printable: AppKit's function-key characters and control characters.
  static let specialChars: [Character: UInt16] = {
    var m: [Character: UInt16] = [
      "\r": 36, "\u{3}": 76, "\t": 48, " ": 49, "\u{8}": 51, "\u{7F}": 51, "\u{1B}": 53,
      "\u{F700}": 126, "\u{F701}": 125, "\u{F702}": 123, "\u{F703}": 124,
      "\u{F728}": 117, "\u{F729}": 115, "\u{F72B}": 119, "\u{F72C}": 116, "\u{F72D}": 121,
    ]
    let fkeys: [UInt16] = [122, 120, 99, 118, 96, 97, 98, 100, 101, 109, 103, 111]
    for (i, k) in fkeys.enumerated() { m[Character(UnicodeScalar(0xF704 + i)!)] = k }
    return m
  }()
  static let keyNames: [UInt16: String] = [
    36: "return", 76: "enter", 48: "tab", 49: "space", 51: "delete", 53: "escape", 117: "forwarddelete",
    115: "home", 119: "end", 116: "pageup", 121: "pagedown", 123: "left", 124: "right", 125: "down", 126: "up",
    122: "f1", 120: "f2", 99: "f3", 118: "f4", 96: "f5", 97: "f6", 98: "f7", 100: "f8", 101: "f9", 109: "f10", 103: "f11", 111: "f12",
  ]

  /// The combination that presses this equivalent, for checking it against the session shortcuts; nil when it has no
  /// key Keys knows.
  var combo: Keys.Combo? {
    var mods: [Modifier] = []
    if modifiers & Self.noCommand == 0 { mods.append(.cmd) }
    if modifiers & Self.shift != 0 { mods.append(.shift) }
    if modifiers & Self.option != 0 { mods.append(.opt) }
    if modifiers & Self.control != 0 { mods.append(.ctrl) }
    if let k = namedKeyCode { return Keys.Combo(mods: mods, keyCode: k, char: nil) }
    guard let c = char?.lowercased(), c.count == 1, let ch = c.first else { return nil }
    let key: Character = ch == "+" ? "=" : ch
    return Keys.chars[key].map { Keys.Combo(mods: mods, keyCode: $0, char: String(key)) }
  }

  /// The key's code when it is a named key: from a special character, else the virtual key, which apps set beside a
  /// display glyph for keys like Escape (Finder's Force Quit: char "⎋", virtual key 53).
  /// A typeable character wins over a virtual key some apps report beside it, so "s" stays "s" and is matched by
  /// character (keyboard layouts move key codes, not characters).
  var namedKeyCode: UInt16? {
    if let c = char, c.count == 1 {
      if let k = Self.specialChars[c.first!] { return k }
      if let l = c.lowercased().first, l == "+" || Keys.chars[l] != nil { return nil }
    }
    if let v = virtualKey, v >= 0, v <= 0xFFFF { return UInt16(v) }
    return nil
  }

  /// Core sends "cmd++" as the = key ("plus"), which is how Zoom In's "+" equivalent is pressed.
  static func sameChar(_ a: String, _ b: String) -> Bool {
    func n(_ s: String) -> String { let l = s.lowercased(); return l == "+" ? "=" : l }
    return n(a) == n(b)
  }

  /// Whether pressing `combo` would trigger this equivalent. Session shortcuts still match here; MenuShortcuts.find
  /// is what refuses them.
  public func matches(_ combo: Keys.Combo) -> Bool {
    if combo.mods.contains(.fn) { return false }
    var want = 0
    if combo.mods.contains(.shift) { want |= Self.shift }
    if combo.mods.contains(.opt) { want |= Self.option }
    if combo.mods.contains(.ctrl) { want |= Self.control }
    if !combo.mods.contains(.cmd) { want |= Self.noCommand }
    guard want == modifiers else { return false }
    if let k = namedKeyCode { return k == combo.keyCode }
    if let c = char, !c.isEmpty, let cc = combo.char { return Self.sameChar(c, cc) }
    return false
  }

  /// "cmd+shift+s", in the order Keys.parseCombo reads.
  public var display: String {
    var parts: [String] = []
    if modifiers & Self.control != 0 { parts.append("ctrl") }
    if modifiers & Self.option != 0 { parts.append("opt") }
    if modifiers & Self.shift != 0 { parts.append("shift") }
    if modifiers & Self.noCommand == 0 { parts.append("cmd") }
    if let k = namedKeyCode { parts.append(Self.keyNames[k] ?? "key\(k)") }
    else if let c = char, !c.isEmpty { parts.append(c.lowercased()) }
    else { return "" }
    return parts.joined(separator: "+")
  }
}

public enum MenuShortcuts {
  /// The first enabled menu item under a menu bar whose key equivalent `combo` triggers, with its path of titles
  /// ("Edit > Select All"). A session shortcut (log out, Force Quit, lock screen, Empty Trash, by modifier superset)
  /// finds nothing, so the menu route cannot press what the key route refuses. Disabled menus are skipped with their items, and so is the Apple menu (Lock Screen,
  /// Force Quit), which no window's shortcut should reach.
  public static func find<S: AXSource>(root: S.Element, source: S, combo: Keys.Combo, maxNodes: Int = 6000) -> (element: S.Element, path: String)? {
    if Keys.blockedReason(combo) != nil { return nil }
    var visited = 0
    var seen: Set<S.Element> = [root]
    func walk(_ e: S.Element, path: [String], depth: Int) -> (S.Element, String)? {
      for c in source.children(e) where seen.insert(c).inserted {
        visited += 1
        if visited > maxNodes || depth > 12 { return nil }
        let i = source.info(c)
        if !i.enabled { continue }
        if AXTree.isAppleMenu(i) { continue }
        let titled = (i.role == "AXMenuBarItem" || i.role == "AXMenuItem") && !i.label.isEmpty
        let p = titled ? path + [i.label] : path
        // An item whose own equivalent is a session shortcut (Finder's Empty Trash, a Log Out outside the Apple menu)
        // is never pressed, whatever combination reached it.
        if i.role == "AXMenuItem", let s = i.shortcut, s.matches(combo), !(s.combo.map { Keys.blockedReason($0) != nil } ?? false) {
          return (c, p.joined(separator: " > "))
        }
        if let hit = walk(c, path: p, depth: depth + 1) { return hit }
      }
      return nil
    }
    return walk(root, path: [], depth: 0)
  }
}

/// Set-of-Marks: small ref badges drawn on a capture, placed so they stay inside the image and never pile up.
public enum Marks {
  public struct Badge: Equatable {
    public let ref: String
    public let rect: CGRect      // image pixels, top-left origin
    public init(ref: String, rect: CGRect) { self.ref = ref; self.rect = rect }
  }

  /// Places one badge per target (image pixels, top-left origin), trying the target's top-left corner inside, then
  /// just above it, its top-right and its bottom-left; each clamped inside the image. A badge that would cover more
  /// than `maxOverlap` of itself with one already placed is skipped, so the marks stay legible.
  public static func layout(_ targets: [(ref: String, rect: CGRect)], image: CGSize, size: (String) -> CGSize,
                            maxOverlap: CGFloat = 0.25) -> [Badge] {
    let bounds = CGRect(origin: .zero, size: image)
    var placed: [Badge] = []
    for t in targets {
      let vis = t.rect.intersection(bounds)
      guard !vis.isNull, vis.width >= 1, vis.height >= 1 else { continue }
      let s = size(t.ref)
      guard s.width <= image.width, s.height <= image.height else { continue }
      let candidates = [
        CGPoint(x: vis.minX + 1, y: vis.minY + 1),
        CGPoint(x: vis.minX, y: vis.minY - s.height - 1),
        CGPoint(x: vis.maxX - s.width - 1, y: vis.minY + 1),
        CGPoint(x: vis.minX + 1, y: vis.maxY - s.height - 1),
      ]
      for c in candidates {
        let r = clamp(CGRect(origin: c, size: s), in: bounds)
        let worst = placed.map { area(r.intersection($0.rect)) }.max() ?? 0
        if worst <= maxOverlap * area(r) { placed.append(Badge(ref: t.ref, rect: r)); break }
      }
    }
    return placed
  }

  static func clamp(_ r: CGRect, in b: CGRect) -> CGRect {
    CGRect(x: min(max(r.minX, b.minX), b.maxX - r.width), y: min(max(r.minY, b.minY), b.maxY - r.height), width: r.width, height: r.height)
  }
  static func area(_ r: CGRect) -> CGFloat { r.isNull ? 0 : r.width * r.height }

  /// A global frame in a shot's pixels: `frame` is what the shot covers in global points, `scale` its pixels per point.
  public static func toPixels(_ r: CGRect, frame: CGRect, scale: Double) -> CGRect {
    let s = CGFloat(scale)
    return CGRect(x: (r.minX - frame.minX) * s, y: (r.minY - frame.minY) * s, width: r.width * s, height: r.height * s)
  }
}
