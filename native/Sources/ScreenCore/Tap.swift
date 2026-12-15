// Telling the user's input from the helper's. Background events posted to a process never pass the session tap, so what
// the tap sees from the HID system without our tag is the user. Foreground events the helper posts carry its tag.
import CoreGraphics

public enum InputSource: Equatable { case user, helper, other }

public enum TapClassifier {
  /// "CLARA" in ASCII, stamped in eventSourceUserData on every event the helper creates.
  public static let tag: Int64 = 0x434C415241
  /// kCGEventSourceStateHIDSystemState.
  public static let hidState: Int64 = 1

  public static func classify(userData: Int64, sourceState: Int64) -> InputSource {
    if userData == tag { return .helper }
    if sourceState == hidState { return .user }
    return .other
  }

  /// Which kinds count as using a window: clicks, scrolls and keys. Pointer moves only count while the foreground lease is held.
  public static func kind(_ t: CGEventType) -> String? {
    switch t {
    case .leftMouseDown, .rightMouseDown, .otherMouseDown: "click"
    case .scrollWheel: "scroll"
    case .keyDown: "key"
    case .mouseMoved, .leftMouseDragged, .rightMouseDragged: "move"
    default: nil
    }
  }

  /// The window server's dock-control and swipe event types (30, 31): swiping between Spaces or full-screen apps and
  /// Mission Control gestures. Not 29, the plain gesture type, which comes with every two-finger scroll. The helper
  /// never posts them, so every one is the user's.
  public static let gestureTypes: [UInt32] = [30, 31]

  /// Whether the user's input could bring another app forward: a click (the Dock, a window; core tells apart clicks in
  /// the current app by where they land), a swipe, or a key with Command or Control (Command-Tab, Spotlight).
  /// Plain typing cannot.
  public static func couldSwitchApps(_ t: CGEventType, flags: CGEventFlags) -> Bool {
    if gestureTypes.contains(t.rawValue) { return true }
    switch t {
    case .leftMouseDown, .rightMouseDown, .otherMouseDown: return true
    case .keyDown: return !flags.intersection([.maskCommand, .maskControl]).isEmpty
    default: return false
    }
  }

  /// Whether a key of the user's is their own Copy or Cut: a key with Command down whose character is c or x. The
  /// character is the one the event carries under the keyboard layout in use, so a layout that moves the letters
  /// moves the shortcut with them, and it is asked for only where Command is down: what a person types is never
  /// looked at. Shift, Option and Control are not asked about. A combination too many only keeps a tool's copy
  /// from being taken for the selection (Clipboard.copy in the app); one that is missed leaves that as it was.
  public static func copiesOrCuts(_ t: CGEventType, flags: CGEventFlags, character: () -> String?) -> Bool {
    guard t == .keyDown, flags.contains(.maskCommand), let c = character()?.lowercased() else { return false }
    return c == "c" || c == "x"
  }

  /// Return and the keypad's Enter, by key code: the keys that open what is selected. Space is not among them. It
  /// presses a control and shows a preview, but it is in nearly every two seconds of a person who types and almost
  /// never brings another app forward: counted, it would leave an agent's app in front exactly while the person
  /// types, and their next keys would go into it.
  public static let openKeys: Set<Int64> = [36, 76]

  /// Whether a key of the user's could open what is selected where they are, and so bring another app forward a
  /// moment later: Return or Enter. With Command or Control it is a shortcut (`couldSwitchApps`).
  public static func couldOpen(_ t: CGEventType, keyCode: Int64, flags: CGEventFlags) -> Bool {
    t == .keyDown && openKeys.contains(keyCode) && flags.intersection([.maskCommand, .maskControl]).isEmpty
  }
}
