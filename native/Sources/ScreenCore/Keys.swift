// Key combinations ("cmd+s", "ctrl+opt+cmd+.", "return") and typed text, planned as key events.
// Modifiers are sent as their own key downs and ups around the key, each carrying the flags so far, as Peekaboo's
// KeyboardEventPlan does (MIT, Peter Steinberger). Keycodes are the ANSI layout's.
import CoreGraphics
import Foundation

public enum Modifier: String, CaseIterable {
  case cmd, shift, opt, ctrl, fn
  public var keyCode: UInt16 { switch self { case .cmd: 0x37; case .shift: 0x38; case .opt: 0x3A; case .ctrl: 0x3B; case .fn: 0x3F } }
  public var flag: CGEventFlags {
    switch self { case .cmd: .maskCommand; case .shift: .maskShift; case .opt: .maskAlternate; case .ctrl: .maskControl; case .fn: .maskSecondaryFn }
  }
  public static func parse(_ s: String) -> Modifier? {
    switch s.lowercased() {
    case "cmd", "command", "meta", "super", "⌘": .cmd
    case "shift", "⇧": .shift
    case "opt", "option", "alt", "⌥": .opt
    case "ctrl", "control", "⌃": .ctrl
    case "fn": .fn
    default: nil
    }
  }
}

public struct KeyEventSpec: Equatable {
  public let keyCode: UInt16
  public let down: Bool
  public let flags: CGEventFlags
  public let unicode: String?     // set on the event for typed characters
}

public enum Keys {
  public static let escape: UInt16 = 53
  static let named: [String: UInt16] = [
    "return": 36, "enter": 36, "tab": 48, "space": 49, "delete": 51, "backspace": 51, "escape": 53, "esc": 53,
    "forwarddelete": 117, "home": 115, "end": 119, "pageup": 116, "pagedown": 121,
    "left": 123, "right": 124, "down": 125, "up": 126,
    "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97, "f7": 98, "f8": 100, "f9": 101, "f10": 109, "f11": 103, "f12": 111,
  ]
  static let chars: [Character: UInt16] = [
    "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9, "b": 11, "q": 12, "w": 13, "e": 14,
    "r": 15, "y": 16, "t": 17, "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27,
    "8": 28, "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35, "l": 37, "j": 38, "'": 39, "k": 40, ";": 41,
    "\\": 42, ",": 43, "/": 44, "n": 45, "m": 46, ".": 47, "`": 50,
  ]

  public struct Combo: Equatable {
    public let mods: [Modifier]
    public let keyCode: UInt16
    public let char: String?
    public init(mods: [Modifier], keyCode: UInt16, char: String?) { self.mods = mods; self.keyCode = keyCode; self.char = char }
  }

  /// "cmd+shift+s" or "return". The key is the last part; "+" itself is written "plus".
  public static func parseCombo(_ s: String) throws -> Combo {
    let parts = s.split(separator: "+", omittingEmptySubsequences: false).map { $0.trimmingCharacters(in: .whitespaces) }
    guard let last = parts.last, !last.isEmpty else { throw ScreenError(.badRequest, "empty key in \"\(s)\"") }
    var mods: [Modifier] = []
    for p in parts.dropLast() {
      guard let m = Modifier.parse(p) else { throw ScreenError(.badRequest, "unknown modifier \"\(p)\" in \"\(s)\"") }
      if !mods.contains(m) { mods.append(m) }
    }
    let key = last.lowercased() == "plus" ? "=" : last
    if let code = named[key.lowercased()] { return Combo(mods: mods, keyCode: code, char: nil) }
    if key.count == 1, let c = key.lowercased().first, let code = chars[c] { return Combo(mods: mods, keyCode: code, char: key.lowercased()) }
    throw ScreenError(.badRequest, "unknown key \"\(last)\" in \"\(s)\"")
  }

  /// Session shortcuts no agent sends: log out, Force Quit, lock screen and Empty Trash. Compared by key code, so
  /// every spelling of a key ("delete", "backspace") is the same key, and by modifier superset, so an extra modifier
  /// (cmd+opt+shift+q, Empty Trash without asking) cannot slip one through. Plain cmd+q stays allowed: agents are
  /// asked to quit the leased app. Follows vercel-labs/agent-desktop (Apache-2.0), blocked_combo.rs.
  static let blocked: [(mods: Set<Modifier>, keyCode: UInt16, what: String)] = [
    ([.cmd, .shift], 12, "log out"),
    ([.cmd, .opt], 53, "Force Quit"),
    ([.cmd, .ctrl], 12, "lock the screen"),
    ([.cmd, .shift], 51, "Empty Trash"),
  ]

  /// What a blocked combination would do, or nil when it may be sent.
  public static func blockedReason(_ c: Combo) -> String? {
    let have = Set(c.mods)
    return blocked.first { $0.keyCode == c.keyCode && $0.mods.isSubset(of: have) }?.what
  }

  /// Throws for a session shortcut, whichever way the combination was built. A request's keys are checked when
  /// parsed (parseSequence) and again by the runner, which also sees combinations built from `text` and `mods`.
  public static func refuseBlocked(_ c: Combo) throws {
    if let what = blockedReason(c) {
      throw ScreenError(.badRequest, "\(display(c)) would \(what); session shortcuts are never sent", retryable: false, extra: ["reason": "blocked_shortcut"])
    }
  }

  /// Whether `c` types a printable character (letters, digits, punctuation or space, with at most Shift).
  public static func isTextKey(_ c: Combo) -> Bool {
    c.mods.allSatisfy { $0 == .shift } && (c.char != nil || c.keyCode == 49)
  }

  static func display(_ c: Combo) -> String {
    let key = MenuShortcut.keyNames[c.keyCode] ?? c.char ?? "key\(c.keyCode)"
    return (Modifier.allCases.filter(c.mods.contains).map(\.rawValue) + [key]).joined(separator: "+")
  }

  /// A sequence such as "cmd+a delete" or ["cmd+a", "delete"].
  public static func parseSequence(_ v: Any?) throws -> [Combo] {
    let items: [String]
    if let s = v as? String { items = s.split(separator: " ").map(String.init) }
    else if let a = v as? [String] { items = a }
    else { throw ScreenError(.badRequest, "keys must be a string such as \"cmd+s\" or a list of them") }
    guard !items.isEmpty, items.count <= 32 else { throw ScreenError(.badRequest, "between 1 and 32 key combinations") }
    let combos = try items.map(parseCombo)
    for c in combos { try refuseBlocked(c) }
    return combos
  }

  /// Modifier downs, key down, key up, modifier ups in reverse; flags accumulate and unwind.
  public static func events(_ c: Combo) -> [KeyEventSpec] {
    var out: [KeyEventSpec] = []
    var flags: CGEventFlags = []
    for m in c.mods { flags.insert(m.flag); out.append(KeyEventSpec(keyCode: m.keyCode, down: true, flags: flags, unicode: nil)) }
    out.append(KeyEventSpec(keyCode: c.keyCode, down: true, flags: flags, unicode: c.mods.isEmpty ? c.char : nil))
    out.append(KeyEventSpec(keyCode: c.keyCode, down: false, flags: flags, unicode: c.mods.isEmpty ? c.char : nil))
    for m in c.mods.reversed() { flags.remove(m.flag); out.append(KeyEventSpec(keyCode: m.keyCode, down: false, flags: flags, unicode: nil)) }
    return out
  }

  /// Typed text: each character as a unicode key event (whole grapheme clusters in one event); newline and tab
  /// as their real keys so fields that act on them do.
  public static func textEvents(_ text: String) -> [KeyEventSpec] {
    var out: [KeyEventSpec] = []
    for ch in text {
      let code: UInt16? = ch == "\n" || ch == "\r" ? 36 : ch == "\t" ? 48 : nil
      let u = code == nil ? String(ch) : nil
      out.append(KeyEventSpec(keyCode: code ?? 0, down: true, flags: [], unicode: u))
      out.append(KeyEventSpec(keyCode: code ?? 0, down: false, flags: [], unicode: u))
    }
    return out
  }

  /// The stop key, ctrl+opt+cmd+. (keycode 47), with shift not held.
  public static func isStopKey(keyCode: Int64, flags: CGEventFlags) -> Bool {
    keyCode == 47 && flags.contains([.maskControl, .maskAlternate, .maskCommand]) && !flags.contains(.maskShift)
  }
}
