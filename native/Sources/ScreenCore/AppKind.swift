import Foundation

/// What draws an app's windows, as far as it changes how the helper reads and drives them. A Chromium browser and
/// an Electron app build a page's accessibility tree only when asked (WebContent), and take posted events by another
/// route than an AppKit app, as a Catalyst app does.
public enum AppKind: Equatable, Sendable { case chromium, electron, catalyst, appKit }

/// How an app's kind is told from its bundle: its identifier, the keys of its Info.plist and what lies at a few
/// fixed places inside it. Nothing here reads a disk. `exists` and `list` are the caller's, and both take a path
/// from the root of the bundle.
///
/// Peekaboo's classifier rules (MIT, Peter Steinberger): Chromium by bundle prefix, Electron and Catalyst by
/// Info.plist keys. An Electron Framework or Chromium Embedded Framework inside Contents/Frameworks also marks the
/// app (Opera, Dia, Spotify), following vercel-labs/agent-desktop (Apache-2.0), system/renderer_kind.rs.
public enum AppKindRules {
  /// Bundle identifiers of Chromium browsers, in lower case. An identifier that starts with one is one.
  public static let chromiumPrefixes = ["com.google.chrome", "org.chromium.chromium", "com.microsoft.edgemac", "com.brave.browser", "com.vivaldi.vivaldi", "company.thebrowser.browser"]
  /// The frameworks that mark an app, and the kind each one marks it as. Electron's is asked first.
  public static let frameworks: [(name: String, kind: AppKind)] = [
    ("Electron Framework.framework", .electron), ("Chromium Embedded Framework.framework", .chromium),
  ]
  /// Where a bundle keeps its frameworks, and where an app keeps its helper apps.
  public static let frameworksPath = "Contents/Frameworks"
  public static let helpersPath = "Contents/Helpers"
  /// The most helper apps that are looked into, taken in the order of their names. An app keeps a handful.
  public static let helperApps = 16

  /// The kind of the app whose bundle this is. `identifier` is its bundle identifier and `plist` its Info.plist.
  /// `exists` says whether something lies at a path, and `list` names what lies directly in a folder (nothing for a
  /// folder that is not there).
  ///
  /// The last rule is for an app that keeps its web engine in a helper app: one of the frameworks above in the
  /// Contents/Frameworks of an app directly in Contents/Helpers. It is asked only of an app that no other rule
  /// fits, so it can only change what would be taken for an AppKit app. It looks one level down and no further:
  /// the helper apps are listed once, the first `helperApps` of them by name are looked into, and each is asked for
  /// the two frameworks at their fixed place. A helper app of a helper app is not looked into.
  public static func classify(identifier: String?, plist: [String: Any], exists: (String) -> Bool, list: (String) -> [String]) -> AppKind {
    let id = (identifier ?? "").lowercased()
    if chromiumPrefixes.contains(where: { id.hasPrefix($0) }) { return .chromium }
    if ((plist["NSPrincipalClass"] as? String) ?? "").lowercased().contains("atomapplication") || plist["ElectronAsarIntegrity"] != nil { return .electron }
    if let own = engine(in: frameworksPath, exists) { return own }
    if plist["UIApplicationSceneManifest"] != nil || plist["UIDeviceFamily"] != nil { return .catalyst }
    let helpers = list(helpersPath).filter { $0.lowercased().hasSuffix(".app") }.sorted().prefix(helperApps)
    for helper in helpers {
      if let theirs = engine(in: "\(helpersPath)/\(helper)/\(frameworksPath)", exists) { return theirs }
    }
    return .appKit
  }

  /// The kind that a framework in `folder` marks, or nil when neither of the two lies there.
  private static func engine(in folder: String, _ exists: (String) -> Bool) -> AppKind? {
    frameworks.first(where: { exists("\(folder)/\($0.name)") })?.kind
  }
}
