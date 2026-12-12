import Foundation

/// Shared with the overlay renderer. Registration supplies defaults without
/// overwriting a choice made through Settings or the defaults command.
public enum PreferencesState {
  public static let cursorVisible = "ClaraScreen.cursorVisible"
  public static let cursorLingerSeconds = "ClaraScreen.cursorLingerSeconds"
  public static let windowOutlinesVisible = "ClaraScreen.windowOutlinesVisible"
  public static let defaultLinger = 15.0
  public static let lingerOptions = [1.5, 5, defaultLinger, 30, 60]

  public static func register(in defaults: UserDefaults = .standard) {
    defaults.register(defaults: [
      cursorVisible: true, cursorLingerSeconds: defaultLinger, windowOutlinesVisible: true,
    ])
  }
}

/// Sparkle reads these values directly from the main bundle. Never start it
/// on a bare executable or a partial configuration, even for a manual check.
public enum SparkleConfig: Equatable, Sendable {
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
