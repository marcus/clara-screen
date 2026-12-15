import Carbon.HIToolbox
import ScreenCore
import XCTest
@testable import clara_screen

/// The Mac's list of its own shortcuts as the adapter hands it to the rule (MacShortcuts.entries). The dictionaries
/// are built here, under the keys the Mac's call gives its entries: the Mac's own list is never read by a test.
final class MacShortcutsTests: XCTestCase {
  typealias Entry = SystemShortcuts.Entry

  /// A key code and modifiers that are numbers are kept as they are, and the switch where it is a boolean,
  /// whichever way the dictionary came to hold them.
  func testAnEntryKeepsItsNumbersAndItsSwitch() {
    let list: [[String: Any]] = [
      [kHISymbolicHotKeyCode: kVK_F2, kHISymbolicHotKeyModifiers: controlKey, kHISymbolicHotKeyEnabled: true],
      [kHISymbolicHotKeyCode: NSNumber(value: kVK_ANSI_3), kHISymbolicHotKeyModifiers: NSNumber(value: cmdKey | shiftKey),
       kHISymbolicHotKeyEnabled: NSNumber(value: false)],
    ]
    let entries = MacShortcuts.entries(list)
    XCTAssertEqual(entries, [
      Entry(keyCode: kVK_F2, modifiers: controlKey, enabled: true),
      Entry(keyCode: kVK_ANSI_3, modifiers: cmdKey | shiftKey, enabled: false),
    ])
    // The rule reads that as one shortcut that is switched on.
    XCTAssertEqual(SystemShortcuts.reading(entries), .listed([SystemShortcuts.Shortcut(keyCode: UInt16(kVK_F2), mods: [.ctrl])]))
  }

  /// A value of another kind is left out and not guessed at: a boolean is no key code (true is not key 1), text is
  /// no modifier, and a number is no switch. So is a value that is not there. What a list with such an entry is
  /// worth is the rule's to say: the first of these counts as on and names no key, so the list is unread.
  func testAValueOfAnotherKindIsLeftOut() {
    let list: [[String: Any]] = [
      [kHISymbolicHotKeyCode: true, kHISymbolicHotKeyModifiers: "ctrl", kHISymbolicHotKeyEnabled: 1],
      [:],
      [kHISymbolicHotKeyCode: kVK_F2, kHISymbolicHotKeyEnabled: false],
    ]
    let entries = MacShortcuts.entries(list)
    XCTAssertEqual(entries, [
      Entry(keyCode: nil, modifiers: nil, enabled: nil),
      Entry(keyCode: nil, modifiers: nil, enabled: nil),
      Entry(keyCode: kVK_F2, modifiers: nil, enabled: false),
    ])
    XCTAssertEqual(SystemShortcuts.reading(entries), .unread)
    XCTAssertEqual(MacShortcuts.entries([]), [])
  }
}
