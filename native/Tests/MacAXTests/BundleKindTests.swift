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
}
