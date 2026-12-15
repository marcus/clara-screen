import XCTest
@testable import ScreenCore

/// A bundle made up for a test: its identifier, its Info.plist, and what lies in it, each by its path from the
/// bundle's root. A folder is there when something lies in it.
private struct FakeBundle {
  var identifier: String? = "example.ferrydesk"
  var plist: [String: Any] = [:]
  var paths: [String] = []
  /// A folder names what lies in it in the order given, or the other way round.
  var listedBackwards = false
}

final class AppKindTests: XCTestCase {
  private let electron = "Electron Framework.framework"
  private let embedded = "Chromium Embedded Framework.framework"
  /// Every path that was asked for, and every folder that was listed, by the last call of `kind`.
  private var asked: [String] = []
  private var listed: [String] = []

  /// How often the Info.plist was read by the last call of `reading`.
  private var plistReads = 0

  private func exists(in bundle: FakeBundle) -> (String) -> Bool {
    { path in
      self.asked.append(path)
      return bundle.paths.contains { $0 == path || $0.hasPrefix(path + "/") }
    }
  }

  private func list(in bundle: FakeBundle) -> (String) -> [String] {
    { folder in
      self.listed.append(folder)
      var names: [String] = []
      for path in bundle.paths where path.hasPrefix(folder + "/") {
        let name = String(path.dropFirst(folder.count + 1).prefix { $0 != "/" })
        if !names.contains(name) { names.append(name) }
      }
      return bundle.listedBackwards ? names.reversed() : names
    }
  }

  private func kind(_ bundle: FakeBundle) -> AppKind {
    asked = []; listed = []
    return AppKindRules.classify(identifier: bundle.identifier, plist: bundle.plist, exists: exists(in: bundle), list: list(in: bundle))
  }

  /// What the bundle says, with the mark of the rule for a helper app, its Info.plist read only when it is asked for.
  private func reading(_ bundle: FakeBundle) -> AppKindRules.Reading {
    asked = []; listed = []; plistReads = 0
    return AppKindRules.reading(identifier: bundle.identifier, plist: { self.plistReads += 1; return bundle.plist },
                                exists: exists(in: bundle), list: list(in: bundle))
  }

  /// A helper app of the made-up app, with one thing in its own frameworks.
  private func helper(_ name: String, holds framework: String) -> String {
    "Contents/Helpers/\(name).app/Contents/Frameworks/\(framework)"
  }

  func testAnAppIsToldByItsIdentifierItsPlistAndItsOwnFrameworks() {
    for prefix in AppKindRules.chromiumPrefixes {
      XCTAssertEqual(kind(FakeBundle(identifier: prefix)), .chromium, prefix)
      XCTAssertEqual(kind(FakeBundle(identifier: prefix.uppercased() + ".Beta")), .chromium, "by its start, in any case")
    }
    XCTAssertEqual(kind(FakeBundle(plist: ["NSPrincipalClass": "AtomApplication"])), .electron)
    XCTAssertEqual(kind(FakeBundle(plist: ["ElectronAsarIntegrity": ["Resources/app.asar": "x"]])), .electron)
    XCTAssertEqual(kind(FakeBundle(paths: ["Contents/Frameworks/\(electron)"])), .electron)
    XCTAssertEqual(kind(FakeBundle(paths: ["Contents/Frameworks/\(embedded)"])), .chromium)
    XCTAssertEqual(kind(FakeBundle(paths: ["Contents/Frameworks/\(embedded)", "Contents/Frameworks/\(electron)"])), .electron,
                   "Electron's framework is asked for first")
    XCTAssertEqual(kind(FakeBundle(plist: ["UIDeviceFamily": [2]])), .catalyst)
    XCTAssertEqual(kind(FakeBundle(plist: ["UIApplicationSceneManifest": [:] as [String: Any]])), .catalyst)
    XCTAssertEqual(kind(FakeBundle(plist: ["UIDeviceFamily": [2]], paths: ["Contents/Frameworks/\(embedded)"])), .chromium,
                   "a web engine among its own frameworks comes before the keys of a Catalyst app")
    XCTAssertEqual(kind(FakeBundle()), .appKit)
    XCTAssertEqual(kind(FakeBundle(identifier: nil)), .appKit)
    XCTAssertEqual(kind(FakeBundle(paths: ["Contents/Frameworks/Ferry Charts.framework", "Contents/MacOS/Ferry Desk"])), .appKit)
  }

  func testAWebEngineInAHelperAppMarksTheAppThatKeepsIt() {
    XCTAssertEqual(kind(FakeBundle(paths: [helper("Ferry Web", holds: embedded)])), .chromium)
    XCTAssertEqual(kind(FakeBundle(paths: [helper("Ferry Web", holds: electron)])), .electron)
    // Beside helper apps that hold none, and whatever order the folder names them in.
    let among = [helper("Ferry Charts", holds: "Ferry Charts.framework"), helper("Ferry Web", holds: embedded),
                 helper("Ferry Updater", holds: "Ferry Charts.framework")]
    XCTAssertEqual(kind(FakeBundle(paths: among)), .chromium)
    XCTAssertEqual(kind(FakeBundle(paths: among, listedBackwards: true)), .chromium)
    // Two helper apps with an engine each: the first by name says which, however they are listed.
    let two = [helper("B Pages", holds: embedded), helper("A Pages", holds: electron)]
    XCTAssertEqual(kind(FakeBundle(paths: two)), .electron)
    XCTAssertEqual(kind(FakeBundle(paths: two, listedBackwards: true)), .electron)
    // The folder's name for an app ends in ".app" in any case.
    XCTAssertEqual(kind(FakeBundle(paths: ["Contents/Helpers/Ferry Web.APP/Contents/Frameworks/\(embedded)"])), .chromium)
  }

  func testOnlyTheFrameworksOfAnAppDirectlyAmongTheHelpersCount() {
    let elsewhere = [
      "Contents/Helpers/Ferry Web.app/Contents/Helpers/Ferry Pages.app/Contents/Frameworks/\(embedded)",  // a helper's helper
      "Contents/Helpers/\(embedded)",                                             // not in an app
      "Contents/Helpers/Tools/Contents/Frameworks/\(embedded)",                   // in a folder that is no app
      "Contents/Helpers/Ferry Web.app/Contents/Resources/\(embedded)",            // in the app, not among its frameworks
      "Contents/Helpers/Ferry Web.app/Contents/Frameworks/Nested/\(embedded)",    // below its frameworks
      "Contents/Helpers/Ferry Web.app/Contents/Frameworks/Ferry Charts.framework", // a framework that is no web engine
      "Contents/PlugIns/Ferry Web.app/Contents/Frameworks/\(embedded)",
      "Contents/Library/LoginItems/Ferry Web.app/Contents/Frameworks/\(embedded)",
      "Contents/Resources/Ferry Web.app/Contents/Frameworks/\(embedded)",
      "Contents/Frameworks/Ferry Web.app/Contents/Frameworks/\(embedded)",
    ]
    for path in elsewhere { XCTAssertEqual(kind(FakeBundle(paths: [path])), .appKit, path) }
    XCTAssertEqual(kind(FakeBundle(paths: elsewhere)), .appKit, "nor all of them together")

    // What was looked at for that last bundle: the helpers were listed once, and nothing was asked for but the two
    // frameworks at their fixed place, in the app and in each app among its helpers.
    XCTAssertEqual(listed, ["Contents/Helpers"])
    XCTAssertEqual(asked, [
      "Contents/Frameworks/\(electron)", "Contents/Frameworks/\(embedded)",
      "Contents/Helpers/Ferry Web.app/Contents/Frameworks/\(electron)", "Contents/Helpers/Ferry Web.app/Contents/Frameworks/\(embedded)",
    ])
  }

  func testNoMoreHelperAppsAreLookedIntoThanAFixedNumber() {
    XCTAssertEqual(AppKindRules.helperApps, 16)
    func bundle(engineIn place: Int, backwards: Bool = false) -> FakeBundle {
      let paths = (1...20).map { helper(String(format: "Helper %02d", $0), holds: $0 == place ? embedded : "Ferry Charts.framework") }
      return FakeBundle(paths: paths, listedBackwards: backwards)
    }
    XCTAssertEqual(kind(bundle(engineIn: 16)), .chromium, "the sixteenth by name is looked into")
    XCTAssertEqual(kind(bundle(engineIn: 16, backwards: true)), .chromium)
    XCTAssertEqual(kind(bundle(engineIn: 17)), .appKit, "the seventeenth is not")
    XCTAssertEqual(listed, ["Contents/Helpers"], "the helpers are listed once")
    XCTAssertEqual(asked.count, 2 + 2 * 16, "two frameworks in the app, and two in each of sixteen helper apps")
    XCTAssertFalse(asked.contains { $0.contains("Helper 17") })
    XCTAssertEqual(kind(bundle(engineIn: 17, backwards: true)), .appKit, "by name, not by the order they are listed in")
  }

  func testTheHelpersAreLookedAtOnlyForAnAppThatNoOtherRuleFits() {
    let engine = [helper("Ferry Web", holds: embedded)]
    let fitted: [(FakeBundle, AppKind)] = [
      (FakeBundle(identifier: AppKindRules.chromiumPrefixes[0], paths: engine), .chromium),
      (FakeBundle(plist: ["ElectronAsarIntegrity": [:] as [String: Any]], paths: engine), .electron),
      (FakeBundle(paths: engine + ["Contents/Frameworks/\(electron)"]), .electron),
      // A Catalyst app stays one: the rule changes only what would be taken for an AppKit app.
      (FakeBundle(plist: ["UIDeviceFamily": [2]], paths: engine), .catalyst),
    ]
    for (bundle, expected) in fitted {
      XCTAssertEqual(kind(bundle), expected)
      XCTAssertEqual(listed, [], "its helpers were not listed")
      XCTAssertFalse(asked.contains { $0.hasPrefix("Contents/Helpers") })
    }
    // An app with no helpers folder: listed once, found empty, and nothing more is asked.
    XCTAssertEqual(kind(FakeBundle()), .appKit)
    XCTAssertEqual(listed, ["Contents/Helpers"])
    XCTAssertEqual(asked.count, 2)
  }

  // MARK: what the rule for a helper app finds is marked, and the reads are bounded

  func testOnlyTheRuleForAHelperAppMarksWhatItFinds() {
    typealias Reading = AppKindRules.Reading
    XCTAssertEqual(reading(FakeBundle(paths: [helper("Ferry Web", holds: embedded)])), Reading(kind: .chromium, byHelperAlone: true))
    XCTAssertEqual(reading(FakeBundle(paths: [helper("Ferry Web", holds: electron)])), Reading(kind: .electron, byHelperAlone: true))
    // Every other rule says what the app itself is, with or without such a helper app beside it.
    let engine = [helper("Ferry Web", holds: embedded)]
    let told: [(FakeBundle, AppKind)] = [
      (FakeBundle(identifier: AppKindRules.chromiumPrefixes[0]), .chromium),
      (FakeBundle(identifier: AppKindRules.chromiumPrefixes[0], paths: engine), .chromium),
      (FakeBundle(plist: ["NSPrincipalClass": "AtomApplication"], paths: engine), .electron),
      (FakeBundle(plist: ["ElectronAsarIntegrity": [:] as [String: Any]]), .electron),
      (FakeBundle(paths: ["Contents/Frameworks/\(embedded)"]), .chromium),
      (FakeBundle(paths: engine + ["Contents/Frameworks/\(electron)"]), .electron),
      (FakeBundle(plist: ["UIDeviceFamily": [2]], paths: engine), .catalyst),
      (FakeBundle(), .appKit),
      (FakeBundle(paths: [helper("Ferry Charts", holds: "Ferry Charts.framework")]), .appKit),
    ]
    for (bundle, expected) in told { XCTAssertEqual(reading(bundle), Reading(kind: expected), "\(bundle.identifier ?? "") \(bundle.paths)") }
    // The kind alone is what `classify` gives, as before.
    XCTAssertEqual(kind(FakeBundle(paths: engine)), .chromium)
  }

  func testABrowserKnownByItsIdentifierCostsNoLookAtItsBundle() {
    // Everything in this bundle would say something else, were it looked at.
    let browser = FakeBundle(identifier: AppKindRules.chromiumPrefixes[1] + ".canary", plist: ["UIDeviceFamily": [2]],
                             paths: ["Contents/Frameworks/\(electron)", helper("Ferry Web", holds: electron)])
    XCTAssertEqual(reading(browser), AppKindRules.Reading(kind: .chromium))
    XCTAssertEqual(plistReads, 0, "its Info.plist was not read")
    XCTAssertEqual(asked, [])
    XCTAssertEqual(listed, [])
    // Any other app has its Info.plist read once, whatever rule then fits.
    for bundle in [FakeBundle(), FakeBundle(plist: ["ElectronAsarIntegrity": [:] as [String: Any]]),
                   FakeBundle(paths: [helper("Ferry Web", holds: embedded)])] {
      _ = reading(bundle)
      XCTAssertEqual(plistReads, 1)
    }
  }

  func testAFolderIsNamedOnlyAsFarAsTheMostNamesItMayHold() {
    XCTAssertEqual(AppKindRules.helperEntries, 256)
    var pulls = 0
    /// Gives `count` names and then says that there are no more.
    func folder(of count: Int) -> () -> String? {
      pulls = 0
      return {
        pulls += 1
        return pulls > count ? nil : "Helper \(pulls).app"
      }
    }
    XCTAssertEqual(AppKindRules.names(most: 3, next: folder(of: 0)), [])
    XCTAssertEqual(AppKindRules.names(most: 3, next: folder(of: 3)), ["Helper 1.app", "Helper 2.app", "Helper 3.app"])
    XCTAssertEqual(pulls, 4, "three names and the end")
    XCTAssertNil(AppKindRules.names(most: 3, next: folder(of: 4)), "one name too many: the folder is not looked into")
    XCTAssertEqual(pulls, 4, "found out at the fourth name")
    XCTAssertNil(AppKindRules.names(most: 3, next: folder(of: 5000)))
    XCTAssertEqual(pulls, 4, "and not at the folder's end")
    XCTAssertNil(AppKindRules.names(most: 0, next: folder(of: 1)))
    XCTAssertEqual(pulls, 1)
  }
}
