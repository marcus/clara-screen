import Foundation

/// A stale result means a previous or cached grant disagrees with a fresh
/// denial. Revocation looks the same. Never infer an enabled Settings switch.
public enum PermissionStatus: String, Codable, Sendable {
  case missing, granted, stale, restartNeeded, unknown
}

public enum SetupPermission: String, CaseIterable, Sendable {
  case accessibility, screenRecording

  public var settingsURL: URL {
    let pane = self == .accessibility ? "Privacy_Accessibility" : "Privacy_ScreenCapture"
    return URL(string: "x-apple.systempreferences:com.apple.preference.security?\(pane)")!
  }
}

public enum AgentStatus: String, Codable, Sendable {
  case running, inactive, notInstalled
}

public enum LoginStatus: String, Codable, Sendable {
  case enabled, disabled, requiresApproval, managed, unavailable
}

public enum ConnectionStatus: String, Codable, Sendable {
  case unchecked, unavailable, ready
}

/// One sample from the helper and one from a fresh copy of the same binary.
/// A nil fresh read indicates a failed probe, never a refused permission.
public struct OnboardingState: Encodable, Equatable, Sendable {
  public private(set) var accessibility: PermissionStatus = .unknown
  public private(set) var screenRecording: PermissionStatus = .unknown
  public let automation = "Automation is optional. macOS asks the app running the CLI or MCP client for access to individual apps."
  public let needsMove: Bool
  public static let moveMessage = "Move Clara Screen.app to /Applications first."
  public var launchAtLogin: LoginStatus
  public var launchAgent: AgentStatus
  public var helperConnected = false
  public var cli: ConnectionStatus = .unchecked
  public var mcp: ConnectionStatus = .unchecked
  public let snippets: [String: String]

  public static func needsMove(_ bundlePath: String) -> Bool {
    bundlePath.hasPrefix("/Volumes/") || bundlePath.contains("/AppTranslocation/")
  }

  public init(command: String, launchAgent: AgentStatus = .notInstalled, launchAtLogin: LoginStatus = .unavailable,
              bundled: Bool = false, bundlePath: String = "") {
    self.launchAgent = launchAgent
    self.launchAtLogin = launchAtLogin
    needsMove = Self.needsMove(bundlePath)
    guard !needsMove else { snippets = [:]; return }
    var commands = Self.commands(command)
    if bundled { commands["Install CLI"] = Self.shellQuote(command) + " install-cli" }
    snippets = commands
  }

  public subscript(permission: SetupPermission) -> PermissionStatus {
    permission == .accessibility ? accessibility : screenRecording
  }

  public mutating func update(running: GrantWatch.Grants, fresh: GrantWatch.Grants?,
                              previouslyGranted: GrantWatch.Grants = (false, false)) {
    func status(_ current: Bool, _ checked: Bool?, _ previous: Bool) -> PermissionStatus {
      guard let checked else { return .unknown }
      if !checked { return current || previous ? .stale : .missing }
      return current ? .granted : .restartNeeded
    }
    // Accessibility updates live. Only Screen Recording caches a denial until restart.
    accessibility = fresh?.ax == true ? .granted : status(running.ax, fresh?.ax, previouslyGranted.ax || accessibility == .granted || accessibility == .stale)
    screenRecording = status(running.screen, fresh?.screen, previouslyGranted.screen || screenRecording == .granted || screenRecording == .stale)
  }

  public var ready: Bool {
    !needsMove && helperConnected && cli == .ready && mcp == .ready && accessibility == .granted && screenRecording == .granted
  }

  private static func shellQuote(_ command: String) -> String {
    "'" + command.replacingOccurrences(of: "'", with: "'\\''") + "'"
  }

  private static func commands(_ command: String) -> [String: String] {
    let shell = shellQuote(command)
    func args(_ caller: String) -> [String] { ["mcp", "--profile", "readonly", "--caller", caller] }
    func server(_ caller: String) -> [String: Any] { ["command": command, "args": args(caller)] }
    func json(_ obj: [String: Any]) -> String {
      // Only strings, arrays and dictionaries constructed here.
      String(decoding: try! JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys, .withoutEscapingSlashes]), as: UTF8.self)
    }
    return [
      "CLI": "\(shell) health",
      "Claude Code": "claude mcp add --transport stdio clara-screen -- \(shell) \(args("claude-code").joined(separator: " "))",
      "Codex": "codex mcp add clara-screen -- \(shell) \(args("codex").joined(separator: " "))",
      "Cursor": json(["mcpServers": ["clara-screen": server("cursor")]]),
      "Generic MCP": json(server("mcp-client")),
    ]
  }
}

/// Prefer open space beside Settings. On a small display overlap the sidebar
/// instead of covering the permission switches on the right.
public enum GuidePlacement {
  public static func origin(settings: CGRect, visible: CGRect, size: CGSize) -> CGPoint {
    let area = visible.insetBy(dx: 8, dy: 8)
    let right = settings.maxX + 12, left = settings.minX - size.width - 12
    let x = right + size.width <= area.maxX ? right : left
    return CGPoint(x: max(area.minX, min(x, area.maxX - size.width)),
                   y: max(area.minY, min(settings.maxY - size.height - 32, area.maxY - size.height)))
  }
}
