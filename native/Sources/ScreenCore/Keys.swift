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
    "spacebar": 49, "del": 51, "ret": 36, "fwddelete": 117, "arrowleft": 123, "arrowright": 124, "arrowdown": 125, "arrowup": 126,
    "leftarrow": 123, "rightarrow": 124, "downarrow": 125, "uparrow": 126, "pgup": 116, "pgdn": 121, "pgdown": 121,
    "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97, "f7": 98, "f8": 100, "f9": 101, "f10": 109, "f11": 103, "f12": 111,
  ]
  static let chars: [Character: UInt16] = [
    "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9, "b": 11, "q": 12, "w": 13, "e": 14,
    "r": 15, "y": 16, "t": 17, "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27,
    "8": 28, "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35, "l": 37, "j": 38, "'": 39, "k": 40, ";": 41,
    "\\": 42, ",": 43, "/": 44, "n": 45, "m": 46, ".": 47, "`": 50,
  ]

  /// Spelled-out names for punctuation keys, each the character it types ("period" is "."), so a sequence written
  /// with commas or in a shell needs no quoting.
  static let aliases: [String: Character] = [
    "period": ".", "dot": ".", "fullstop": ".", "comma": ",", "slash": "/", "forwardslash": "/",
    "minus": "-", "dash": "-", "hyphen": "-", "equal": "=", "equals": "=", "semicolon": ";",
    "quote": "'", "apostrophe": "'", "singlequote": "'",
    "bracketleft": "[", "lbracket": "[", "leftbracket": "[", "openbracket": "[",
    "bracketright": "]", "rbracket": "]", "rightbracket": "]", "closebracket": "]",
    "backslash": "\\", "grave": "`", "backtick": "`", "backquote": "`",
  ]

  /// The grammar, for errors and help: copyable as it stands.
  public static let grammar = "keys are combinations separated by spaces or commas, each [modifier+]...key: modifiers cmd (command, meta, super), shift, opt (option, alt), ctrl (control), fn; keys a-z, 0-9, punctuation or its name (period, comma, slash, minus, equal, semicolon, quote, bracketleft, bracketright, backslash, grave, plus), return (enter), tab, space, delete (backspace, del), forwarddelete, escape (esc), home, end, pageup, pagedown, left, right, up, down, f1-f12; e.g. \"cmd+a,2,period,5,return\""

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
    let lower = last.lowercased()
    let key = lower == "plus" ? "=" : aliases[lower].map(String.init) ?? lower
    if let code = named[key] { return Combo(mods: mods, keyCode: code, char: nil) }
    if key.count == 1, let c = key.first, let code = chars[c] { return Combo(mods: mods, keyCode: code, char: key) }
    throw ScreenError(.badRequest, "unknown key \"\(last)\" in \"\(s)\"", extra: ["reason": "unknown_key"])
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

  /// Splits a written sequence on spaces and commas. A comma is the key itself only straight after a "+"
  /// ("cmd+,", so "cmd+,,return" is cmd+comma then return) or as the whole text (","); anywhere else it separates,
  /// and the key is written "comma".
  public static func splitSequence(_ s: String) -> [String] {
    if s.trimmingCharacters(in: .whitespaces) == "," { return [","] }
    var out: [String] = [], cur = ""
    func flush() { if !cur.isEmpty { out.append(cur); cur = "" } }
    for ch in s {
      if ch == " " || ch == "\t" || ch == "\n" { flush(); continue }
      if ch == ",", !cur.hasSuffix("+") { flush(); continue }
      cur.append(ch)
    }
    flush()
    return out
  }

  /// A sequence such as "cmd+a delete", "cmd+a,delete" or ["cmd+a", "delete"]. Every combination is parsed and
  /// checked here, before the request reaches the runner, so one bad name anywhere in the list means no key at all
  /// was sent: a typo at index 2 never leaves cmd+a done on its own. The error names the place and the grammar.
  public static func parseSequence(_ v: Any?) throws -> [Combo] {
    let items: [String]
    if let s = v as? String { items = splitSequence(s) }
    else if let a = v as? [String] { items = a.flatMap(splitSequence) }
    else { throw ScreenError(.badRequest, "keys must be a string such as \"cmd+s\" or a list of them") }
    guard !items.isEmpty, items.count <= 32 else { throw ScreenError(.badRequest, "between 1 and 32 key combinations") }
    var combos: [Combo] = []
    for (i, item) in items.enumerated() {
      do {
        let c = try parseCombo(item)
        try refuseBlocked(c)
        combos.append(c)
      } catch var e as ScreenError {
        guard items.count > 1 || e.extra["reason"] as? String == "unknown_key" else { throw e }
        var extra = e.extra
        extra["index"] = i; extra["count"] = items.count; extra["sent"] = 0
        if extra["reason"] as? String == "unknown_key" { extra["grammar"] = grammar }
        let place = items.count > 1 ? " (key \(i + 1) of \(items.count)); nothing was sent" : ""
        e = ScreenError(e.code, e.detail + place, retryable: e.retryable, extra: extra)
        throw e
      }
    }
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

  /// The characters a US keyboard types with Shift held, each with the character of the key it is on.
  static let shifted: [Character: Character] = [
    "!": "1", "@": "2", "#": "3", "$": "4", "%": "5", "^": "6", "&": "7", "*": "8", "(": "9", ")": "0",
    "_": "-", "+": "=", "{": "[", "}": "]", "|": "\\", ":": ";", "\"": "'", "<": ",", ">": ".", "?": "/", "~": "`",
  ]

  /// The key a typed character is on, and whether Shift is held for it, on a US keyboard: the same table that
  /// names a key in `keys`. Nil for a character with no key there, such as an accented letter or an emoji.
  static func textKey(_ ch: Character) -> (keyCode: UInt16, shift: Bool)? {
    if ch == " " { return (49, false) }
    if let code = chars[ch] { return (code, false) }
    if let base = shifted[ch], let code = chars[base] { return (code, true) }
    // A to Z only: a capital with an accent has no key of its own.
    if ch.isASCII, ch.isUppercase, let lower = ch.lowercased().first, let code = chars[lower] { return (code, true) }
    return nil
  }

  /// Typed text: each character as a unicode key event (whole grapheme clusters in one event); newline and tab
  /// as their real keys so fields that act on them do.
  ///
  /// The unicode string is what a field takes, whatever the key code beside it. The key code is what a listener
  /// for keys reads: a web page's `code`, a game, an editor that binds keys by position. So a character that has
  /// a key on a US keyboard goes out as that key, with the Shift flag where the key needs it, and such a listener
  /// hears the key that types it there. It heard the first letter key for every character before. A character with
  /// no key there keeps that key code, since there is none that means "no key", and the unicode string carries it.
  /// The table is not the layout that is active: on another one the character is still what the string says, and
  /// the key code names the US position.
  public static func textEvents(_ text: String) -> [KeyEventSpec] {
    var out: [KeyEventSpec] = []
    for ch in text {
      // Swift treats CRLF as one Character. A pasted row ending should commit once on every platform.
      let own: UInt16? = ch == "\n" || ch == "\r" || ch == "\r\n" ? 36 : ch == "\t" ? 48 : nil
      if let own {
        out.append(KeyEventSpec(keyCode: own, down: true, flags: [], unicode: nil))
        out.append(KeyEventSpec(keyCode: own, down: false, flags: [], unicode: nil))
        continue
      }
      let key = textKey(ch)
      let flags: CGEventFlags = key?.shift == true ? [.maskShift] : []
      out.append(KeyEventSpec(keyCode: key?.keyCode ?? 0, down: true, flags: flags, unicode: String(ch)))
      out.append(KeyEventSpec(keyCode: key?.keyCode ?? 0, down: false, flags: flags, unicode: String(ch)))
    }
    return out
  }

  /// The stop key, ctrl+opt+cmd+. (keycode 47), with shift not held.
  public static func isStopKey(keyCode: Int64, flags: CGEventFlags) -> Bool {
    keyCode == 47 && flags.contains([.maskControl, .maskAlternate, .maskCommand]) && !flags.contains(.maskShift)
  }
}
