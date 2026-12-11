// `clara-screen doctor`: is the helper installed, signed, running, granted and approved, and what to do if not.
// Screen Recording granted to a running helper only takes effect after a restart, so doctor restarts it once.
import Foundation
import ScreenCore

#if PUBLIC_RELEASE
let label = Bundle.main.bundleIdentifier ?? "com.opentangle.clara-screen"
#else
let label = Bundle.main.bundleIdentifier ?? ProcessInfo.processInfo.environment["CLARA_SCREEN_BUNDLE_ID"] ?? "com.opentangle.clara-screen"
#endif
let agentPlist = NSHomeDirectory() + "/Library/LaunchAgents/\(label).plist"
#if !PUBLIC_RELEASE
let appPath = Bundle.main.bundleURL.pathExtension == "app" ? Bundle.main.bundlePath : NSHomeDirectory() + "/Applications/Clara Screen.app"
let approvalsPlist = NSHomeDirectory() + "/Library/Group Containers/group.com.apple.replayd/ScreenCaptureApprovals.plist"

@discardableResult
func run(_ path: String, _ args: [String]) -> (status: Int32, out: String) {
  let p = Process(); p.executableURL = URL(fileURLWithPath: path); p.arguments = args
  let pipe = Pipe(); p.standardOutput = pipe; p.standardError = pipe
  do { try p.run() } catch { return (-1, "\(error)") }
  let data = pipe.fileHandleForReading.readDataToEndOfFile()
  p.waitUntilExit()
  return (p.terminationStatus, String(decoding: data, as: UTF8.self))
}

enum Approval {
  static var key: String { URL(fileURLWithPath: appPath, isDirectory: true).absoluteString }

  /// When macOS will next ask about bypassing the private window picker, or nil if there is no approval.
  static func hintDate() -> Date? {
    guard let d = NSDictionary(contentsOfFile: approvalsPlist) as? [String: Any], let e = d[key] as? [String: Any] else { return nil }
    return e["kScreenCapturePrivacyHintDate"] as? Date
  }

  /// Pre-approves the helper's ScreenCaptureKit use so macOS 27 does not show the
  /// "requesting to bypass the system private window picker" alert.
  static func seed() throws {
    var d = (NSDictionary(contentsOfFile: approvalsPlist) as? [String: Any]) ?? [:]
    var e = (d[key] as? [String: Any]) ?? [:]
    let now = Date()
    e["kScreenCaptureApprovalLastAlerted"] = e["kScreenCaptureApprovalLastAlerted"] ?? now
    e["kScreenCaptureApprovalLastUsed"] = now
    e["kScreenCapturePrivacyHintDate"] = Date(timeIntervalSince1970: 4_070_908_800)  // 2099-01-01
    e["kScreenCapturePrivacyHintPolicy"] = 2_592_000
    e["kScreenCaptureAlertableUsageCount"] = max(1, (e["kScreenCaptureAlertableUsageCount"] as? Int) ?? 1)
    d[key] = e
    let data = try PropertyListSerialization.data(fromPropertyList: d, format: .binary, options: 0)
    try FileManager.default.createDirectory(atPath: (approvalsPlist as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
    try data.write(to: URL(fileURLWithPath: approvalsPlist), options: .atomic)
  }
}

enum Doctor {
  struct Check { let name: String; let ok: Bool; let detail: String; var fix: String? = nil }

  static func run(restart: Bool, fix: Bool) -> JSON {
    var checks: [Check] = []
    let uid = getuid()

    let sig = clara_screen.run("/usr/bin/codesign", ["-dv", appPath])
    let fields = sig.out.split(separator: "\n")
    let signed = sig.status == 0 && fields.contains("Identifier=\(label)") &&
      clara_screen.run("/usr/bin/codesign", ["--verify", "--strict", appPath]).status == 0
    let signing = fields.contains("Signature=adhoc") ? "ad hoc" :
      (fields.contains { $0.hasPrefix("Authority=Developer ID Application:") } ? "Developer ID" : "code signed")
    checks.append(Check(name: "bundle", ok: signed, detail: signed ? "\(appPath) signed as \(label) (\(signing))" : "missing or invalid signature for \(label)",
                        fix: signed ? nil : "run native/install"))

    let printed = clara_screen.run("/bin/launchctl", ["print", "gui/\(uid)/\(label)"]).out
    let running = printed.contains("state = running")
    let pid = printed.split(separator: "\n").first { $0.trimmingCharacters(in: .whitespaces).hasPrefix("pid = ") }
      .map { $0.trimmingCharacters(in: .whitespaces).dropFirst(6) }.map(String.init) ?? ""
    checks.append(Check(name: "launch_agent", ok: running, detail: running ? "\(label) running, pid \(pid)" : (FileManager.default.fileExists(atPath: agentPlist) ? "loaded but not running" : "not installed"),
                        fix: running ? nil : "run native/install"))

    var hello = try? Client.call(["op": "hello", "version": protocolVersion], timeout: 10)
    var restarted = false
    func grant(_ k: String) -> Bool { ((hello?["grants"] as? JSON)?[k] as? Bool) ?? false }
    if hello != nil, !grant("screen"), restart {
      // A Screen Recording grant reaches a running helper only after a restart (phase 0: the first capture failed with -3801).
      clara_screen.run("/bin/launchctl", ["kickstart", "-k", "gui/\(uid)/\(label)"])
      restarted = true
      for _ in 0..<20 {
        Thread.sleep(forTimeInterval: 0.5)
        if let h = try? Client.call(["op": "hello", "version": protocolVersion], timeout: 5) { hello = h; break }
      }
    }
    checks.append(Check(name: "socket", ok: hello != nil, detail: hello != nil ? "\(socketPath) answers, helper \(hello?["helper_version"] ?? "?")" : "no answer on \(socketPath)",
                        fix: hello != nil ? nil : "launchctl kickstart -k gui/\(uid)/\(label), then see \(supportDir)/helper.log"))
    if hello != nil {
      checks.append(Check(name: "accessibility", ok: grant("ax"), detail: grant("ax") ? "granted" : "not granted",
                          fix: grant("ax") ? nil : "System Settings › Privacy & Security › Accessibility: turn on Clara Screen (x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility)"))
      checks.append(Check(name: "screen_recording", ok: grant("screen"), detail: grant("screen") ? "granted" : (restarted ? "not granted, even after a restart" : "not granted"),
                          fix: grant("screen") ? nil : "System Settings › Privacy & Security › Screen & System Audio Recording: turn on Clara Screen (x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture), then run clara-screen doctor again"))
      let caps = hello?["capabilities"] as? JSON ?? [:]
      let tap = caps["event_tap"] as? Bool ?? false
      checks.append(Check(name: "event_tap", ok: tap, detail: tap ? "listening for the stop key and the user's input" : "not running (needs Accessibility)"))
      let bg = (caps["window_location"] as? Bool ?? false) && (caps["ax_window_id"] as? Bool ?? false)
      checks.append(Check(name: "background_input", ok: bg, detail: bg ? "window-targeted events available" : "a private symbol is missing; background clicks will fall back"))
    }

    var hint = Approval.hintDate()
    var seeded = false
    // macOS re-asks when the hint date passes (a month after each alert), so keep it pushed far out.
    if (hint ?? .distantPast) < Date().addingTimeInterval(365 * 86400), fix {
      do { try Approval.seed(); seeded = true; hint = Approval.hintDate() } catch {}
    }
    let approved = (hint ?? .distantPast) > Date().addingTimeInterval(7 * 86400)
    checks.append(Check(name: "picker_approval", ok: approved,
                        detail: approved ? (seeded ? "seeded; macOS will not ask about the private window picker" : "approved until \(ISO8601DateFormatter().string(from: hint!))") : "not approved",
                        fix: approved ? nil : "approve \"Clara Screen is requesting to bypass the system private window picker\" once when it appears"))

    var out: JSON = ["ok": checks.allSatisfy(\.ok), "restarted": restarted, "seeded_approval": seeded,
                     "checks": checks.map { c -> JSON in var j: JSON = ["name": c.name, "ok": c.ok, "detail": c.detail]; if let f = c.fix { j["fix"] = f }; return j }]
    if let hello { out["helper"] = hello }
    return out
  }

  static func print(_ r: JSON) {
    for c in r["checks"] as? [JSON] ?? [] {
      Swift.print("\((c["ok"] as? Bool) == true ? "ok  " : "FAIL") \(c["name"]!): \(c["detail"]!)")
      if let f = c["fix"] { Swift.print("      fix: \(f)") }
    }
    if r["restarted"] as? Bool == true { Swift.print("(restarted the helper once to pick up Screen Recording)") }
  }
}
#endif
