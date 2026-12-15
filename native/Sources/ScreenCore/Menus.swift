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

  /// Whether pressing `combo` would trigger this equivalent. Session shortcuts still match here; MenuShortcuts.search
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
  /// Why a search ended before it had read every menu.
  public enum Unread: Equatable {
    case silent   // the app left a read unanswered: an item's attributes, or the items of a menu
    case slow     // the search's time ran out
    case large    // the menu bar has more elements than one search reads
  }

  /// What a search of a menu bar for a key equivalent came to. A bar that was not read to the end is kept apart
  /// from one that lists no such item, so an app that is busy, or has more menus than a search reads, never reads
  /// as an app with no command for the keys.
  public enum Search<Element: Equatable>: Equatable {
    case found(element: Element, path: String)
    case unlisted         // every menu was read, and no enabled item has the equivalent
    case unread(Unread)   // some menu was not read, and may list it
  }

  /// One search reads at most this many elements.
  public static let maxNodes = 6000
  /// And starts no read after this long, which is what a read of the menu bar gets. A read the app does not answer
  /// costs its messaging timeout, so a search of an app that has stopped answering ends after a few of them.
  public static let budget: TimeInterval = 6

  /// Searches a menu bar for the enabled menu item whose key equivalent `combo` triggers, with its path of titles
  /// ("Edit > Select All"). A session shortcut (log out, Force Quit, lock screen, Empty Trash, by modifier superset)
  /// is listed nowhere for this search, so the menu route cannot press what the key route refuses. Disabled menus
  /// are skipped with their items, and so is the Apple menu (Lock Screen, Force Quit), which no window's shortcut
  /// should reach. The Apple menu is the first item of the bar, whatever it is titled there, and any item titled
  /// "Apple" (AXTree.isAppleMenu). The first item is passed by before anything is asked of it, so `root` is to be
  /// the app's menu bar itself.
  ///
  /// The bar is read level by level: the menus' own items before any submenu, and a submenu's items before what is
  /// under them. An app may build a closed menu only when the menu is asked for its items, and a submenu that it
  /// fills from elsewhere can then be slow to answer, or keep the app busy. A command of the first level is found
  /// before any submenu is asked. Of two items with the same equivalent the one nearer the bar is found, and of two
  /// at one level the first in menu order.
  ///
  /// With nothing found, a search that ended at `maxNodes` elements or after `budget` seconds says `unread`, and so
  /// does one in which the app left a read unanswered (`AXSource.unanswered`): the item may be where it did not look.
  public static func search<S: AXSource>(root: S.Element, source: S, combo: Keys.Combo, maxNodes: Int = MenuShortcuts.maxNodes,
                                         budget: TimeInterval = MenuShortcuts.budget, now: () -> Date = Date.init) -> Search<S.Element> {
    if Keys.blockedReason(combo) != nil { return .unlisted }
    let deadline = now().addingTimeInterval(budget), unansweredBefore = source.unanswered
    // The time ran out. An app that left a read unanswered is the likelier cause than one with many menus.
    func outOfTime() -> Search<S.Element> { .unread(source.unanswered > unansweredBefore ? .silent : .slow) }
    var visited = 0
    var seen: Set<S.Element> = [root]
    var level: [(element: S.Element, path: [String])] = [(root, [])]
    while !level.isEmpty {
      var below: [(element: S.Element, path: [String])] = []
      for (e, path) in level {
        if now() >= deadline { return outOfTime() }
        for (place, c) in source.children(e).enumerated() where seen.insert(c).inserted {
          if e == root, place == 0 { continue }
          visited += 1
          if visited > maxNodes { return .unread(.large) }
          if now() >= deadline { return outOfTime() }
          let i = source.info(c)
          if !i.enabled { continue }
          if AXTree.isAppleMenu(i) { continue }
          let titled = (i.role == "AXMenuBarItem" || i.role == "AXMenuItem") && !i.label.isEmpty
          let p = titled ? path + [i.label] : path
          // An item whose own equivalent is a session shortcut (Finder's Empty Trash, a Log Out outside the Apple menu)
          // is never pressed, whatever combination reached it.
          if i.role == "AXMenuItem", let s = i.shortcut, s.matches(combo), !(s.combo.map { Keys.blockedReason($0) != nil } ?? false) {
            return .found(element: c, path: p.joined(separator: " > "))
          }
          below.append((c, p))
        }
      }
      level = below
    }
    return source.unanswered > unansweredBefore ? .unread(.silent) : .unlisted
  }

  /// The item `search` finds, for a caller that presses it: nil where no menu lists the equivalent, and where the
  /// bar was not read to the end. Either way there is no item to press.
  public static func find<S: AXSource>(root: S.Element, source: S, combo: Keys.Combo, maxNodes: Int = MenuShortcuts.maxNodes) -> (element: S.Element, path: String)? {
    if case .found(let element, let path) = search(root: root, source: source, combo: combo, maxNodes: maxNodes) { return (element, path) }
    return nil
  }
}

/// What an app's menu bar says of a key combination: the menu item that has it, and whether that item or a menu
/// above it is disabled; that no menu lists it; or that the bar was not read to the end, so that a menu may list it.
public enum MenuEquivalent: Equatable {
  case item(path: String, disabled: Bool)
  case unlisted
  case unread(MenuShortcuts.Unread)

  /// The item, where the bar lists one.
  public var item: (path: String, disabled: Bool)? {
    if case .item(let path, let disabled) = self { return (path, disabled) }
    return nil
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
