import Carbon.HIToolbox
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
  shortcutEntry("ctrl+up", fnBit: true), shortcutEntry("f11", fnBit: true), shortcutEntry("cmd+shift+3"), shortcutEntry("cmd+space"),
  shortcutEntry("fn+q"), shortcutEntry("fn+left"), shortcutEntry("fn+right"), shortcutEntry("fn+down"), shortcutEntry("fn+up"),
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

  /// macOS lists Globe+Arrow shortcuts (0x20000 on left/right/down/up) with no Cmd, Ctrl or Opt modifier.
  /// On navigation keys with at most Shift, the Fn bit means the Globe/Fn key itself, never plain or Shift arrow
  /// navigation. Bare function keys (F11, F12) and arrows combined with Cmd/Ctrl/Opt still carry the Fn bit.
  func testGlobeArrowEntriesRequireFnAndDoNotBlockPlainOrShiftArrows() {
    XCTAssertEqual(SystemShortcuts.reading([shortcutEntry("fn+down")]),
                   .listed([Shortcut(keyCode: combo("down").keyCode, mods: [], fn: true)]))
    XCTAssertEqual(SystemShortcuts.reading([shortcutEntry("fn+shift+down")]),
                   .listed([Shortcut(keyCode: combo("down").keyCode, mods: [.shift], fn: true)]))
    XCTAssertEqual(SystemShortcuts.reading([shortcutEntry("f11", fnBit: true)]),
                   .listed([Shortcut(keyCode: combo("f11").keyCode, mods: [])]))
    XCTAssertEqual(SystemShortcuts.reading([shortcutEntry("shift+f11", fnBit: true)]),
                   .listed([Shortcut(keyCode: combo("f11").keyCode, mods: [.shift])]))

    let navEntries = ["left", "right", "up", "down", "home", "end", "pageup", "pagedown", "forwarddelete"]
      .flatMap { [shortcutEntry("fn+\($0)"), shortcutEntry("fn+shift+\($0)")] }
      + [shortcutEntry("ctrl+up", fnBit: true), shortcutEntry("f11", fnBit: true), shortcutEntry("shift+f11", fnBit: true)]

    for nav in ["left", "right", "up", "down", "home", "end", "pageup", "pagedown", "forwarddelete"] {
      XCTAssertEqual(verdict(nav, navEntries), .goes, nav)
      XCTAssertEqual(verdict("shift+\(nav)", navEntries), .goes, "shift+\(nav)")
      XCTAssertEqual(verdict("fn+\(nav)", navEntries), .taken, "fn+\(nav)")
      XCTAssertEqual(verdict("fn+shift+\(nav)", navEntries), .taken, "fn+shift+\(nav)")
    }
    XCTAssertEqual(verdict("ctrl+up", navEntries), .taken)
    XCTAssertEqual(verdict("fn+ctrl+up", navEntries), .taken)
    XCTAssertEqual(verdict("f11", navEntries), .taken)
    XCTAssertEqual(verdict("fn+f11", navEntries), .taken)
    XCTAssertEqual(verdict("shift+f11", navEntries), .taken)
  }

  /// A list that could not be read, or that holds an entry nothing can be matched against, is not a Mac with no
  /// shortcuts.
  func testAListThatWasNotReadIsNotAMacWithNoShortcuts() {
    XCTAssertEqual(SystemShortcuts.reading(nil), .unread, "the call failed")
    XCTAssertEqual(SystemShortcuts.reading([]), .unread, "an empty list")
    XCTAssertEqual(SystemShortcuts.reading(usualShortcuts + [Entry(keyCode: nil, modifiers: Int(controlKey), enabled: true)]), .unread,
                   "one that is on and does not say its key")
    XCTAssertEqual(SystemShortcuts.reading(usualShortcuts + [Entry(keyCode: kVK_F2, modifiers: nil, enabled: true)]), .unread,
                   "one that is on and does not say its modifiers")
    XCTAssertEqual(SystemShortcuts.reading([Entry(keyCode: nil, modifiers: nil, enabled: nil)]), .unread,
                   "one that does not say whether it is on counts as on")
    // What is switched off takes nothing, whatever else it says or leaves out.
    XCTAssertEqual(SystemShortcuts.reading([Entry(keyCode: nil, modifiers: nil, enabled: false)]), .listed([]))
    XCTAssertEqual(SystemShortcuts.reading([shortcutEntry("cmd+shift+5", on: false)]), .listed([]))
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
  }

  /// With the list unread nothing is known, so what the Mac could take is held back and what makes text or moves
  /// in it goes.
  func testWithTheListUnreadWhatTheMacCouldTakeIsHeldBack() {
    for held in ["cmd+s", "ctrl+a", "opt+x", "fn+a", "cmd+shift+s", "ctrl+f2", "f1", "f12", "shift+f5", "opt+left", "cmd+return", "ctrl+escape"] {
      XCTAssertEqual(verdict(held, nil), .unread, held)
      XCTAssertEqual(verdict(held, []), .unread, held)
    }
    for goes in ["x", "shift+a", "7", "period", "space", "return", "shift+return", "tab", "shift+tab", "left", "shift+down", "delete",
                 "forwarddelete", "escape", "home", "pageup"] {
      XCTAssertEqual(verdict(goes, nil), .goes, goes)
    }
  }

  /// The refusal names the combination and whose it is, and not what it does: the list does not say.
  func testTheRefusalNamesTheCombinationAndWhoseItIs() {
    let taken = SystemShortcuts.refusal(.taken, combo("ctrl+f2"), app: "Timetable", sent: false)
    XCTAssertEqual(taken?.code, .badRequest)
    XCTAssertEqual(taken?.retryable, false)
    XCTAssertEqual(taken?.extra["reason"] as? String, "system_shortcut")
    XCTAssertEqual(taken?.detail.hasPrefix("ctrl+f2 is one of the Mac's own shortcuts: it is the Mac's and not Timetable's, so it is not sent in front"), true,
                   taken?.detail ?? "")

    let switcher = SystemShortcuts.refusal(.switcher, combo("cmd+shift+tab"), app: "Timetable", sent: false)
    XCTAssertEqual(switcher?.code, .badRequest)
    XCTAssertEqual(switcher?.retryable, false)
    XCTAssertEqual(switcher?.extra["reason"] as? String, "system_shortcut")
    XCTAssertEqual(switcher?.detail.hasPrefix("cmd+shift+tab switches between apps: it is the Mac's and not Timetable's, so it is not sent in front"), true,
                   switcher?.detail ?? "")

    let unread = SystemShortcuts.refusal(.unread, combo("cmd+s"), app: "Timetable", sent: false)
    XCTAssertEqual(unread?.code, .failed)
    XCTAssertEqual(unread?.retryable, true, "nothing went, and the list may be read the next time")
    XCTAssertEqual(unread?.extra["reason"] as? String, "shortcuts_unread")
    XCTAssertEqual(unread?.detail, "the Mac's own shortcuts could not be read, so whether cmd+s is one of them is not known and it was not sent in front; send the call again")
    let later = SystemShortcuts.refusal(.unread, combo("cmd+a"), app: "Timetable", sent: true)
    XCTAssertEqual(later?.retryable, false, "input of the act went before it")
    XCTAssertEqual(later?.detail.hasSuffix("; input of this act went before it, so read the window before sending the rest"), true, later?.detail ?? "")

    XCTAssertNil(SystemShortcuts.refusal(.goes, combo("cmd+s"), app: "Timetable", sent: false))
  }
}
