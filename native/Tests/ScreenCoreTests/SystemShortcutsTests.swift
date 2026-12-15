import Carbon.HIToolbox
import CoreGraphics
import XCTest
@testable import ScreenCore

/// One entry of the Mac's list of its own shortcuts, for a combination written as an act writes it ("ctrl+f2"), in
/// the bits the list holds: Carbon's, taken from the SDK. `fnBit` sets the Fn bit as the list has it on a function
/// key or an arrow, where no Fn key is pressed. `on` is whether the shortcut is switched on, nil for an entry that
/// does not say.
func shortcutEntry(_ keys: String, on: Bool? = true, fnBit: Bool = false) -> SystemShortcuts.Entry {
  let combo = try! Keys.parseCombo(keys)
  var bits = fnBit ? Int(kEventKeyModifierFnMask) : 0
  for held in combo.mods {
    switch held {
    case .cmd: bits |= Int(cmdKey)
    case .shift: bits |= Int(shiftKey)
    case .opt: bits |= Int(optionKey)
    case .ctrl: bits |= Int(controlKey)
    case .fn: bits |= Int(kEventKeyModifierFnMask)
    }
  }
  return SystemShortcuts.Entry(keyCode: Int(combo.keyCode), modifiers: bits, enabled: on)
}

/// A Mac with its usual shortcuts switched on, which is what the fake Mac of these tests has unless a test says
/// otherwise: the keyboard's way to the menu bar, to the Dock and to the status menus, the overview of the desktops,
/// a picture of the screen, the search, one that needs the Fn key, and one that is switched off.
let usualShortcuts: [SystemShortcuts.Entry] = [
  shortcutEntry("ctrl+f2", fnBit: true), shortcutEntry("ctrl+f3", fnBit: true), shortcutEntry("ctrl+f8", fnBit: true),
  shortcutEntry("ctrl+up", fnBit: true), shortcutEntry("cmd+shift+3"), shortcutEntry("cmd+space"), shortcutEntry("fn+q"),
  shortcutEntry("cmd+shift+5", on: false),
]

/// The Mac's own shortcuts: how its list is read, and which combinations it takes (SystemShortcuts). The runner's
/// side of the rule is in FrontShortcutTests.
final class SystemShortcutsTests: XCTestCase {
  typealias Entry = SystemShortcuts.Entry
  typealias Shortcut = SystemShortcuts.Shortcut

  private func combo(_ keys: String) -> Keys.Combo { try! Keys.parseCombo(keys) }
  private func verdict(_ keys: String, _ list: [Entry]? = usualShortcuts) -> SystemShortcuts.Verdict {
    SystemShortcuts.verdict(combo(keys), SystemShortcuts.reading(list))
  }

  /// The modifiers of an entry are Carbon's bits: each of the four names its key, and a bit that is none of them
  /// and not the Fn bit names nothing.
  func testAnEntrysModifiersAreCarbonsBits() {
    let s = UInt16(kVK_ANSI_S)
    let cases: [(bits: Int, takes: Shortcut)] = [
      (Int(cmdKey), Shortcut(keyCode: s, mods: [.cmd])),
      (Int(shiftKey), Shortcut(keyCode: s, mods: [.shift])),
      (Int(optionKey), Shortcut(keyCode: s, mods: [.opt])),
      (Int(controlKey), Shortcut(keyCode: s, mods: [.ctrl])),
      (Int(cmdKey) | Int(shiftKey) | Int(optionKey) | Int(controlKey), Shortcut(keyCode: s, mods: [.cmd, .shift, .opt, .ctrl])),
      (0, Shortcut(keyCode: s, mods: [])),
      (Int(cmdKey) | Int(kEventKeyModifierNumLockMask), Shortcut(keyCode: s, mods: [.cmd])),
    ]
    for c in cases {
      XCTAssertEqual(SystemShortcuts.reading([Entry(keyCode: kVK_ANSI_S, modifiers: c.bits, enabled: true)]), .listed([c.takes]), "bits \(c.bits)")
    }
  }

  /// The list gives a shortcut on a function key or an arrow with the Fn bit set, and no Fn key is pressed for it.
  /// On any other key the bit is the Fn key.
  func testTheFnBitIsTheFnKeyOnlyWhereTheKeyDoesNotCarryIt() {
    XCTAssertEqual(SystemShortcuts.reading([shortcutEntry("ctrl+f2", fnBit: true)]), .listed([Shortcut(keyCode: combo("f2").keyCode, mods: [.ctrl])]))
    XCTAssertEqual(SystemShortcuts.reading([shortcutEntry("ctrl+up", fnBit: true)]), .listed([Shortcut(keyCode: combo("up").keyCode, mods: [.ctrl])]))
    XCTAssertEqual(SystemShortcuts.reading([shortcutEntry("fn+q")]), .listed([Shortcut(keyCode: combo("q").keyCode, mods: [], fn: true)]))
    // So the function key is taken with or without `fn`, and the letter only with it.
    XCTAssertEqual(verdict("ctrl+f2"), .taken)
    XCTAssertEqual(verdict("fn+ctrl+f2"), .taken)
    XCTAssertEqual(verdict("fn+q"), .taken)
    XCTAssertEqual(verdict("q"), .goes, "a letter is not the Mac's because Fn with it is")
    XCTAssertEqual(verdict("shift+q"), .goes)
  }

  /// A list that could not be read, or that gave nothing to go by, is not a Mac with no shortcuts. The first may
  /// be read the next time, and the second would be the same again.
  func testAListThatWasNotReadIsNotAMacWithNoShortcuts() {
    XCTAssertEqual(SystemShortcuts.reading(nil), .unread, "the call failed")
    XCTAssertEqual(SystemShortcuts.reading([]), .wanting, "an empty list")
    XCTAssertEqual(SystemShortcuts.reading([Entry(keyCode: nil, modifiers: Int(controlKey), enabled: true)]), .wanting,
                   "no entry that is on names a key")
    XCTAssertEqual(SystemShortcuts.reading([Entry(keyCode: nil, modifiers: nil, enabled: nil), shortcutEntry("cmd+shift+5", on: false)]), .wanting,
                   "one that does not say whether it is on counts as on, and it names no key")
    // What is switched off takes nothing, whatever else it says or leaves out: a Mac whose shortcuts are all off.
    XCTAssertEqual(SystemShortcuts.reading([Entry(keyCode: nil, modifiers: nil, enabled: false)]), .listed([]))
    XCTAssertEqual(SystemShortcuts.reading([shortcutEntry("cmd+shift+5", on: false)]), .listed([]))
    XCTAssertEqual(verdict("cmd+shift+5", [shortcutEntry("cmd+shift+5", on: false)]), .goes)
    // A number that is no key code is no key: it matches nothing, and the rest of the list stands.
    XCTAssertEqual(SystemShortcuts.reading([Entry(keyCode: 70_000, modifiers: 0, enabled: true), Entry(keyCode: -1, modifiers: 0, enabled: true),
                                            shortcutEntry("cmd+space")]),
                   .listed([Shortcut(keyCode: combo("space").keyCode, mods: [.cmd])]))
    // The range of a key code ends at 65,535. That number is still a key, one that nothing sent here can be, and
    // the number after it is none.
    XCTAssertEqual(SystemShortcuts.reading([Entry(keyCode: 65_535, modifiers: Int(cmdKey), enabled: true),
                                            Entry(keyCode: 65_536, modifiers: Int(cmdKey), enabled: true)]),
                   .listed([Shortcut(keyCode: 65_535, mods: [.cmd])]))
  }

  /// An entry that is on and names no key can match nothing. It is passed over, and the rest of the list stands:
  /// one such entry does not hold back the keys an app takes itself.
  func testAnEntryThatNamesNoKeyIsPassedOverAndTheRestOfTheListStands() {
    for odd in [Entry(keyCode: nil, modifiers: Int(controlKey), enabled: true), Entry(keyCode: nil, modifiers: nil, enabled: nil)] {
      let list = usualShortcuts + [odd]
      XCTAssertEqual(SystemShortcuts.reading(list), SystemShortcuts.reading(usualShortcuts))
      for goes in ["cmd+a", "cmd+s", "cmd+c", "cmd+v", "cmd+z", "ctrl+c", "opt+left", "f2"] { XCTAssertEqual(verdict(goes, list), .goes, goes) }
      for taken in ["ctrl+f2", "cmd+space", "cmd+shift+3"] { XCTAssertEqual(verdict(taken, list), .taken, taken) }
    }
  }

  /// A key with none of Cmd, Ctrl, Opt and Fn held makes text or moves in it, and goes whatever the list says: an
  /// entry that seems to take it is one whose modifiers were not understood. The function keys are the Mac's to
  /// give away bare, so they are looked up.
  func testAKeyWithNoModifierGoesWhateverTheListSays() {
    // An entry on a bare key, and two that give their modifiers in the bits of an event and not in Carbon's.
    let list = [Entry(keyCode: kVK_ANSI_A, modifiers: 0, enabled: true),
                Entry(keyCode: kVK_Space, modifiers: Int(CGEventFlags.maskCommand.rawValue), enabled: true),
                Entry(keyCode: kVK_UpArrow, modifiers: Int(CGEventFlags.maskControl.rawValue), enabled: true),
                Entry(keyCode: kVK_F5, modifiers: 0, enabled: true), Entry(keyCode: kVK_Return, modifiers: Int(shiftKey), enabled: true)]
    for goes in ["a", "shift+a", "space", "up", "shift+up", "return", "shift+return", "tab", "escape", "delete", "left", "x", "7"] {
      XCTAssertEqual(verdict(goes, list), .goes, goes)
      XCTAssertEqual(verdict(goes, usualShortcuts), .goes, goes)
      XCTAssertEqual(verdict(goes, []), .goes, goes)
      XCTAssertEqual(verdict(goes, nil), .goes, goes)
    }
    XCTAssertEqual(verdict("f5", list), .taken, "a function key is looked up bare")
    XCTAssertEqual(verdict("f6", list), .goes)
    XCTAssertEqual(verdict("cmd+a", list), .goes, "another combination than the entry's")
  }

  /// An entry that is on and names its key and not its modifiers may be that key with any of them. The key is not
  /// let through with one, and the rest of the list stands.
  func testAKeyWhoseEntryDoesNotSayItsModifiersIsNotLetThroughWithAny() {
    let list = usualShortcuts + [Entry(keyCode: kVK_ANSI_K, modifiers: nil, enabled: true), Entry(keyCode: kVK_F6, modifiers: nil, enabled: nil)]
    guard case .listed(let taken, let unsaid) = SystemShortcuts.reading(list) else { return XCTFail("the list was read") }
    XCTAssertEqual(SystemShortcuts.Reading.listed(taken), SystemShortcuts.reading(usualShortcuts), "what the list does say")
    XCTAssertEqual(unsaid, [UInt16(kVK_ANSI_K), UInt16(kVK_F6)])
    for held in ["cmd+k", "ctrl+shift+k", "opt+k", "fn+k", "f6", "ctrl+f6", "shift+f6"] { XCTAssertEqual(verdict(held, list), .wanting, held) }
    for goes in ["k", "shift+k", "cmd+j", "f7", "cmd+s"] { XCTAssertEqual(verdict(goes, list), .goes, goes) }
    for taken in ["ctrl+f2", "cmd+space"] { XCTAssertEqual(verdict(taken, list), .taken, taken) }
    // What the list does say of a key comes first.
    XCTAssertEqual(verdict("cmd+k", list + [shortcutEntry("cmd+k")]), .taken)
    XCTAssertEqual(verdict("ctrl+k", list + [shortcutEntry("cmd+k")]), .wanting)
    // One that is switched off and does not say its modifiers takes nothing.
    XCTAssertEqual(verdict("cmd+k", usualShortcuts + [Entry(keyCode: kVK_ANSI_K, modifiers: nil, enabled: false)]), .goes)
  }

  /// A shortcut is matched by its key and exactly its modifiers, as the Mac matches it: one modifier more or less is
  /// another combination.
  func testACombinationIsMatchedByItsKeyAndExactlyItsModifiers() {
    for taken in ["ctrl+f2", "ctrl+f3", "ctrl+f8", "ctrl+up", "cmd+shift+3", "shift+cmd+3", "cmd+space", "fn+q", "fn+ctrl+up", "fn+cmd+space"] {
      XCTAssertEqual(verdict(taken), .taken, taken)
    }
    for goes in ["f2", "ctrl+shift+f2", "cmd+f2", "ctrl+f4", "up", "ctrl+down", "cmd+3", "cmd+shift+4", "cmd+opt+space", "space", "ctrl+q",
                 "cmd+shift+5", "cmd+s", "cmd+a", "return", "escape"] {
      XCTAssertEqual(verdict(goes), .goes, goes)
    }
  }

  /// The switch between apps is in no list: Tab with Cmd held is the Mac's whatever the list says, and whatever else
  /// is held with it.
  func testTheSwitchBetweenAppsIsTheMacsWhateverTheListSays() {
    let lists: [[Entry]?] = [usualShortcuts, nil, [shortcutEntry("cmd+shift+5", on: false)]]
    for list in lists {
      for keys in ["cmd+tab", "cmd+shift+tab", "cmd+opt+tab", "fn+cmd+tab"] { XCTAssertEqual(verdict(keys, list), .switcher, keys) }
      for keys in ["tab", "shift+tab"] { XCTAssertEqual(verdict(keys, list), .goes, keys) }
    }
    XCTAssertEqual(verdict("ctrl+tab"), .goes, "a tab of the app's own")
    XCTAssertEqual(verdict("ctrl+tab", nil), .unread)
    XCTAssertEqual(verdict("ctrl+tab", []), .wanting)
    XCTAssertEqual(verdict("cmd+tab", []), .switcher)
  }

  /// With the list unread, or wanting, nothing is known, so what the Mac could take is held back and what makes
  /// text or moves in it goes.
  func testWithTheListUnreadWhatTheMacCouldTakeIsHeldBack() {
    let keyless = [Entry(keyCode: nil, modifiers: Int(cmdKey), enabled: true)]
    for held in ["cmd+s", "ctrl+a", "opt+x", "fn+a", "cmd+shift+s", "ctrl+f2", "f1", "f12", "shift+f5", "opt+left", "cmd+return", "ctrl+escape"] {
      XCTAssertEqual(verdict(held, nil), .unread, held)
      XCTAssertEqual(verdict(held, []), .wanting, held)
      XCTAssertEqual(verdict(held, keyless), .wanting, held)
    }
    for goes in ["x", "shift+a", "7", "period", "space", "return", "shift+return", "tab", "shift+tab", "left", "shift+down", "delete",
                 "forwarddelete", "escape", "home", "pageup"] {
      XCTAssertEqual(verdict(goes, nil), .goes, goes)
      XCTAssertEqual(verdict(goes, []), .goes, goes)
      XCTAssertEqual(verdict(goes, keyless), .goes, goes)
    }
  }

  /// The refusal names the combination and whose it is, and not what it does: the list does not say. It names the
  /// way on, and what that way may not do.
  func testTheRefusalNamesTheCombinationAndWhoseItIs() {
    let wayOn = "Method event posts keys to the window itself, for a key the app takes. What the Mac does on those keys for an app "
      + "(the switch between its windows, the search of its Help menu) may not happen that way: ask for that by its own act, "
      + "as act focus on a window or a menu intent for a command"
    let taken = SystemShortcuts.refusal(.taken, combo("ctrl+f2"), app: "Timetable", sent: false)
    XCTAssertEqual(taken?.code, .badRequest)
    XCTAssertEqual(taken?.retryable, false)
    XCTAssertEqual(taken?.extra["reason"] as? String, "system_shortcut")
    XCTAssertEqual(taken?.detail, "ctrl+f2 is one of the Mac's own shortcuts: it is the Mac's and not Timetable's, so it is not sent in front, "
                     + "where the Mac would take it. " + wayOn)

    let switcher = SystemShortcuts.refusal(.switcher, combo("cmd+shift+tab"), app: "Timetable", sent: false)
    XCTAssertEqual(switcher?.code, .badRequest)
    XCTAssertEqual(switcher?.retryable, false)
    XCTAssertEqual(switcher?.extra["reason"] as? String, "system_shortcut")
    XCTAssertEqual(switcher?.detail.hasPrefix("cmd+shift+tab switches between apps: it is the Mac's and not Timetable's, so it is not sent in front"), true,
                   switcher?.detail ?? "")

    // The read failed: the same call may be sent again, and the other way is named too.
    let unread = SystemShortcuts.refusal(.unread, combo("cmd+s"), app: "Timetable", sent: false)
    XCTAssertEqual(unread?.code, .failed)
    XCTAssertEqual(unread?.retryable, true, "nothing went, and the list may be read the next time")
    XCTAssertEqual(unread?.extra["reason"] as? String, "shortcuts_unread")
    XCTAssertEqual(unread?.detail, "the Mac's own shortcuts could not be read, so whether cmd+s is one of them is not known and it was not sent in front; "
                     + "send the call again. " + wayOn)
    let later = SystemShortcuts.refusal(.unread, combo("cmd+a"), app: "Timetable", sent: true)
    XCTAssertEqual(later?.retryable, false, "input of the act went before it")
    XCTAssertEqual(later?.detail, "the Mac's own shortcuts could not be read, so whether cmd+a is one of them is not known and it was not sent in front; "
                     + "input of this act went before it, so read the window before sending the rest. " + wayOn)

    // The list was read and does not say: the same call would be refused again, so it is not one to send again.
    let wanting = SystemShortcuts.refusal(.wanting, combo("cmd+s"), app: "Timetable", sent: false)
    XCTAssertEqual(wanting?.code, .failed)
    XCTAssertEqual(wanting?.retryable, false, "the list would say the same again")
    XCTAssertEqual(wanting?.extra["reason"] as? String, "shortcuts_unread")
    XCTAssertEqual(wanting?.detail, "the Mac's list of its own shortcuts was read and does not say whether cmd+s is one of them, so it was not sent in front. "
                     + "The list would say the same to the same call. " + wayOn)
    let wantingLater = SystemShortcuts.refusal(.wanting, combo("cmd+a"), app: "Timetable", sent: true)
    XCTAssertEqual(wantingLater?.retryable, false)
    XCTAssertEqual(wantingLater?.detail, "the Mac's list of its own shortcuts was read and does not say whether cmd+a is one of them, so it was not sent in front. "
                     + "The list would say the same to the same call; input of this act went before it, so read the window before sending the rest. " + wayOn)

    XCTAssertNil(SystemShortcuts.refusal(.goes, combo("cmd+s"), app: "Timetable", sent: false))
  }
}
