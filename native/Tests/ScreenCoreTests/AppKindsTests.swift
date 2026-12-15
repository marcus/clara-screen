import CoreGraphics
import XCTest
@testable import ScreenCore

/// An app in memory whose kind is asked of the store, as the live app's is: its two flags and a window with no page.
private final class KeptApp: WebContentHost {
  let kinds: AppKinds
  let facts: () -> AppKinds.Facts
  /// Everything that was asked of the app or written to it, in order.
  var log: [String] = []
  init(kinds: AppKinds, facts: @escaping () -> AppKinds.Facts) { self.kinds = kinds; self.facts = facts }

  func buildsPagesOnRequest(pid: Int32) -> Bool {
    let kind = kinds.kind(pid: pid, launch: 1, facts: facts)
    return kind == .chromium || kind == .electron
  }
  func isOn(_ flag: WebContent.Flag, pid: Int32) -> Bool { log.append("on? \(flag)"); return false }
  func isSettable(_ flag: WebContent.Flag, pid: Int32) -> Bool { log.append("settable? \(flag)"); return false }
  func turnOn(_ flag: WebContent.Flag, pid: Int32) { log.append("write \(flag)") }
  func page(in window: WindowInfo) -> WebContent.Probe { log.append("look for a page"); return .absent }
}

/// The kind that holds for a running app: a bundle is read once for each launch, off the caller's thread and within
/// a ceiling, and an app that only the rule for a helper app marks is an AppKit app until a page is seen in it.
/// Processes, launches and bundles are made up, and no disk is read.
final class AppKindsTests: XCTestCase {
  private typealias Reading = AppKindRules.Reading
  private let viaHelper = Reading(kind: .chromium, byHelperAlone: true)
  private var clock: TimeInterval = 100
  private var rests: [TimeInterval] = []
  private var jobs: [() -> Void] = []
  private var traced: [String] = []
  /// How often a process was looked up, and how often a bundle was read.
  private var lookups = 0
  private var reads = 0

  override func setUp() {
    clock = 100; rests = []; jobs = []; traced = []; lookups = 0; reads = 0
  }

  /// A store on the test's clock. Its reads run inside the call that starts them, or are held back until the test
  /// runs them (`held`), as a disk that has not answered yet.
  private func store(ceiling: TimeInterval = 1, atOnce: Int = 16, held: Bool = false) -> AppKinds {
    let kinds = AppKinds(ceiling: ceiling, atOnce: atOnce)
    kinds.now = { [unowned self] in clock }
    kinds.rest = { [unowned self] _, seconds in rests.append(seconds); clock += seconds }
    if held { kinds.start = { [unowned self] job in jobs.append(job) } } else { kinds.start = { job in job() } }
    kinds.trace = { [unowned self] in traced.append($0) }
    return kinds
  }

  /// A process whose bundle says `says` when it is read.
  private func app(_ says: Reading, identifier: String? = "example.ferrymeet") -> () -> AppKinds.Facts {
    { [unowned self] in
      lookups += 1
      return AppKinds.Facts(identifier: identifier, read: { [unowned self] in reads += 1; return says })
    }
  }

  // MARK: the rule for a helper app holds once a page was seen

  func testAnAppThatOnlyTheHelperRuleMarksIsAnAppKitAppUntilAPageIsSeenInIt() {
    let kinds = store()
    XCTAssertEqual(kinds.kind(pid: 7, launch: 1, facts: app(viaHelper)), .appKit)
    XCTAssertEqual(kinds.kind(pid: 7, launch: 1, facts: app(viaHelper)), .appKit, "and it stays one, however often it is asked")
    XCTAssertTrue(kinds.sawPage(pid: 7, launch: 1), "the page put its kind in force")
    XCTAssertEqual(kinds.kind(pid: 7, launch: 1, facts: app(viaHelper)), .chromium)
    XCTAssertFalse(kinds.sawPage(pid: 7, launch: 1), "a second page changes nothing")
    XCTAssertEqual(kinds.kind(pid: 7, launch: 1, facts: app(viaHelper)), .chromium)
    // Another process of the same app has shown no page.
    XCTAssertEqual(kinds.kind(pid: 8, launch: 1, facts: app(viaHelper)), .appKit)
    // The same for the other engine.
    let pages = Reading(kind: .electron, byHelperAlone: true)
    XCTAssertEqual(kinds.kind(pid: 9, launch: 1, facts: app(pages)), .appKit)
    XCTAssertTrue(kinds.sawPage(pid: 9, launch: 1))
    XCTAssertEqual(kinds.kind(pid: 9, launch: 1, facts: app(pages)), .electron)
  }

  func testAnAppThatAnotherRuleMarksIsItsKindAtOnceAndAPageChangesNothing() {
    let kinds = store()
    for (pid, kind) in [(Int32(11), AppKind.electron), (12, .chromium), (13, .catalyst), (14, .appKit)] {
      XCTAssertEqual(kinds.kind(pid: pid, launch: 1, facts: app(Reading(kind: kind))), kind)
      XCTAssertFalse(kinds.sawPage(pid: pid, launch: 1), "nothing was waiting for a page")
      XCTAssertEqual(kinds.kind(pid: pid, launch: 1, facts: app(Reading(kind: kind))), kind)
    }
    // A page in an app that was never asked about is nothing to keep.
    XCTAssertFalse(kinds.sawPage(pid: 15, launch: 1))
    XCTAssertEqual(kinds.kind(pid: 15, launch: 1, facts: app(viaHelper)), .appKit)
  }

  func testAnAppThatOnlyTheHelperRuleMarksIsNeitherAskedNorWrittenToUntilItsPageIsSeen() {
    let kinds = store()
    let kept = KeptApp(kinds: kinds, facts: app(viaHelper))
    let gate = WebContentGate(host: kept)
    gate.now = { [unowned self] in clock }
    gate.pause = { [unowned self] seconds in rests.append(seconds); clock += seconds }
    let window = WindowInfo(id: 7, pid: 40, bundle: "example.ferrymeet", app: "Ferry Meet", title: "Timetable",
                            frame: CGRect(x: 100, y: 100, width: 900, height: 600), onscreen: false)
    // As an AppKit app: no flag is read, none is written, nothing is waited for, and a read of its window that is
    // not on screen says nothing of a page.
    let before = gate.look(window)
    XCTAssertEqual(before, WebContent.Look())
    XCTAssertNil(WebContent.missing(look: before, metPage: false, onscreen: false, probe: { kept.page(in: window) }, covered: { true }))
    XCTAssertEqual(kept.log, [])
    XCTAssertEqual(rests, [])
    // A read came to a page in one of its windows. From the next look on it is asked as any such app is.
    XCTAssertTrue(kinds.sawPage(pid: 40, launch: 1))
    let after = gate.look(window)
    XCTAssertTrue(after.applies)
    XCTAssertTrue(after.asked)
    XCTAssertEqual(kept.log.filter { $0.hasPrefix("write ") }, ["write enhanced"])
    XCTAssertEqual(WebContent.missing(look: after, metPage: false, onscreen: false, probe: { kept.page(in: window) }, covered: { true }), .asked)
  }

  // MARK: one read for each launch

  func testABundleIsReadOnceForEachLaunch() {
    let kinds = store()
    for _ in 0..<3 { XCTAssertEqual(kinds.kind(pid: 7, launch: 1, facts: app(Reading(kind: .electron))), .electron) }
    XCTAssertEqual([lookups, reads], [1, 1])
    // The process id comes round again for another app: it is looked up and read anew, and inherits nothing.
    XCTAssertEqual(kinds.kind(pid: 7, launch: 2, facts: app(viaHelper)), .appKit)
    XCTAssertEqual([lookups, reads], [2, 2])
    XCTAssertFalse(kinds.sawPage(pid: 7, launch: 1), "a page of the launch that is gone")
    XCTAssertEqual(kinds.kind(pid: 7, launch: 2, facts: app(viaHelper)), .appKit)
    XCTAssertTrue(kinds.sawPage(pid: 7, launch: 2))
    XCTAssertEqual(kinds.kind(pid: 7, launch: 2, facts: app(viaHelper)), .chromium)
    // And a third launch does not inherit the page.
    XCTAssertEqual(kinds.kind(pid: 7, launch: 3, facts: app(viaHelper)), .appKit)
    XCTAssertEqual([lookups, reads], [3, 3])
  }

  func testABrowserAndAProcessWithNoBundleAreToldWithoutARead() {
    let kinds = store(held: true)
    let browser = app(Reading(kind: .appKit), identifier: AppKindRules.chromiumPrefixes[0] + ".beta")
    XCTAssertEqual(kinds.kind(pid: 7, launch: 1, facts: browser), .chromium)
    XCTAssertEqual(kinds.kind(pid: 7, launch: 1, facts: browser), .chromium)
    XCTAssertEqual([lookups, reads, jobs.count], [1, 0, 0], "looked up once, and no read was started")
    var asked = 0
    let bare: () -> AppKinds.Facts = { asked += 1; return AppKinds.Facts(identifier: nil, read: nil) }
    XCTAssertEqual(kinds.kind(pid: 8, launch: 1, facts: bare), .appKit)
    XCTAssertEqual(kinds.kind(pid: 8, launch: 1, facts: bare), .appKit)
    XCTAssertEqual([asked, jobs.count], [1, 0])
    XCTAssertEqual(rests, [], "and nothing was waited for")
  }

  // MARK: a ceiling on the wait

  func testACallerWaitsForABundleNoLongerThanTheCeiling() {
    XCTAssertEqual(AppKindRules.readCeiling, 1)
    let kinds = store(held: true)
    let electron = app(Reading(kind: .electron))
    // The disk does not answer. The caller waits the ceiling and takes the app by its identifier alone.
    XCTAssertEqual(kinds.kind(pid: 7, launch: 1, facts: electron), .appKit)
    XCTAssertEqual(rests, [1])
    XCTAssertEqual(jobs.count, 1)
    XCTAssertEqual(traced.map { $0.contains("pid 7") }, [true], "\(traced)")
    // Whoever asks later does not wait again, and no second read is started.
    clock += 30
    XCTAssertEqual(kinds.kind(pid: 7, launch: 1, facts: electron), .appKit)
    XCTAssertEqual(rests, [1])
    XCTAssertEqual([lookups, jobs.count, traced.count], [1, 1, 1])
    // The answer comes late, and holds from the next call.
    jobs.first?()
    XCTAssertEqual(kinds.kind(pid: 7, launch: 1, facts: electron), .electron)
    XCTAssertEqual([lookups, reads], [1, 1])
    XCTAssertEqual(rests, [1])
  }

  func testAWaitThatIsWokenEarlyGoesOnOnlyForWhatIsLeftOfTheCeiling() {
    let kinds = store(ceiling: 1, held: true)
    // Each rest ends after a quarter of a second at most, as one that something else woke.
    kinds.rest = { [unowned self] _, seconds in rests.append(seconds); clock += min(seconds, 0.25) }
    XCTAssertEqual(kinds.kind(pid: 7, launch: 1, facts: app(Reading(kind: .electron))), .appKit)
    XCTAssertEqual(rests, [1, 0.75, 0.5, 0.25])
    XCTAssertEqual(clock, 101, "the ceiling in all, counted from the start of the read")
  }

  func testAnAnswerWithinTheCeilingEndsTheWait() {
    // The real thread and the real wait: the bundle answers after a moment, well inside a long ceiling.
    let kinds = AppKinds(ceiling: 30)
    let began = ProcessInfo.processInfo.systemUptime
    let slow = AppKinds.Facts(identifier: "example.ferrynotes", read: {
      Thread.sleep(forTimeInterval: 0.05)
      return Reading(kind: .electron)
    })
    XCTAssertEqual(kinds.kind(pid: 7, launch: 1, facts: { slow }), .electron)
    XCTAssertLessThan(ProcessInfo.processInfo.systemUptime - began, 20, "the wait ended with the answer, not with the ceiling")
  }

  func testABundleThatDoesNotAnswerHoldsItsCallerNoLongerThanTheCeiling() {
    // The real thread and the real wait: the read is held until the test lets it go, as on a disk that does not
    // answer. Were it made on the caller's thread, the call would last as long as the read.
    let kinds = AppKinds(ceiling: 0.2)
    let disk = DispatchSemaphore(value: 0)
    let stuck = AppKinds.Facts(identifier: "example.ferrynotes", read: {
      _ = disk.wait(timeout: .now() + 5)
      return Reading(kind: .electron)
    })
    let began = ProcessInfo.processInfo.systemUptime
    XCTAssertEqual(kinds.kind(pid: 7, launch: 1, facts: { stuck }), .appKit)
    let waited = ProcessInfo.processInfo.systemUptime - began
    XCTAssertGreaterThanOrEqual(waited, 0.2, "the caller waited the ceiling")
    XCTAssertLessThan(waited, 3, "and not for the read")
    // The disk answers. Its answer holds from the first call after it.
    disk.signal()
    var kind = AppKind.appKit
    for _ in 0..<100 where kind == .appKit {
      Thread.sleep(forTimeInterval: 0.05)
      kind = kinds.kind(pid: 7, launch: 1, facts: { stuck })
    }
    XCTAssertEqual(kind, .electron)
  }

  func testAnAnswerLandsOnlyInTheLaunchThatAskedForIt() {
    let kinds = store(held: true)
    XCTAssertEqual(kinds.kind(pid: 7, launch: 1, facts: app(Reading(kind: .electron))), .appKit)
    // Before that read ends the process is gone, and its id belongs to another app, which is read in its turn.
    XCTAssertEqual(kinds.kind(pid: 7, launch: 2, facts: app(Reading(kind: .catalyst))), .appKit)
    guard jobs.count == 2 else { return XCTFail("a read was to be started for each of the two launches, and \(jobs.count) were") }
    jobs[0]()
    XCTAssertEqual(kinds.kind(pid: 7, launch: 2, facts: app(Reading(kind: .catalyst))), .appKit, "the first app's answer is not the second's")
    jobs[1]()
    XCTAssertEqual(kinds.kind(pid: 7, launch: 2, facts: app(Reading(kind: .catalyst))), .catalyst)
  }

  func testAPageSeenWhileTheBundleIsStillBeingReadCountsOnceItIsRead() {
    let kinds = store(held: true)
    XCTAssertEqual(kinds.kind(pid: 7, launch: 1, facts: app(viaHelper)), .appKit)
    XCTAssertFalse(kinds.sawPage(pid: 7, launch: 1), "nothing is in force yet")
    jobs.first?()
    XCTAssertEqual(kinds.kind(pid: 7, launch: 1, facts: app(viaHelper)), .chromium)
  }

  // MARK: a ceiling on the reads that run

  func testNoMoreBundlesAreBeingReadAtOneTimeThanAFixedNumber() {
    XCTAssertEqual(AppKindRules.readsAtOnce, 16)
    let kinds = store(atOnce: 2, held: true)
    let electron = app(Reading(kind: .electron))
    XCTAssertEqual(kinds.kind(pid: 1, launch: 1, facts: electron), .appKit)
    XCTAssertEqual(kinds.kind(pid: 2, launch: 1, facts: electron), .appKit)
    XCTAssertEqual(jobs.count, 2)
    // Neither has ended. A third bundle is not read now, and its caller does not wait.
    rests = []; traced = []
    XCTAssertEqual(kinds.kind(pid: 3, launch: 1, facts: electron), .appKit)
    XCTAssertEqual(kinds.kind(pid: 3, launch: 1, facts: electron), .appKit)
    XCTAssertEqual(jobs.count, 2)
    XCTAssertEqual(rests, [])
    XCTAssertEqual(traced.map { $0.contains("pid 3") }, [true], "said once: \(traced)")
    // One of the two ends. The third is read at the next call, and its answer holds.
    jobs.first?()
    XCTAssertEqual(kinds.kind(pid: 3, launch: 1, facts: electron), .appKit)
    guard jobs.count == 3 else { return XCTFail("the third bundle was to be read once a place was free: \(jobs.count) reads were started") }
    jobs[2]()
    XCTAssertEqual(kinds.kind(pid: 3, launch: 1, facts: electron), .electron)
    XCTAssertEqual(kinds.kind(pid: 1, launch: 1, facts: electron), .electron)
    XCTAssertEqual(kinds.kind(pid: 2, launch: 1, facts: electron), .appKit, "the one that never answered")
  }

  func testNoLineForTheLogCarriesMoreThanAProcessId() {
    let kinds = store(atOnce: 1, held: true)
    let secret = app(Reading(kind: .electron), identifier: "example.ferrymeet.private")
    _ = kinds.kind(pid: 1, launch: 1, facts: secret)
    _ = kinds.kind(pid: 2, launch: 1, facts: secret)
    XCTAssertEqual(traced.count, 2)
    for line in traced {
      XCTAssertFalse(line.contains("example"), line)
      XCTAssertFalse(line.contains("/"), line)
    }
  }
}
