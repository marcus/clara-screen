import CoreGraphics
import XCTest
@testable import ScreenCore

/// The helper makes no accessibility call into its own process off the main thread: a click of the user's on one
/// of its own windows is placed from the window list, and its own app element is not asked from a queue.
final class OwnProcessTests: XCTestCase {
  private let own: Int32 = 500, editor: Int32 = 610, browser: Int32 = 620, system: Int32 = 90
  private let display = CGRect(x: 0, y: 0, width: 1440, height: 900)
  private let preferences = CGRect(x: 400, y: 200, width: 520, height: 360)
  /// A point on the preferences window's toolbar.
  private let toolbar = CGPoint(x: 520, y: 230)

  private func mine(_ frame: CGRect, passes: Bool = false, alpha: Double = 1) -> OwnProcess.Window {
    OwnProcess.Window(pid: own, alpha: alpha, frame: frame, passes: passes)
  }
  private func app(_ pid: Int32, _ frame: CGRect, alpha: Double = 1) -> OwnProcess.Window {
    OwnProcess.Window(pid: pid, alpha: alpha, frame: frame, appWindow: true)
  }
  /// A window of another process that is no app window: a transparent overlay, the menu bar, the Dock.
  private func overlay(_ pid: Int32, _ frame: CGRect) -> OwnProcess.Window { OwnProcess.Window(pid: pid, frame: frame) }
  private func click(_ p: CGPoint, _ windows: [OwnProcess.Window]) -> OwnProcess.Click {
    OwnProcess.click(at: p, windows: windows, own: own)
  }

  func testAClickOnTheHelpersOwnWindowIsPlacedWithoutAHitTest() {
    XCTAssertEqual(click(toolbar, [mine(preferences)]), .app(own))
    // With other apps behind it, and with a transparent window of the system's over the whole screen in front.
    XCTAssertEqual(click(toolbar, [overlay(system, display), mine(preferences), app(editor, display)]), .app(own))
  }

  func testAClickThatMissesEveryWindowOfTheHelpersIsAsked() {
    XCTAssertEqual(click(toolbar, []), .ask)
    XCTAssertEqual(click(toolbar, [app(editor, display)]), .ask)
    XCTAssertEqual(click(CGPoint(x: 100, y: 100), [mine(preferences), app(editor, display)]), .ask)
  }

  func testAPanelThatLetsClicksThroughDoesNotMakeTheClickTheHelpers() {
    // The outline round a held window covers the whole window, the border of a foreground hold the whole display.
    let outline = mine(CGRect(x: 96, y: 96, width: 808, height: 608), passes: true)
    let border = mine(display, passes: true)
    let held = app(editor, CGRect(x: 100, y: 100, width: 800, height: 600))
    XCTAssertEqual(click(CGPoint(x: 300, y: 300), [outline, held]), .ask)
    XCTAssertEqual(click(CGPoint(x: 300, y: 300), [border, outline, held]), .ask)
  }

  func testAPanelThatLetsClicksThroughDoesNotHideTheHelpersWindowBelowIt() {
    let border = mine(display, passes: true)
    XCTAssertEqual(click(toolbar, [border, mine(preferences), app(editor, display)]), .app(own))
  }

  func testAnotherAppsWindowInFrontOfTheHelpersIsAnsweredFromTheList() {
    let dialog = app(editor, CGRect(x: 450, y: 210, width: 300, height: 200))
    XCTAssertEqual(click(toolbar, [dialog, mine(preferences)]), .app(editor))
    // The frontmost of two, and never the hit test: a window in front may let clicks through to the helper's.
    XCTAssertEqual(click(toolbar, [app(browser, display), dialog, mine(preferences)]), .app(browser))
    // A window that is no app window does not take the click from the helper's.
    XCTAssertEqual(click(toolbar, [overlay(system, display), mine(preferences)]), .app(own))
    // What is behind the helper's window does not matter.
    XCTAssertEqual(click(toolbar, [mine(preferences), dialog]), .app(own))
  }

  func testWindowsThatDoNotShowOrAreNotAtThePointAreIgnored() {
    XCTAssertEqual(click(toolbar, [mine(preferences, alpha: 0)]), .ask)
    XCTAssertEqual(click(toolbar, [app(editor, display, alpha: 0), mine(preferences)]), .app(own))
    XCTAssertEqual(click(toolbar, [app(editor, CGRect(x: 0, y: 0, width: 200, height: 200)), mine(preferences)]), .app(own))
  }

  func testAWindowOfTheHelpersThatIsNotKnownToLetClicksThroughCountsAsTakingThem() {
    // A window nobody noted (a menu, the menu bar item, a window of the updater's): no hit test, whatever it is.
    let menu = OwnProcess.Window(pid: own, frame: CGRect(x: 1300, y: 24, width: 120, height: 200))
    XCTAssertEqual(click(CGPoint(x: 1310, y: 60), [menu, app(editor, display)]), .app(own))
  }

  func testTheHelpersOwnAppIsAskedOnTheMainThreadOnly() {
    XCTAssertTrue(OwnProcess.mayAsk(editor, own: own, mainThread: false))
    XCTAssertTrue(OwnProcess.mayAsk(editor, own: own, mainThread: true))
    XCTAssertTrue(OwnProcess.mayAsk(own, own: own, mainThread: true))
    XCTAssertFalse(OwnProcess.mayAsk(own, own: own, mainThread: false))

    XCTAssertEqual(OwnProcess.askable(editor, own: own, mainThread: false), editor)
    XCTAssertEqual(OwnProcess.askable(own, own: own, mainThread: true), own)
    XCTAssertEqual(OwnProcess.askable(own, own: own, mainThread: false), OwnProcess.noProcess)
    XCTAssertLessThan(OwnProcess.noProcess, 0, "no process has a negative pid")
  }

  func testPassThroughPanelsAreKeptByWindowNumber() {
    let panels = PassThroughWindows()
    panels.add(41) { [] }
    panels.add(42) { [] }
    panels.add(42) { [] }
    XCTAssertEqual(panels.all, [41, 42])
    // A panel with no window yet has no number to keep.
    panels.add(0) { [] }
    panels.add(-1) { [] }
    panels.add(Int(UInt32.max) + 1) { [] }
    XCTAssertEqual(panels.all, [41, 42])
  }

  func testNumbersOfWindowsThatAreGoneAreDroppedPastTheLimit() {
    let panels = PassThroughWindows(limit: 3)
    var asked = 0
    let live: () -> Set<UInt32> = { asked += 1; return [2, 4] }
    for n in 1...3 { panels.add(n, existing: live) }
    XCTAssertEqual(asked, 0, "under the limit nothing is looked up")
    XCTAssertEqual(panels.all, [1, 2, 3])
    panels.add(4, existing: live)
    XCTAssertEqual(asked, 1)
    XCTAssertEqual(panels.all, [2, 4])
    // Two panels are left, so the next look is past four numbers.
    panels.add(5, existing: live)
    panels.add(6, existing: live)
    XCTAssertEqual(asked, 1)
    XCTAssertEqual(panels.all, [2, 4, 5, 6])
    // The one being added is kept even when the list does not have it yet.
    panels.add(7, existing: live)
    XCTAssertEqual(asked, 2)
    XCTAssertEqual(panels.all, [2, 4, 7])
  }

  func testManyLivePanelsAreNotLookedUpAtEveryNewOne() {
    let panels = PassThroughWindows(limit: 2)
    var asked = 0
    let allLive: () -> Set<UInt32> = { asked += 1; return Set(1...100) }
    for n in 1...3 { panels.add(n, existing: allLive) }
    XCTAssertEqual(asked, 1)
    XCTAssertEqual(panels.all, [1, 2, 3])
    // Three live panels: the next look is at seven, not at four, five and six.
    for n in 4...6 { panels.add(n, existing: allLive) }
    XCTAssertEqual(asked, 1)
    panels.add(7, existing: allLive)
    XCTAssertEqual(asked, 2)
    XCTAssertEqual(panels.all, Set(1...7))
  }
}
