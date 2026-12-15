import Carbon.HIToolbox
import ScreenCore
import XCTest
@testable import clara_screen

/// The Mac's list of its own shortcuts as the adapter hands it to the rule (MacShortcuts.entries). The dictionaries
/// are built here, under the keys the Mac's call gives its entries. The Mac's own list is read by one test, the
/// last, and only on a hosted run.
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
  /// worth is the rule's to say: the first two of these count as on and name no key, and the third is switched off,
  /// so the list gave nothing to go by.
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
    XCTAssertEqual(SystemShortcuts.reading(entries), .wanting)
    XCTAssertEqual(MacShortcuts.entries([]), [])
  }

  /// The one test that reads a Mac's own list (MacShortcuts.list), which no other test reaches. It runs on a hosted
  /// run only, where the two variables the runner sets say so: there the Mac is the runner's own, set up for
  /// nobody. Anywhere else the list is a person's, and the test is skipped before the list is asked for.
  ///
  /// It holds that the call gives a list the rule can read, that the list leaves an app's own keys alone, and that
  /// the modifiers are in the bits the rule reads them in: some entry holds Cmd. Nothing of the list is printed: a
  /// failure names the combination that was asked about, which is written here, and no entry.
  func testOnAHostedRunTheMacsOwnListReadsAndLeavesAnAppsOwnKeysAlone() throws {
    let environment = ProcessInfo.processInfo.environment
    try XCTSkipUnless(environment["GITHUB_ACTIONS"] == "true" && environment["RUNNER_ENVIRONMENT"] == "github-hosted",
                      "it reads the Mac's own list of shortcuts, which is done on a hosted run only (GITHUB_ACTIONS)")
    guard let entries = MacShortcuts.list() else { return XCTFail("the call that lists the Mac's shortcuts failed") }
    let reading = SystemShortcuts.reading(entries)
    guard case .listed(_, let unsaid) = reading else {
      return XCTFail(entries.isEmpty ? "the call gave no list" : "no entry of the list that is switched on names a key")
    }
    XCTAssertTrue(unsaid.isEmpty, "an entry that is switched on names its key and not its modifiers")
    XCTAssertTrue(entries.contains(where: { ($0.modifiers ?? 0) & cmdKey != 0 }), "no entry holds Cmd in the bit the rule reads it in")
    for keys in ["cmd+a", "cmd+c", "cmd+v", "cmd+s", "cmd+z", "a", "e", "z", "shift+a", "space", "return", "left", "right", "up", "down"] {
      let goes = SystemShortcuts.verdict(try Keys.parseCombo(keys), reading) == .goes
      XCTAssertTrue(goes, "\(keys) does not go in front on this list")
    }
  }
}
