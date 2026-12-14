// Read-only questions for the hosted runner probe (probe.sh): the ones no command answers.
// It asks what the helper asks about itself (Accessibility, Screen Recording, the lock state of
// the session, how long ago a person last used the keyboard or pointer), lists the displays and
// names the apps with windows on screen. It requests no permission, raises no prompt, captures
// nothing and sends no input.
import AppKit
import ApplicationServices

func fact(_ name: String, _ value: Any) { print("\(name)=\(value)") }

// Privacy checks: each reads the current answer for this process and asks for nothing.
fact("accessibility_trusted", AXIsProcessTrusted())
fact("screen_recording_allowed", CGPreflightScreenCaptureAccess())
fact("post_events_allowed", CGPreflightPostEventAccess())
fact("listen_events_allowed", CGPreflightListenEventAccess())

// The login session this process runs in, the app in front, the pointer and the last input.
let session = CGSessionCopyCurrentDictionary() as? [String: Any]
fact("session_found", session != nil)
fact("session_on_console", session?["kCGSSessionOnConsoleKey"] as? Bool ?? false)
fact("session_login_done", session?["kCGSessionLoginDoneKey"] as? Bool ?? false)
fact("session_user", session?["kCGSSessionUserNameKey"] as? String ?? "none")
fact("screen_locked", session?["CGSSessionScreenIsLocked"] as? Bool ?? false)
fact("front_app", NSWorkspace.shared.frontmostApplication?.localizedName ?? "none")
let pointer = NSEvent.mouseLocation
fact("pointer", "\(Int(pointer.x)),\(Int(pointer.y))")
if let anyInput = CGEventType(rawValue: ~0) {
  fact("seconds_since_input", CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: anyInput))
}

// Displays, in points and in pixels.
var ids = [CGDirectDisplayID](repeating: 0, count: 16), count: UInt32 = 0
CGGetActiveDisplayList(16, &ids, &count)
fact("display_count", count)
for id in ids.prefix(Int(count)) {
  let frame = CGDisplayBounds(id)
  let pixels = CGDisplayCopyDisplayMode(id).map { "\($0.pixelWidth)x\($0.pixelHeight)" } ?? "unknown"
  let size = "points=\(Int(frame.width))x\(Int(frame.height)) pixels=\(pixels)"
  let place = "origin=\(Int(frame.minX)),\(Int(frame.minY))"
  print("display=\(id) main=\(id == CGMainDisplayID()) asleep=\(CGDisplayIsAsleep(id) != 0) \(size) \(place)")
}

// Windows on screen, by owning app.
let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []
let owners = Set(windows.compactMap { $0[kCGWindowOwnerName as String] as? String }).sorted()
fact("windows_on_screen", windows.count)
fact("window_owners", owners.joined(separator: ", "))
