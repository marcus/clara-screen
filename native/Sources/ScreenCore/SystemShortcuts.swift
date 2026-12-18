// The Mac's own shortcuts, and the keys in front that would be one of them.
//
// A key that is posted in front goes in where the Mac matches its own shortcuts, before any app hears it: the
// keyboard's way to the menu bar, to the Dock and to the status menus, a picture of the screen, the search, the
// desktops, and whatever else is switched on in the keyboard settings. Such a combination acts on the Mac and not on
// the app a caller was let into, so it is not posted in front. A key that is posted to a window from behind does not
// pass that place, and is not held here.
//
// The list is the Mac's own, read as it stands (Platform.systemShortcuts): a shortcut can be set to other keys, so
// no key code proves anything. Two things are in no list and are held by their keys: the session shortcuts that are
// never sent at all (Keys.blocked), and the switch between apps.
//
// The rule is pure, so it runs under test. Carbon is imported for its modifier constants and for nothing else.
import Carbon.HIToolbox
import Foundation

public enum SystemShortcuts {
  /// One entry of the Mac's list as the call that lists them gives it: the key's virtual key code, its modifiers,
  /// and whether the shortcut is switched on. Nil stands for a value the entry did not give as a number, or as a
  /// boolean.
  public struct Entry: Equatable {
    public var keyCode: Int?
    public var modifiers: Int?
    public var enabled: Bool?
    public init(keyCode: Int?, modifiers: Int?, enabled: Bool?) {
      self.keyCode = keyCode; self.modifiers = modifiers; self.enabled = enabled
    }
  }

  /// A combination the Mac takes for itself: the key, which of Cmd, Shift, Opt and Ctrl go with it, and whether the
  /// Fn key does.
  public struct Shortcut: Hashable {
    public let keyCode: UInt16
    public let mods: Set<Modifier>
    public let fn: Bool
    public init(keyCode: UInt16, mods: Set<Modifier>, fn: Bool = false) {
      self.keyCode = keyCode; self.mods = mods; self.fn = fn
    }
  }

  /// What a read of the list came to.
  public enum Reading: Equatable {
    /// The list was read: the shortcuts in it that are switched on.
    case listed(Set<Shortcut>)
    /// The list could not be read, is empty, or holds an entry that is switched on and does not say its key or its
    /// modifiers. That is not a Mac with no shortcuts.
    case unread
  }

  /// What the rule says of one combination that is to go out in front.
  public enum Verdict: Equatable {
    /// It is none of the Mac's, as far as the list says.
    case goes
    /// It is one of the Mac's shortcuts that are switched on.
    case taken
    /// It is the switch between apps, which is in no list.
    case switcher
    /// The list was not read, and the combination is of a kind the Mac may take.
    case unread
  }

  /// The modifiers of an entry are Carbon's, the bits a hot key is registered with: one for each of the four keys a
  /// person holds, and one for the Fn key. The constants are the SDK's (Events.h and CarbonEvents.h). Any other bit
  /// is no key a combination can hold here, and is passed over.
  static let held: [(bit: Int, modifier: Modifier)] = [
    (Int(cmdKey), .cmd), (Int(shiftKey), .shift), (Int(optionKey), .opt), (Int(controlKey), .ctrl),
  ]
  static let fnBit = Int(kEventKeyModifierFnMask)

  static let functionKeys: Set<UInt16> = Set((1...12).compactMap { Keys.named["f\($0)"] })
  /// Navigation keys whose events carry the function flag in Carbon's shortcut list when paired with Cmd, Ctrl or Opt
  /// (such as Ctrl+Up for Mission Control), while an entry with no modifier beyond Shift carries the Fn bit for the
  /// Globe/Fn key itself (such as Globe+Left/Right/Down/Up), never for plain or Shift navigation.
  static let navKeys: Set<UInt16> = Set(
    ["left", "right", "up", "down", "home", "end", "pageup", "pagedown", "forwarddelete"].compactMap { Keys.named[$0] })

  /// The list as it was read, turned into the combinations it takes. `entries` is nil when the call failed.
  ///
  /// An entry that is switched off takes nothing, whatever else it says. One that does not say whether it is on
  /// counts as on. One that is on and does not say its key or its modifiers cannot be matched against anything, and
  /// a list with such an entry in it is not one to let a combination through on: it is unread. A number that is no
  /// key code is no key, and matches none.
  public static func reading(_ entries: [Entry]?) -> Reading {
    guard let entries, !entries.isEmpty else { return .unread }
    var taken = Set<Shortcut>()
    for entry in entries where entry.enabled != false {
      guard let code = entry.keyCode, let bits = entry.modifiers else { return .unread }
      guard let keyCode = UInt16(exactly: code) else { continue }
      let mods = Set(held.filter { (bits & $0.bit) != 0 }.map { $0.modifier })
      // Function keys carry the Fn bit in CopySymbolicHotKeys even when bare (F11, F12). Arrow and navigation keys
      // carry it alongside Cmd, Ctrl or Opt; with at most Shift the bit names the Globe/Fn key itself.
      let carriesFn = functionKeys.contains(keyCode) || (navKeys.contains(keyCode) && !mods.isSubset(of: [.shift]))
      taken.insert(Shortcut(keyCode: keyCode, mods: mods, fn: (bits & fnBit) != 0 && !carriesFn))
    }
    return .listed(taken)
  }

  /// Whether `c` may be posted in front.
  ///
  /// A shortcut of the list is matched by its key and by exactly its modifiers among Cmd, Shift, Opt and Ctrl, as
  /// the Mac matches it. One that needs the Fn key is matched only by a combination that holds `fn`. `fn` in the
  /// combination never keeps it from matching a shortcut that does not need it: with it held the Mac may still
  /// take the keys. The switch between apps is Tab with Cmd held, whatever else is held with it.
  ///
  /// With the list unread nothing is known, so what the Mac could take is held back: every combination with Cmd,
  /// Ctrl, Opt or Fn in it, and the function keys. What makes text goes, and so do Return, Tab, the arrows and the
  /// keys beside them, Delete and Escape, with Shift or without.
  public static func verdict(_ c: Keys.Combo, _ reading: Reading) -> Verdict {
    let all = Set(c.mods)
    if c.keyCode == Keys.named["tab"], all.contains(.cmd) { return .switcher }
    let four = all.subtracting([.fn])
    switch reading {
    case .listed(let taken):
      if taken.contains(Shortcut(keyCode: c.keyCode, mods: four)) { return .taken }
      if all.contains(.fn), taken.contains(Shortcut(keyCode: c.keyCode, mods: four, fn: true)) { return .taken }
      return .goes
    case .unread:
      return all.contains(where: { $0 != .shift }) || functionKeys.contains(c.keyCode) ? .unread : .goes
    }
  }

  /// The refusal for a combination that does not go out in front, or nil for one that does. `app` is the app the
  /// keys were meant for, and `sent` whether input of the same act went out before: a refusal says that the same
  /// call may be sent again only where none did.
  ///
  /// A combination of the Mac's is named, and what it does is not: the list does not say which shortcut an entry
  /// is. It would be refused again, so it is a bad request, as a session shortcut is. A list that was not read may
  /// be read the next time.
  static func refusal(_ verdict: Verdict, _ c: Keys.Combo, app: String, sent: Bool) -> ScreenError? {
    let keys = Keys.display(c)
    switch verdict {
    case .goes: return nil
    case .taken:
      return ScreenError(.badRequest, "\(keys) is one of the Mac's own shortcuts: it is the Mac's and not \(app)'s, so it is not sent in front, where the Mac would take it. Method event posts keys to the window itself, for a key the app takes",
                         retryable: false, extra: ["reason": "system_shortcut"])
    case .switcher:
      return ScreenError(.badRequest, "\(keys) switches between apps: it is the Mac's and not \(app)'s, so it is not sent in front. An agent brings an app forward by asking for it (act focus with method foreground on its window), never by switching",
                         retryable: false, extra: ["reason": "system_shortcut"])
    case .unread:
      let next = sent ? "input of this act went before it, so read the window before sending the rest" : "send the call again"
      return ScreenError(.failed, "the Mac's own shortcuts could not be read, so whether \(keys) is one of them is not known and it was not sent in front; \(next)",
                         retryable: !sent, extra: ["reason": "shortcuts_unread"])
    }
  }
}

extension Runner {
  /// Refuses a combination that would be one of the Mac's own shortcuts, before it is posted in front. The list is
  /// read once for an act, before its first key in front, and kept with what the act has sent: every later
  /// combination of the same act is looked up in that reading.
  func holdTheMacsShortcut(_ combo: Keys.Combo, _ w: WindowInfo, _ d: Delivery) throws {
    let reading = d.shortcuts ?? SystemShortcuts.reading(platform.systemShortcuts())
    d.shortcuts = reading
    if let refused = SystemShortcuts.refusal(SystemShortcuts.verdict(combo, reading), combo, app: w.app, sent: d.sent) { throw refused }
  }

  /// The same for every combination of a request, before the window comes forward and before any of them is sent:
  /// one that is refused anywhere in the sequence means that no key of it went. The refusal says which it was, as
  /// the one for a key that is never sent does (Keys.parseSequence).
  func holdTheMacsShortcuts(_ combos: [Keys.Combo], _ w: WindowInfo, _ d: Delivery) throws {
    for (i, combo) in combos.enumerated() {
      do { try holdTheMacsShortcut(combo, w, d) }
      catch let e as ScreenError {
        guard combos.count > 1 else { throw e }
        var extra = e.extra
        extra["index"] = i; extra["count"] = combos.count; extra["sent"] = 0
        throw ScreenError(e.code, e.detail + " (key \(i + 1) of \(combos.count)); nothing was sent", retryable: e.retryable, extra: extra)
      }
    }
  }
}
