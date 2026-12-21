import Foundation

/// Shared with the overlay renderer. Registration supplies defaults without
/// overwriting a choice made through Settings or the defaults command.
public enum PreferencesState {
  public static let cursorVisible = "ClaraScreen.cursorVisible"
  public static let cursorLingerSeconds = "ClaraScreen.cursorLingerSeconds"
  public static let windowOutlinesVisible = "ClaraScreen.windowOutlinesVisible"
  public static let notesVisible = "ClaraScreen.notesVisible"
  /// Whether screen recordings and screen sharing show notes and agent cursors. Clara Screen's own captures leave
  /// the helper's windows out either way (Capture.excluded).
  public static let inRecordings = "ClaraScreen.overlaysInRecordings"
  public static let defaultLinger = 15.0
  public static let lingerOptions = [1.5, 5, defaultLinger, 30, 60]

  public static func register(in defaults: UserDefaults = .standard) {
    defaults.register(defaults: [
      cursorVisible: true, cursorLingerSeconds: defaultLinger, windowOutlinesVisible: true,
      notesVisible: true, inRecordings: false,
    ])
  }
}

/// Sparkle reads these values directly from the main bundle. Never start it
/// on a bare executable or a partial configuration, even for a manual check.
public enum SparkleConfig: Equatable, Sendable {
  case localSource
  case standalone
  case configured
  case unconfigured(reason: String)

  public static func evaluate(bundlePath: String, feedURL: String?, publicKey: String?) -> Self {
    guard (bundlePath as NSString).pathExtension.lowercased() == "app",
          let feedURL, let feed = URLComponents(string: feedURL, encodingInvalidCharacters: false),
          feed.scheme?.lowercased() == "https", let host = feed.host, !host.isEmpty,
          feed.user == nil, feed.password == nil, feed.url != nil,
          (1...65535).contains(feed.port ?? 443),
          let publicKey, !publicKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
      return .unconfigured(reason: "Automatic updates require a signed release build with a feed URL.")
    }
    return .configured
  }
}

/// Read once at startup so Settings and off-main hello replies describe the same build.
public struct HelperBuild: Sendable {
  public static let current = HelperBuild(bundlePath: Bundle.main.bundlePath, info: Bundle.main.infoDictionary ?? [:])

  public let version: String
  public let build: String
  public let updates: SparkleConfig

  public init(bundlePath: String, info: [String: Any]) {
    guard (bundlePath as NSString).pathExtension.lowercased() == "app" else {
      version = helperVersion
      build = "dev"
      updates = .standalone
      return
    }
    let short = info["CFBundleShortVersionString"] as? String ?? ""
    let revision = info["CFBundleVersion"] as? String ?? ""
    version = short.wholeMatch(of: #/[0-9]+(\.[0-9]+){1,2}/#) != nil ? short : helperVersion
    build = revision.wholeMatch(of: #/[a-fA-F0-9]+/#) != nil ? revision : "dev"
    if info["ClaraScreenUpdateChannel"] as? String == "local",
       info["SUFeedURL"] == nil, info["SUPublicEDKey"] == nil {
      updates = .localSource
    } else {
      updates = SparkleConfig.evaluate(bundlePath: bundlePath, feedURL: info["SUFeedURL"] as? String,
                                       publicKey: info["SUPublicEDKey"] as? String)
    }
  }

  public var updateChannel: String {
    switch updates {
    case .localSource: "local"
    case .standalone: "standalone"
    case .configured: "sparkle"
    case .unconfigured: "unconfigured"
    }
  }
}
