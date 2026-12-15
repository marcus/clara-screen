import Foundation

/// What draws an app's windows, as far as it changes how the helper reads and drives them. A Chromium browser and
/// an Electron app build a page's accessibility tree only when asked (WebContent), and take posted events by another
/// route than an AppKit app, as a Catalyst app does.
public enum AppKind: Equatable, Sendable { case chromium, electron, catalyst, appKit }

/// How an app's kind is told from its bundle: its identifier, the keys of its Info.plist and what lies at a few
/// fixed places inside it. Nothing here reads a disk. `plist`, `exists` and `list` are the caller's, and the last
/// two take a path from the root of the bundle.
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
  /// The most names the folder of helper apps may hold. One that holds more is not looked into, and it is not read
  /// to its end to find that out (`names`).
  public static let helperEntries = 256
  /// How long a caller waits for a bundle to be read off its disk, in seconds, and the most bundles that are being
  /// read at one time (AppKinds).
  public static let readCeiling: TimeInterval = 1
  public static let readsAtOnce = 16

  /// What a bundle says of its app.
  public struct Reading: Equatable, Sendable {
    /// The kind the rules give.
    public var kind: AppKind
    /// Only the last rule says so: a web engine lies in a helper app that the app keeps. That tells what lies in the
    /// bundle and not which process draws a page: a helper app is a process of its own, with a bundle of its own.
    /// So the kind holds for a running app only once a page was seen in one of its windows (AppKinds).
    public var byHelperAlone: Bool
    public init(kind: AppKind, byHelperAlone: Bool = false) { self.kind = kind; self.byHelperAlone = byHelperAlone }
  }

  /// The kind of the app whose bundle this is, by `reading`, with its Info.plist already read.
  public static func classify(identifier: String?, plist: [String: Any], exists: (String) -> Bool, list: (String) -> [String]) -> AppKind {
    reading(identifier: identifier, plist: { plist }, exists: exists, list: list).kind
  }

  /// What the bundle says of its app. `identifier` is its bundle identifier and `plist` reads its Info.plist: it is
  /// asked only of an app that its identifier does not tell, so a browser known by its identifier costs no look at
  /// its bundle. `exists` says whether a folder lies at a path, and `list` names the folders that lie directly in a
  /// folder: nothing for one that is not there, and nothing for one that holds more than `helperEntries` names.
  ///
  /// The last rule is for an app that keeps its web engine in a helper app: one of the frameworks above in the
  /// Contents/Frameworks of an app directly in Contents/Helpers. It is asked only of an app that no other rule
  /// fits, so it can only change what would be taken for an AppKit app, and what it finds is marked
  /// (`byHelperAlone`). It looks one level down and no further: the helper apps are listed once, the first
  /// `helperApps` of them by name are looked into, and each is asked for the two frameworks at their fixed place.
  /// A helper app of a helper app is not looked into.
  public static func reading(identifier: String?, plist: () -> [String: Any], exists: (String) -> Bool, list: (String) -> [String]) -> Reading {
    let id = (identifier ?? "").lowercased()
    if chromiumPrefixes.contains(where: { id.hasPrefix($0) }) { return Reading(kind: .chromium) }
    let keys = plist()
    if ((keys["NSPrincipalClass"] as? String) ?? "").lowercased().contains("atomapplication") || keys["ElectronAsarIntegrity"] != nil { return Reading(kind: .electron) }
    if let own = engine(in: frameworksPath, exists) { return Reading(kind: own) }
    if keys["UIApplicationSceneManifest"] != nil || keys["UIDeviceFamily"] != nil { return Reading(kind: .catalyst) }
    let helpers = list(helpersPath).filter { $0.lowercased().hasSuffix(".app") }.sorted().prefix(helperApps)
    for helper in helpers {
      if let theirs = engine(in: "\(helpersPath)/\(helper)/\(frameworksPath)", exists) { return Reading(kind: theirs, byHelperAlone: true) }
    }
    return Reading(kind: .appKit)
  }

  /// The names a folder gives, taken one at a time for as long as there are no more than `most`: nil for a folder
  /// that holds more, found out at the first name past `most` and not at the folder's end. `next` gives the next
  /// name, and nil after the last.
  public static func names(most: Int, next: () -> String?) -> [String]? {
    var names: [String] = []
    while let name = next() {
      if names.count == most { return nil }
      names.append(name)
    }
    return names
  }

  /// The kind that a framework in `folder` marks, or nil when neither of the two lies there.
  private static func engine(in folder: String, _ exists: (String) -> Bool) -> AppKind? {
    frameworks.first(where: { exists("\(folder)/\($0.name)") })?.kind
  }
}
