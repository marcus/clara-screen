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
    /// The list was read: the shortcuts in it that are switched on, and the keys of those that are switched on and
    /// do not say their modifiers (`unsaid`).
    case listed(Set<Shortcut>, unsaid: Set<UInt16> = [])
    /// The call that lists them failed. Nothing is known, and the next call may read the list.
    case unread
    /// The call answered and gave nothing to go by: an empty list, or one in which no entry that is switched on
    /// names a key. That is not a Mac with no shortcuts, and the call would give the same again.
    case wanting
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
    /// The list was read and does not say whether the combination is one of its own: it gave nothing to go by, or
    /// its entry on this key does not say its modifiers. The combination is of a kind the Mac may take.
    case wanting
  }

  /// The modifiers of an entry are Carbon's, the bits a hot key is registered with: one for each of the four keys a
  /// person holds, and one for the Fn key. The constants are the SDK's (Events.h and CarbonEvents.h). Any other bit
  /// is no key a combination can hold here, and is passed over.
  static let held: [(bit: Int, modifier: Modifier)] = [
    (Int(cmdKey), .cmd), (Int(shiftKey), .shift), (Int(optionKey), .opt), (Int(controlKey), .ctrl),
  ]
  static let fnBit = Int(kEventKeyModifierFnMask)

  static let functionKeys: Set<UInt16> = Set((1...12).compactMap { Keys.named["f\($0)"] })
  /// The keys whose events carry the function flag whether or not the Fn key is held: the function keys, the arrows
  /// and the keys beside them. The list gives a shortcut on one of them with the Fn bit set, so there the bit names
  /// no key that is pressed, and a combination matches with or without `fn`. On any other key the bit is the Fn key
  /// itself, and only a combination that holds `fn` matches.
  static let carryFn: Set<UInt16> = functionKeys.union(
    ["left", "right", "up", "down", "home", "end", "pageup", "pagedown", "forwarddelete"].compactMap { Keys.named[$0] })

  /// The list as it was read, turned into the combinations it takes. `entries` is nil when the call failed, and
  /// empty when it answered with no list.
  ///
  /// An entry that is switched off takes nothing, whatever else it says. One that does not say whether it is on
  /// counts as on. One that is on and names no key can match nothing, and is passed over: the rest of the list
  /// stands. A number that is no key code is no key, and matches none. One that names its key and not its modifiers
  /// may be that key with any of them, so the key is kept apart (`unsaid`) and is not let through with one.
  ///
  /// A list in which no entry that is on names a key gave nothing to go by, as an empty one did: it is wanting,
  /// and not a Mac with no shortcuts. One whose entries are all switched off is such a Mac.
  public static func reading(_ entries: [Entry]?) -> Reading {
    guard let entries else { return .unread }
    let on = entries.filter { $0.enabled != false }
    guard !entries.isEmpty, on.isEmpty || on.contains(where: { $0.keyCode != nil }) else { return .wanting }
    var taken = Set<Shortcut>(), unsaid = Set<UInt16>()
    for entry in on {
      guard let code = entry.keyCode, let keyCode = UInt16(exactly: code) else { continue }
      guard let bits = entry.modifiers else { unsaid.insert(keyCode); continue }
      let mods = Set(held.filter { (bits & $0.bit) != 0 }.map { $0.modifier })
      taken.insert(Shortcut(keyCode: keyCode, mods: mods, fn: (bits & fnBit) != 0 && !carryFn.contains(keyCode)))
    }
    return .listed(taken, unsaid: unsaid)
  }

  /// Whether `c` may be posted in front.
  ///
  /// The switch between apps is Tab with Cmd held, whatever else is held with it.
  ///
  /// What the Mac could take is a combination with Cmd, Ctrl, Opt or Fn in it, or a function key. Anything else
  /// makes text or moves in it: a letter, the space, Return, Tab, the arrows and the keys beside them, Delete and
  /// Escape, with Shift or without. That goes whatever the list says or leaves unsaid, and is not looked up: an
  /// entry that seems to take such a key from an app is one whose modifiers were not understood.
  ///
  /// A shortcut of the list is matched by its key and by exactly its modifiers among Cmd, Shift, Opt and Ctrl, as
  /// the Mac matches it. One that needs the Fn key is matched only by a combination that holds `fn`. `fn` in the
  /// combination never keeps it from matching a shortcut that does not need it: with it held the Mac may still
  /// take the keys. A key whose entry does not say its modifiers is not let through with any.
  ///
  /// With the list unread or wanting nothing is known, so all that the Mac could take is held back.
  public static func verdict(_ c: Keys.Combo, _ reading: Reading) -> Verdict {
    let all = Set(c.mods)
    if c.keyCode == Keys.named["tab"], all.contains(.cmd) { return .switcher }
    guard all.contains(where: { $0 != .shift }) || functionKeys.contains(c.keyCode) else { return .goes }
    let four = all.subtracting([.fn])
    switch reading {
    case .listed(let taken, let unsaid):
      if taken.contains(Shortcut(keyCode: c.keyCode, mods: four)) { return .taken }
      if all.contains(.fn), taken.contains(Shortcut(keyCode: c.keyCode, mods: four, fn: true)) { return .taken }
      return unsaid.contains(c.keyCode) ? .wanting : .goes
    case .unread: return .unread
    case .wanting: return .wanting
    }
  }

  /// The way on that a refusal here names. Keys posted to the window itself do not pass the place where the Mac
  /// matches its shortcuts, so the app hears them: that is the way for a key the app takes. A command that the Mac
  /// carries out for an app on such keys is not carried out by a key the app alone hears, so the refusal says that
  /// too, and names the acts that ask for the two an agent is likeliest to mean.
  static let wayOn = "Method event posts keys to the window itself, for a key the app takes. What the Mac does on those keys for an app (the switch between its windows, the search of its Help menu) may not happen that way: ask for that by its own act, as act focus on a window or a menu intent for a command"

  /// The refusal for a combination that does not go out in front, or nil for one that does. `app` is the app the
  /// keys were meant for, and `sent` whether input of the same act went out before: a refusal says that the same
  /// call may be sent again only where none did.
  ///
  /// A combination of the Mac's is named, and what it does is not: the list does not say which shortcut an entry
  /// is. It would be refused again, so it is a bad request, as a session shortcut is. A list that was not read may
  /// be read the next time. One that was read and does not say would say the same again, so that refusal is not
  /// one to send again. Each of them names the way on (`wayOn`).
  static func refusal(_ verdict: Verdict, _ c: Keys.Combo, app: String, sent: Bool) -> ScreenError? {
    let keys = Keys.display(c)
    switch verdict {
    case .goes: return nil
    case .taken:
      return ScreenError(.badRequest, "\(keys) is one of the Mac's own shortcuts: it is the Mac's and not \(app)'s, so it is not sent in front, where the Mac would take it. \(wayOn)",
                         retryable: false, extra: ["reason": "system_shortcut"])
    case .switcher:
      return ScreenError(.badRequest, "\(keys) switches between apps: it is the Mac's and not \(app)'s, so it is not sent in front. An agent brings an app forward by asking for it (act focus with method foreground on its window), never by switching",
                         retryable: false, extra: ["reason": "system_shortcut"])
    case .unread:
      let next = sent ? "input of this act went before it, so read the window before sending the rest" : "send the call again"
      return ScreenError(.failed, "the Mac's own shortcuts could not be read, so whether \(keys) is one of them is not known and it was not sent in front; \(next). \(wayOn)",
                         retryable: !sent, extra: ["reason": "shortcuts_unread"])
    case .wanting:
      let before = sent ? "; input of this act went before it, so read the window before sending the rest" : ""
      return ScreenError(.failed, "the Mac's list of its own shortcuts was read and does not say whether \(keys) is one of them, so it was not sent in front. The list would say the same to the same call\(before). \(wayOn)",
                         retryable: false, extra: ["reason": "shortcuts_unread"])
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
