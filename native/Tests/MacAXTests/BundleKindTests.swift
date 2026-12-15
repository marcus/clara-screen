import ScreenCore
import XCTest
@testable import clara_screen

/// The kind of an app as it is read off a disk: bundles laid out in a temporary folder, with made-up names and
/// empty folders where an app keeps its frameworks. No app is started and none that is installed is looked at.
final class BundleKindTests: XCTestCase {
  private let electron = "Electron Framework.framework"
  private let embedded = "Chromium Embedded Framework.framework"
  private var root: URL!

  override func setUpWithError() throws {
    root = FileManager.default.temporaryDirectory.appendingPathComponent("clara-screen-bundles-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
  }

  override func tearDown() {
    try? FileManager.default.removeItem(at: root)
  }

  /// Lays a bundle out with the folders named, each from its root, and an Info.plist when one is given.
  private func bundle(_ name: String, folders: [String], plist: [String: Any]? = nil) throws -> URL {
    let at = root.appendingPathComponent(name)
    for folder in ["Contents"] + folders {
      try FileManager.default.createDirectory(at: at.appendingPathComponent(folder), withIntermediateDirectories: true)
    }
    if let plist {
      let data = try PropertyListSerialization.data(fromPropertyList: plist, format: .xml, options: 0)
      try data.write(to: at.appendingPathComponent("Contents/Info.plist"))
    }
    return at
  }

  func testAWebEngineInAHelperAppOfABundleOnDiskMarksTheApp() throws {
    let plain = try bundle("Ferry Desk.app", folders: [
      "Contents/Frameworks/Ferry Charts.framework", "Contents/Helpers/Ferry Updater.app/Contents/Frameworks/Ferry Charts.framework",
    ])
    XCTAssertEqual(AX.kind(bundle: plain, identifier: "example.ferrydesk"), .appKit)

    let meet = try bundle("Ferry Meet.app", folders: [
      "Contents/Helpers/Ferry Updater.app/Contents/MacOS", "Contents/Helpers/Ferry Web.app/Contents/Frameworks/\(embedded)",
    ])
    XCTAssertEqual(AX.kind(bundle: meet, identifier: "example.ferrymeet"), .chromium)

    let notes = try bundle("Ferry Notes.app", folders: ["Contents/Helpers/Ferry Pages.app/Contents/Frameworks/\(electron)"])
    XCTAssertEqual(AX.kind(bundle: notes, identifier: "example.ferrynotes"), .electron)
  }

  func testTheOtherRulesReadTheSameBundleFirstAndNothingDeeperIsLookedInto() throws {
    let own = try bundle("Ferry Board.app", folders: ["Contents/Frameworks/\(embedded)"])
    XCTAssertEqual(AX.kind(bundle: own, identifier: "example.ferryboard"), .chromium)

    // The keys of its Info.plist are read off the same bundle: a Catalyst app stays one, whatever its helper holds.
    let pad = try bundle("Ferry Pad.app", folders: ["Contents/Helpers/Ferry Web.app/Contents/Frameworks/\(embedded)"],
                         plist: ["CFBundleIdentifier": "example.ferrypad", "UIDeviceFamily": [2]])
    XCTAssertEqual(AX.kind(bundle: pad, identifier: "example.ferrypad"), .catalyst)

    let deep = try bundle("Ferry Deep.app", folders: [
      "Contents/Helpers/Ferry Web.app/Contents/Helpers/Ferry Pages.app/Contents/Frameworks/\(embedded)",
      "Contents/Helpers/Tools/Contents/Frameworks/\(embedded)", "Contents/PlugIns/Ferry Web.app/Contents/Frameworks/\(embedded)",
    ])
    XCTAssertEqual(AX.kind(bundle: deep, identifier: "example.ferrydeep"), .appKit)

    // A process with no bundle is told by its identifier alone, and nothing is read.
    XCTAssertEqual(AX.kind(bundle: nil, identifier: "example.ferrydesk"), .appKit)
    XCTAssertEqual(AX.kind(bundle: root.appendingPathComponent("Not There.app"), identifier: "example.ferrydesk"), .appKit)
  }

  // MARK: what is asked of the disk stays inside the bundle, and is bounded

  /// A link at `path` in the bundle that names `target`: a path from the folder the link lies in, or one from the
  /// root of the disk.
  private func link(_ bundle: URL, _ path: String, to target: String) throws {
    let at = bundle.appendingPathComponent(path)
    try FileManager.default.createDirectory(at: at.deletingLastPathComponent(), withIntermediateDirectories: true)
    try FileManager.default.createSymbolicLink(atPath: at.path, withDestinationPath: target)
  }

  /// An empty plain file at `path` in the bundle.
  private func file(_ bundle: URL, _ path: String) throws {
    let at = bundle.appendingPathComponent(path)
    try FileManager.default.createDirectory(at: at.deletingLastPathComponent(), withIntermediateDirectories: true)
    XCTAssertTrue(FileManager.default.createFile(atPath: at.path, contents: nil))
  }

  /// A named pipe at `path` in the bundle. Opening one waits for a writer, so nothing here may open it.
  private func pipe(_ bundle: URL, _ path: String) throws {
    let at = bundle.appendingPathComponent(path)
    try FileManager.default.createDirectory(at: at.deletingLastPathComponent(), withIntermediateDirectories: true)
    XCTAssertEqual(mkfifo(at.path, 0o600), 0)
  }

  /// Whether the system finds something at `path` in the bundle when it follows every link: what shows that a
  /// link of a test leads where the test says.
  private func leads(_ bundle: URL, _ path: String) -> Bool {
    FileManager.default.fileExists(atPath: bundle.appendingPathComponent(path).path)
  }

  /// Where `at` lies once every link on the way to it is resolved.
  private func resolved(_ at: URL) throws -> String {
    let real = try XCTUnwrap(realpath(at.path, nil))
    defer { free(real) }
    return String(cString: real)
  }

  func testNoLinkIsFollowedOutOfTheBundle() throws {
    // Beside the bundles, outside every one of them: a folder of helper apps, a helper app, a folder of frameworks.
    let elsewhere = try bundle("Elsewhere", folders: [
      "Helpers/Ferry Web.app/Contents/Frameworks/\(embedded)", "Ferry Web.app/Contents/Frameworks/\(embedded)", "Frameworks/\(embedded)",
    ])
    let engine = "Contents/Helpers/Ferry Web.app/Contents/Frameworks/\(embedded)"

    let helpers = try bundle("Ferry Link.app", folders: [])
    try link(helpers, "Contents/Helpers", to: "../../Elsewhere/Helpers")
    XCTAssertTrue(leads(helpers, engine))
    XCTAssertEqual(AX.kind(bundle: helpers, identifier: "example.ferrylink"), .appKit, "the folder of helper apps is a link out")

    let app = try bundle("Ferry Link 2.app", folders: ["Contents/Helpers"])
    try link(app, "Contents/Helpers/Ferry Web.app", to: "../../../Elsewhere/Ferry Web.app")
    XCTAssertTrue(leads(app, engine))
    XCTAssertEqual(AX.kind(bundle: app, identifier: "example.ferrylink"), .appKit, "a helper app is a link out")

    let framework = try bundle("Ferry Link 3.app", folders: ["Contents/Helpers/Ferry Web.app/Contents/Frameworks"])
    try link(framework, engine, to: "../../../../../../Elsewhere/Frameworks/\(embedded)")
    XCTAssertTrue(leads(framework, engine))
    XCTAssertEqual(AX.kind(bundle: framework, identifier: "example.ferrylink"), .appKit, "the framework is a link out")

    // The older rule for the app's own frameworks asks the same way: their folder, or the framework, as a link out.
    let own = try bundle("Ferry Link 4.app", folders: [])
    try link(own, "Contents/Frameworks", to: "../../Elsewhere/Frameworks")
    XCTAssertTrue(leads(own, "Contents/Frameworks/\(embedded)"))
    XCTAssertEqual(AX.kind(bundle: own, identifier: "example.ferrylink"), .appKit, "the app's own frameworks are a link out")
    let ownOne = try bundle("Ferry Link 5.app", folders: ["Contents/Frameworks"])
    try link(ownOne, "Contents/Frameworks/\(embedded)", to: "../../../Elsewhere/Frameworks/\(embedded)")
    XCTAssertTrue(leads(ownOne, "Contents/Frameworks/\(embedded)"))
    XCTAssertEqual(AX.kind(bundle: ownOne, identifier: "example.ferrylink"), .appKit, "the app's own framework is a link out")

    // A link that names its place from the root of the disk, to a place outside the bundle.
    let rooted = try bundle("Ferry Link 6.app", folders: [])
    try link(rooted, "Contents/Helpers", to: elsewhere.appendingPathComponent("Helpers").path)
    XCTAssertTrue(leads(rooted, engine))
    XCTAssertEqual(AX.kind(bundle: rooted, identifier: "example.ferrylink"), .appKit)
    try FileManager.default.removeItem(at: rooted.appendingPathComponent("Contents/Helpers"))
    try link(rooted, "Contents/Helpers", to: try resolved(elsewhere) + "/Helpers")
    XCTAssertTrue(leads(rooted, engine))
    XCTAssertEqual(AX.kind(bundle: rooted, identifier: "example.ferrylink"), .appKit)
    // Such a link is not read as a path from its own folder either: "/Kept" is not the Kept beside the link.
    let misread = try bundle("Ferry Link 7.app", folders: ["Contents/Kept/Ferry Web.app/Contents/Frameworks/\(embedded)"])
    try link(misread, "Contents/Helpers", to: "/Kept")
    XCTAssertEqual(AX.kind(bundle: misread, identifier: "example.ferrylink"), .appKit)
    // And a link that leads above the bundle's root is not held at the root: the Kept it names is beside the
    // bundle, where nothing lies, and not the one in the bundle.
    let above = try bundle("Ferry Link 8.app", folders: ["Kept/Helpers/Ferry Web.app/Contents/Frameworks/\(embedded)"])
    try link(above, "Contents/Helpers", to: "../../Kept/Helpers")
    XCTAssertFalse(leads(above, engine))
    XCTAssertEqual(AX.kind(bundle: above, identifier: "example.ferrylink"), .appKit)
  }

  func testALinkThatStaysInsideTheBundleIsFollowed() throws {
    let engine = "Ferry Web.app/Contents/Frameworks/\(embedded)"
    let helpers = try bundle("Ferry In.app", folders: ["Contents/Kept/Helpers/\(engine)"])
    try link(helpers, "Contents/Helpers", to: "Kept/Helpers")
    XCTAssertEqual(AX.kind(bundle: helpers, identifier: "example.ferryin"), .chromium)

    let app = try bundle("Ferry In 2.app", folders: ["Contents/Helpers", "Contents/Kept/\(engine)"])
    try link(app, "Contents/Helpers/Ferry Web.app", to: "../Kept/Ferry Web.app")
    XCTAssertEqual(AX.kind(bundle: app, identifier: "example.ferryin"), .chromium)

    // Up to the bundle's root and down again is still inside it.
    let around = try bundle("Ferry In 3.app", folders: ["Contents/Kept/Helpers/\(engine)"])
    try link(around, "Contents/Helpers", to: "../Contents/./Kept/Helpers")
    XCTAssertEqual(AX.kind(bundle: around, identifier: "example.ferryin"), .chromium)

    let own = try bundle("Ferry In 4.app", folders: ["Contents/Versions/A/Frameworks/\(electron)"])
    try link(own, "Contents/Frameworks", to: "Versions/A/Frameworks")
    XCTAssertEqual(AX.kind(bundle: own, identifier: "example.ferryin"), .electron)

    // A link from the root of the disk that names a place in the bundle, by the path the bundle was given by and
    // by the path it resolves to.
    let given = try bundle("Ferry In 5.app", folders: ["Contents/Kept/\(engine)"])
    try link(given, "Contents/Helpers", to: given.appendingPathComponent("Contents/Kept").path)
    XCTAssertEqual(AX.kind(bundle: given, identifier: "example.ferryin"), .chromium)
    let real = try bundle("Ferry In 6.app", folders: ["Contents/Kept/\(engine)"])
    try link(real, "Contents/Helpers", to: try resolved(real) + "/Contents/Kept")
    XCTAssertEqual(AX.kind(bundle: real, identifier: "example.ferryin"), .chromium)

    // A path is led through a fixed number of links and no more, the number the system itself stops at: a chain
    // of that many is followed, one link more is not, and a link that names itself ends the look.
    let most = BundleDisk.links
    XCTAssertEqual(most, 32)
    func chained(_ name: String, links: Int) throws -> URL {
      let at = try bundle(name, folders: ["Contents/Kept/\(engine)"])
      try link(at, "Contents/Helpers", to: links == 1 ? "Kept" : "Hop 2")
      for hop in stride(from: 2, through: links, by: 1) { try link(at, "Contents/Hop \(hop)", to: hop == links ? "Kept" : "Hop \(hop + 1)") }
      return at
    }
    XCTAssertEqual(AX.kind(bundle: try chained("Ferry Chain.app", links: most), identifier: "example.ferryin"), .chromium)
    XCTAssertEqual(AX.kind(bundle: try chained("Ferry Chain 2.app", links: most + 1), identifier: "example.ferryin"), .appKit)
    let loop = try bundle("Ferry Loop.app", folders: [])
    try link(loop, "Contents/Helpers", to: "Helpers")
    XCTAssertEqual(AX.kind(bundle: loop, identifier: "example.ferryin"), .appKit)
  }

  func testABundleReachedThroughALinkIsStillItsOwnBundle() throws {
    let engine = "Ferry Web.app/Contents/Frameworks/\(embedded)"
    // The bundle lies in one place and is named by a link in another, as an app that is linked into a folder of apps.
    let real = try bundle("Kept Apps/Ferry Real.app", folders: ["Contents/Kept/Helpers/\(engine)", "Contents/Versions/A/Frameworks"])
    try link(real, "Contents/Helpers", to: "Kept/Helpers")
    let alias = root.appendingPathComponent("Ferry Alias.app")
    try FileManager.default.createSymbolicLink(atPath: alias.path, withDestinationPath: "Kept Apps/Ferry Real.app")
    XCTAssertEqual(AX.kind(bundle: alias, identifier: "example.ferryreal"), .chromium, "by the link")
    XCTAssertEqual(AX.kind(bundle: real, identifier: "example.ferryreal"), .chromium, "by where it lies")
    // Inside is judged against where the bundle lies: a link that goes up to the bundle's root and down again is
    // followed, and one that leaves the bundle for the folder beside it is not.
    let own = try bundle("Kept Apps/Ferry Real 2.app", folders: ["Contents/Versions/A/Frameworks/\(electron)"])
    try link(own, "Contents/Frameworks", to: "../Contents/Versions/A/Frameworks")
    let ownAlias = root.appendingPathComponent("Ferry Alias 2.app")
    try FileManager.default.createSymbolicLink(atPath: ownAlias.path, withDestinationPath: "Kept Apps/Ferry Real 2.app")
    XCTAssertEqual(AX.kind(bundle: ownAlias, identifier: "example.ferryreal"), .electron)
    let out = try bundle("Kept Apps/Ferry Real 3.app", folders: [])
    _ = try bundle("Kept Apps/Beside", folders: ["Frameworks/\(electron)"])
    try link(out, "Contents/Frameworks", to: "../../Beside/Frameworks")
    let outAlias = root.appendingPathComponent("Ferry Alias 3.app")
    try FileManager.default.createSymbolicLink(atPath: outAlias.path, withDestinationPath: "Kept Apps/Ferry Real 3.app")
    XCTAssertTrue(leads(outAlias, "Contents/Frameworks/\(electron)"))
    XCTAssertEqual(AX.kind(bundle: outAlias, identifier: "example.ferryreal"), .appKit)
    // A link from the root of the disk that names the bundle by its alias is inside, asked by the alias.
    let named = try bundle("Kept Apps/Ferry Real 4.app", folders: ["Contents/Kept/\(engine)"])
    let namedAlias = root.appendingPathComponent("Ferry Alias 4.app")
    try FileManager.default.createSymbolicLink(atPath: namedAlias.path, withDestinationPath: "Kept Apps/Ferry Real 4.app")
    try link(named, "Contents/Helpers", to: namedAlias.appendingPathComponent("Contents/Kept").path)
    XCTAssertEqual(AX.kind(bundle: namedAlias, identifier: "example.ferryreal"), .chromium)
    // And one that names the bundle by where it lies is inside too, though the bundle was asked about by its alias.
    let lies = try bundle("Kept Apps/Ferry Real 5.app", folders: ["Contents/Kept/\(engine)"])
    let liesAlias = root.appendingPathComponent("Ferry Alias 5.app")
    try FileManager.default.createSymbolicLink(atPath: liesAlias.path, withDestinationPath: "Kept Apps/Ferry Real 5.app")
    try link(lies, "Contents/Helpers", to: try resolved(lies) + "/Contents/Kept")
    XCTAssertEqual(AX.kind(bundle: liesAlias, identifier: "example.ferryreal"), .chromium)
  }

  func testLinksInsideAFrameworkLeaveItAFramework() throws {
    /// A framework laid out as one is, with its current version, its binary and its resources as links inside it.
    func framework(_ bundle: URL, _ path: String, binary: String) throws {
      try FileManager.default.createDirectory(at: bundle.appendingPathComponent("\(path)/Versions/A/Resources"), withIntermediateDirectories: true)
      try file(bundle, "\(path)/Versions/A/\(binary)")
      try link(bundle, "\(path)/Versions/Current", to: "A")
      try link(bundle, "\(path)/\(binary)", to: "Versions/Current/\(binary)")
      try link(bundle, "\(path)/Resources", to: "Versions/Current/Resources")
    }
    let own = try bundle("Ferry Frame.app", folders: [])
    try framework(own, "Contents/Frameworks/\(electron)", binary: "Electron Framework")
    XCTAssertEqual(AX.reading(bundle: own, identifier: "example.ferryframe"), AppKindRules.Reading(kind: .electron))

    let kept = try bundle("Ferry Frame 2.app", folders: [])
    try framework(kept, "Contents/Helpers/Ferry Web.app/Contents/Frameworks/\(embedded)", binary: "Chromium Embedded Framework")
    XCTAssertEqual(AX.reading(bundle: kept, identifier: "example.ferryframe"), AppKindRules.Reading(kind: .chromium, byHelperAlone: true))

    // The framework's own folder as a link to where it is kept in the bundle.
    let linked = try bundle("Ferry Frame 3.app", folders: ["Contents/Frameworks"])
    try framework(linked, "Contents/Kept/\(electron)", binary: "Electron Framework")
    try link(linked, "Contents/Frameworks/\(electron)", to: "../Kept/\(electron)")
    XCTAssertEqual(AX.reading(bundle: linked, identifier: "example.ferryframe"), AppKindRules.Reading(kind: .electron))
  }

  func testOnlyAFolderIsAHelperAppOrAFramework() throws {
    // Sixteen plain files with the names of apps come before the helper app by name. They are no helper apps, so
    // they take none of the sixteen places.
    let crowded = try bundle("Ferry Files.app", folders: ["Contents/Helpers/Ferry Web.app/Contents/Frameworks/\(embedded)"])
    for n in 1...16 { try file(crowded, String(format: "Contents/Helpers/A %02d.app", n)) }
    XCTAssertEqual(AX.kind(bundle: crowded, identifier: "example.ferryfiles"), .chromium)

    // A plain file or a pipe with a framework's name is no framework, in a helper app or among the app's own.
    let plain = try bundle("Ferry Files 2.app", folders: [])
    try file(plain, "Contents/Helpers/Ferry Web.app/Contents/Frameworks/\(embedded)")
    XCTAssertEqual(AX.kind(bundle: plain, identifier: "example.ferryfiles"), .appKit)
    let piped = try bundle("Ferry Files 3.app", folders: [])
    try pipe(piped, "Contents/Helpers/Ferry Web.app/Contents/Frameworks/\(embedded)")
    XCTAssertEqual(AX.kind(bundle: piped, identifier: "example.ferryfiles"), .appKit)
    let ownFile = try bundle("Ferry Files 4.app", folders: [])
    try file(ownFile, "Contents/Frameworks/\(electron)")
    XCTAssertEqual(AX.kind(bundle: ownFile, identifier: "example.ferryfiles"), .appKit)

    // A folder of helper apps that is a plain file or a pipe is not opened.
    let noFolder = try bundle("Ferry Files 5.app", folders: [])
    try file(noFolder, "Contents/Helpers")
    XCTAssertEqual(AX.kind(bundle: noFolder, identifier: "example.ferryfiles"), .appKit)
    let pipeFolder = try bundle("Ferry Files 6.app", folders: [])
    try pipe(pipeFolder, "Contents/Helpers")
    XCTAssertEqual(AX.kind(bundle: pipeFolder, identifier: "example.ferryfiles"), .appKit)
  }

  func testAFolderOfHelperAppsThatHoldsTooManyNamesIsNotLookedInto() throws {
    let most = AppKindRules.helperEntries
    func crowded(_ name: String, others: Int) throws -> URL {
      let at = try bundle(name, folders: ["Contents/Helpers/Ferry Web.app/Contents/Frameworks/\(embedded)"])
      for n in 0..<others { try file(at, "Contents/Helpers/note-\(n).txt") }
      return at
    }
    let full = try crowded("Ferry Many.app", others: most - 1)
    XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: full.appendingPathComponent("Contents/Helpers").path).count, most)
    XCTAssertEqual(AX.kind(bundle: full, identifier: "example.ferrymany"), .chromium, "as many names as it may hold")
    let over = try crowded("Ferry Many 2.app", others: most)
    XCTAssertEqual(AX.kind(bundle: over, identifier: "example.ferrymany"), .appKit, "one name more")
    // What the listing gives is the folders alone, each by its name.
    let disk = BundleDisk(root: full.path)
    XCTAssertEqual(disk.folders(in: "Contents/Helpers"), ["Ferry Web.app"])
    XCTAssertEqual(BundleDisk(root: over.path).folders(in: "Contents/Helpers"), [])
    XCTAssertEqual(disk.folders(in: "Contents/Nothing"), [])
  }

  // MARK: the kind that holds for a process

  func testTheStartOfAProcessTellsOneLaunchFromTheNext() {
    let own = AX.launch(getpid())
    XCTAssertGreaterThan(own, 0)
    XCTAssertEqual(AX.launch(getpid()), own, "the same for as long as the process runs")
    XCTAssertEqual(AX.launch(pid_t.max), 0, "no such process")
    // The kind is asked for by process id and by that start: what is kept for a launch is found again for it. The
    // system's first process is no app, so nothing is read for it.
    let first = pid_t(1), started = AX.launch(first)
    XCTAssertGreaterThan(started, 0)
    let browser = AppKindRules.chromiumPrefixes[0]
    XCTAssertEqual(AX.kinds.kind(pid: first, launch: started) { AppKinds.Facts(identifier: browser, read: nil) }, .chromium)
    XCTAssertEqual(AX.kind(pid: first), .chromium)
  }

  func testAProcessThatOnlyItsHelperAppMarksIsAnAppKitAppUntilAPageIsSeenInIt() throws {
    let meet = try bundle("Ferry Meet.app", folders: ["Contents/Helpers/Ferry Web.app/Contents/Frameworks/\(embedded)"])
    let desk = try bundle("Ferry Desk.app", folders: ["Contents/Helpers/Ferry Updater.app/Contents/MacOS"])
    XCTAssertEqual(AX.reading(bundle: meet, identifier: "example.ferrymeet"), AppKindRules.Reading(kind: .chromium, byHelperAlone: true))
    XCTAssertEqual(AX.reading(bundle: desk, identifier: "example.ferrydesk"), AppKindRules.Reading(kind: .appKit))

    // The helper's own store waits and reads within the bounds the rules name.
    XCTAssertEqual(AX.kinds.ceiling, AppKindRules.readCeiling)
    XCTAssertEqual(AX.kinds.atOnce, AppKindRules.readsAtOnce)

    // Two process ids that no process has, each with one of the made-up bundles, read inside the call.
    let start = AX.kinds.start
    AX.kinds.start = { job in job() }
    defer { AX.kinds.start = start }
    let meetPid = pid_t.max - 7, deskPid = pid_t.max - 8
    XCTAssertEqual([AX.launch(meetPid), AX.launch(deskPid)], [0, 0])
    for (pid, at, identifier) in [(meetPid, meet, "example.ferrymeet"), (deskPid, desk, "example.ferrydesk")] {
      let kind = AX.kinds.kind(pid: pid, launch: 0) {
        AppKinds.Facts(identifier: identifier, read: { AX.reading(bundle: at, identifier: identifier) })
      }
      XCTAssertEqual(kind, .appKit)
    }

    // As an AppKit app: the helper's own questions say so, and such an app is not asked for its pages.
    XCTAssertEqual(AX.kind(pid: meetPid), .appKit)
    XCTAssertFalse(AX.webContent.host.buildsPagesOnRequest(pid: meetPid))
    // A read came to a page in a window of each.
    AX.sawPage(in: WindowInfo(id: 1, pid: meetPid, bundle: "example.ferrymeet", app: "Ferry Meet", frame: .zero))
    AX.sawPage(in: WindowInfo(id: 2, pid: deskPid, bundle: "example.ferrydesk", app: "Ferry Desk", frame: .zero))
    XCTAssertEqual(AX.kind(pid: meetPid), .chromium)
    XCTAssertTrue(AX.webContent.host.buildsPagesOnRequest(pid: meetPid))
    XCTAssertEqual(AX.kind(pid: deskPid), .appKit, "a page in an app that nothing marks changes nothing")
    XCTAssertFalse(AX.webContent.host.buildsPagesOnRequest(pid: deskPid))
    // What the bundle says is as it was.
    XCTAssertEqual(AX.kind(bundle: meet, identifier: "example.ferrymeet"), .chromium)
  }
}
