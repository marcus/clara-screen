// The Mac's own shortcuts, read from the Mac. The rule that judges a key combination by them is ScreenCore's
// (SystemShortcuts): this file only fetches the list and hands it on as it came.
import Carbon.HIToolbox
import Foundation
import ScreenCore

enum MacShortcuts {
  /// The Mac's list of its own shortcuts as its call gives it (CopySymbolicHotKeys): one entry for each, switched on
  /// or off. Nil when the call failed, which the next call may not. Empty when it answered and gave something else
  /// than a list of dictionaries, which it would give again. The call is not thread safe, so it is made on the main
  /// thread.
  static func list() -> [SystemShortcuts.Entry]? {
    onMain {
      var out: Unmanaged<CFArray>?
      guard CopySymbolicHotKeys(&out) == noErr else { return nil }
      guard let dictionaries = out?.takeRetainedValue() as? [[String: Any]] else { return [] }
      return entries(dictionaries)
    }
  }

  /// One entry for each dictionary of the list: its key code and its modifiers where they are numbers, and whether
  /// it is switched on where that is a boolean. A value of another kind, or none, is left out, and the rule says
  /// what a list with such an entry is worth.
  static func entries(_ list: [[String: Any]]) -> [SystemShortcuts.Entry] {
    list.map { entry in
      SystemShortcuts.Entry(keyCode: number(entry[kHISymbolicHotKeyCode]), modifiers: number(entry[kHISymbolicHotKeyModifiers]),
                            enabled: flag(entry[kHISymbolicHotKeyEnabled]))
    }
  }

  private static func number(_ value: Any?) -> Int? {
    guard let n = value as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() else { return nil }
    return n.intValue
  }

  private static func flag(_ value: Any?) -> Bool? {
    guard let n = value as? NSNumber, CFGetTypeID(n) == CFBooleanGetTypeID() else { return nil }
    return n.boolValue
  }
}
