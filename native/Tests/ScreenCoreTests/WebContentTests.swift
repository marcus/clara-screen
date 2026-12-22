import CoreGraphics
import XCTest
@testable import ScreenCore

/// An app in memory: its two flags, what it lets be written, and a page that is in the window's tree or not.
final class FakeWebApp: WebContentHost {
  /// Processes that are a Chromium browser or an Electron app.
  var builds: Set<Int32> = [200]
  /// Flags that read true.
  var on: Set<WebContent.Flag> = []
  /// Flags the app lets be written. A Chromium browser does not have the manual one.
  var settable: Set<WebContent.Flag> = []
  /// Flags that read true once they are written.
  var shows: Set<WebContent.Flag> = [.manual, .enhanced]
  /// Every read and write of a flag, in order.
  var log: [String] = []
  var writes: [String] { log.filter { $0.hasPrefix("write ") }.map { String($0.dropFirst(6)) } }
  var onWrite: (() -> Void)?
  /// What a look into the window finds; `pageFrom` puts a page there from that moment on.
  var tree: WebContent.Probe = .absent
  var pageFrom: TimeInterval?
  var now: () -> TimeInterval = { 0 }
  var probes = 0

  func buildsPagesOnRequest(pid: Int32) -> Bool { builds.contains(pid) }
  func isOn(_ flag: WebContent.Flag, pid: Int32) -> Bool { log.append("on? \(flag)"); return on.contains(flag) }
  func isSettable(_ flag: WebContent.Flag, pid: Int32) -> Bool { log.append("settable? \(flag)"); return settable.contains(flag) }
  func turnOn(_ flag: WebContent.Flag, pid: Int32) {
    log.append("write \(flag)")
    if shows.contains(flag) { on.insert(flag) }
    onWrite?()
  }
  func page(in window: WindowInfo) -> WebContent.Probe {
    probes += 1
    if let pageFrom, now() >= pageFrom { return .found }
    return tree
  }
}

/// When a Chromium or Electron app is asked for its pages, how long a page is waited for, and what a read of a
/// window without its page says. In a live run a browser's flag was true before the helper's first read, so the
/// helper wrote nothing, and minutes later it read false: the page had left the tree though it was still drawn, and
/// no read brought it back. Written again, the flag brought the page back between two and three seconds later.
final class WebContentTests: XCTestCase {
  var app: FakeWebApp!
  var gate: WebContentGate<FakeWebApp>!
  var clock: TimeInterval = 1000
  var rests: [TimeInterval] = []
  let window = WindowInfo(id: 7, pid: 200, bundle: "org.example.browser", app: "Ferry Desk", title: "Timetable",
                          frame: CGRect(x: 100, y: 100, width: 900, height: 600))

  override func setUp() {
    clock = 1000; rests = []
    app = FakeWebApp()
    app.now = { [unowned self] in clock }
    gate = WebContentGate(host: app)
    gate.now = { [unowned self] in clock }
    gate.pause = { [unowned self] s in rests.append(s); clock += s }
  }

  /// The page comes into the tree so long after any write, as a browser brings it back.
  func pageReturns(after seconds: TimeInterval) {
    app.onWrite = { [unowned self] in app.pageFrom = clock + seconds }
  }

  // MARK: the flag is looked at before every read

  func testAFlagThatFellBetweenTwoReadsIsAskedForAgain() {
    // As it was seen: something else had the flag on before the first read, so the first read wrote nothing.
    app.on = [.enhanced]; app.pageFrom = 0
    XCTAssertEqual(gate.look(window), WebContent.Look(applies: true))
    XCTAssertEqual(app.writes, [])
    // Five minutes on the flag has fallen and the page has left the tree.
    clock += 300
    app.on = []; app.pageFrom = nil
    pageReturns(after: 2.3)
    let second = gate.look(window)
    XCTAssertEqual(app.writes, ["enhanced"], "the second read asks again")
    XCTAssertTrue(second.asked)
    XCTAssertEqual(second.page, true, "and has its page")
    // The read after that finds the flag on and writes nothing.
    clock += 30
    XCTAssertEqual(gate.look(window), WebContent.Look(applies: true))
    XCTAssertEqual(app.writes, ["enhanced"])
  }

  func testEveryFallIsAskedForAgainWhoeverWroteTheFlagLast() {
    // The helper's own write falls like any other.
    pageReturns(after: 2.3)
    for fall in 1...3 {
      XCTAssertTrue(gate.look(window).asked, "fall \(fall)")
      XCTAssertEqual(app.writes.count, fall)
      XCTAssertFalse(gate.look(window).asked, "still on: not written twice")
      clock += 300
      app.on = []; app.pageFrom = nil
    }
  }

  func testAFlagStillTrueIsNotWritten() {
    // A browser with the enhanced flag on and no manual flag; an app with the manual flag on, whether or not it
    // can be written; both on.
    let cases: [(on: Set<WebContent.Flag>, settable: Set<WebContent.Flag>)] = [
      ([.enhanced], []), ([.manual], [.manual]), ([.manual], []), ([.manual, .enhanced], [.manual]),
    ]
    for c in cases {
      setUp()
      app.on = c.on; app.settable = c.settable
      for _ in 0..<5 { XCTAssertEqual(gate.look(window), WebContent.Look(applies: true)); clock += 60 }
      XCTAssertEqual(app.writes, [], "\(c)")
      XCTAssertEqual(rests, [], "and nothing is waited for")
      XCTAssertEqual(app.probes, 0, "nor is the tree looked through")
    }
  }

  func testALookAtAnAppThatStillGivesItsPagesCostsItsFlagReads() {
    // A browser: whether the manual flag can be written is asked once, and the enhanced flag is on.
    app.on = [.enhanced]
    _ = gate.look(window)
    XCTAssertEqual(app.log, ["on? manual", "settable? manual", "on? enhanced"])
    app.log = []
    _ = gate.look(window)
    XCTAssertEqual(app.log, ["on? manual", "on? enhanced"])
    // An app that has the manual flag on is read once.
    setUp()
    app.on = [.manual]
    _ = gate.look(window)
    XCTAssertEqual(app.log, ["on? manual"])
  }

  func testAnAppThatIsNeitherChromiumNorElectronIsNeverWrittenTo() {
    app.builds = []
    for _ in 0..<3 { XCTAssertEqual(gate.look(window), WebContent.Look()); clock += 300 }
    XCTAssertEqual(app.log, [], "not read either")
    XCTAssertEqual(app.probes, 0)
    XCTAssertEqual(rests, [])
    // And nothing explains a window of it that has no page.
    XCTAssertNil(WebContent.missing(look: WebContent.Look(), metPage: false, onscreen: false, probe: { .absent }, covered: { true }))
  }

  func testTheEnhancedFlagIsWrittenOnlyWhereTheManualOneDoesNotWork() {
    // The manual flag can be written and shows on: it is the only one written, at the first ask and at every fall.
    app.settable = [.manual]
    XCTAssertTrue(gate.look(window).asked)
    clock += 300; app.on = []
    XCTAssertTrue(gate.look(window).asked)
    XCTAssertEqual(app.writes, ["manual", "manual"])
    XCTAssertFalse(app.log.contains("on? enhanced"), "the enhanced flag is not even read")

    // It cannot be written: the enhanced flag is.
    setUp()
    XCTAssertTrue(gate.look(window).asked)
    XCTAssertEqual(app.writes, ["enhanced"])

    // It can be written and does not show on: the enhanced flag is written after it, and at the next fall alone.
    setUp()
    app.settable = [.manual]; app.shows = [.enhanced]
    XCTAssertTrue(gate.look(window).asked)
    XCTAssertEqual(app.writes, ["manual", "enhanced"])
    clock += 300; app.on = []
    XCTAssertTrue(gate.look(window).asked)
    XCTAssertEqual(app.writes, ["manual", "enhanced", "enhanced"])

    // It does not show on and the enhanced flag is on already: nothing that brings a page was written.
    setUp()
    app.settable = [.manual]; app.shows = []; app.on = [.enhanced]
    XCTAssertEqual(gate.look(window), WebContent.Look(applies: true))
    XCTAssertEqual(app.writes, ["manual"])
    XCTAssertEqual(rests, [])

    // The enhanced flag is on and the manual one can be written: the manual one is, as it always was, and the
    // enhanced one is left as it is.
    setUp()
    app.settable = [.manual]; app.on = [.enhanced]; app.tree = .found
    XCTAssertTrue(gate.look(window).asked)
    XCTAssertEqual(app.writes, ["manual"])
    XCTAssertEqual(app.on, [.manual, .enhanced])
  }

  func testAnAppThatNeverShowsItsFlagOnIsAskedOnce() {
    // Such a flag cannot be seen to fall, so it is written once, as it was before reads looked again.
    app.shows = []
    XCTAssertTrue(gate.look(window).asked)
    XCTAssertEqual(app.writes, ["enhanced"])
    for _ in 0..<4 {
      clock += 60
      XCTAssertEqual(gate.look(window), WebContent.Look(applies: true))
    }
    XCTAssertEqual(app.writes, ["enhanced"])
    XCTAssertEqual(rests.reduce(0, +), WebContent.settle, accuracy: 0.001, "one wait, after the one write")
  }

  // MARK: the wait after a write

  func testAfterAWriteThePageIsWaitedForAsLongAsItWasSeenToTake() {
    // A page was not back 1.3 s after a write and was back from 2.3 s to 3.2 s after one: a look gives it that
    // long, and returns a step after it has come.
    for (returns, waited) in [(1.4, 1.75), (2.3, 2.75), (3.2, 3.5)] {
      setUp()
      pageReturns(after: returns)
      let look = gate.look(window)
      XCTAssertEqual(look.page, true, "back after \(returns) s")
      XCTAssertEqual(look.seconds, waited, accuracy: 0.001, "the first look after it is back, and one step for the page to fill")
      XCTAssertEqual(rests.max(), WebContent.step)
      XCTAssertTrue(look.asked && look.settling)
    }
  }

  func testTheWaitEndsAtItsBound() {
    // A window whose page does not come: one that is not showing, or one that has none.
    let look = gate.look(window)
    XCTAssertEqual(look, WebContent.Look(applies: true, asked: true, settling: true, page: false, seconds: WebContent.settle))
    XCTAssertEqual(rests.count, 16)
    XCTAssertEqual(app.probes, 17)
    XCTAssertEqual(clock, 1000 + WebContent.settle, accuracy: 0.001)
    XCTAssertGreaterThan(WebContent.settle, 3.2, "longer than a page was seen to take")
  }

  func testAClockThatStandsStillDoesNotHoldALookForever() {
    gate.pause = { [unowned self] s in rests.append(s) }
    XCTAssertEqual(gate.look(window).page, false)
    XCTAssertEqual(rests.count, 16)
  }

  func testAPageThatIsStillThereAfterAWriteIsNotWaitedFor() {
    app.tree = .found
    let look = gate.look(window)
    XCTAssertEqual(look, WebContent.Look(applies: true, asked: true, settling: true, page: true))
    XCTAssertEqual(rests, [])
    XCTAssertEqual(app.probes, 1)
  }

  func testOnlyAWriteIsWaitedAfter() {
    // No page and no write: the look does not wait, and does not look through the tree.
    app.on = [.enhanced]
    XCTAssertEqual(gate.look(window), WebContent.Look(applies: true))
    XCTAssertEqual(rests, []); XCTAssertEqual(app.probes, 0)
    // A write that is older than the bound is not waited after either.
    setUp()
    _ = gate.look(window)
    rests = []; app.probes = 0
    clock += 0.5
    XCTAssertEqual(gate.look(window), WebContent.Look(applies: true))
    XCTAssertEqual(rests, []); XCTAssertEqual(app.probes, 0)
  }

  func testALookSoonAfterAnotherLooksWriteWaitsOutTheSameBound() {
    // A read that needs no page (a menu bar) asks and does not wait.
    let bar = gate.look(window, awaitPage: false)
    XCTAssertEqual(bar, WebContent.Look(applies: true, asked: true))
    XCTAssertEqual(rests, []); XCTAssertEqual(app.probes, 0)
    // A read of the window a second later waits for the page, until four seconds after that write and not after its own start.
    clock += 1
    let look = gate.look(window)
    XCTAssertEqual(look, WebContent.Look(applies: true, asked: false, settling: true, page: false, seconds: 3))
    XCTAssertEqual(app.writes, ["enhanced"])
    // And the one after it finds the time up.
    XCTAssertEqual(gate.look(window), WebContent.Look(applies: true))
  }

  // MARK: looking for a page

  typealias Tree = [String: (role: String?, kids: [String]?)]
  /// A browser window: a toolbar, a tab strip and, under two groups, the page with what is in it.
  let browser: Tree = [
    "w": ("AXWindow", ["root"]), "root": ("AXGroup", ["bar", "tabs", "view"]),
    "bar": ("AXToolbar", ["back", "address"]), "back": ("AXButton", []), "address": ("AXTextField", []),
    "tabs": ("AXTabGroup", ["tab"]), "tab": ("AXRadioButton", []),
    "view": ("AXGroup", ["web"]), "web": ("AXWebArea", ["h1", "row"]), "h1": ("AXHeading", []), "row": ("AXStaticText", []),
  ]
  /// A look for a page in `tree`, with the elements it asked for their role, in order.
  func probe(_ tree: Tree, maxElements: Int = WebContent.probeElements, maxDepth: Int = WebContent.probeDepth) -> (found: WebContent.Probe, read: [String]) {
    var read: [String] = []
    let found = WebContent.probe(root: "w", maxElements: maxElements, maxDepth: maxDepth,
                                 role: { read.append($0); return tree[$0]!.role }, children: { tree[$0]!.kids })
    return (found, read)
  }

  func testAPageIsFoundWithoutGoingIntoIt() {
    let look = probe(browser)
    XCTAssertEqual(look.found, .found)
    XCTAssertEqual(look.read, ["w", "root", "bar", "tabs", "view", "back", "address", "tab", "web"], "level by level, and nothing of the page")
  }

  func testATreeIsSaidToHaveNoPageOnlyWhenAllOfItWasSeen() {
    var gone = browser
    gone["view"] = ("AXGroup", [])
    XCTAssertEqual(probe(gone).found, .absent)
    XCTAssertEqual(probe(gone).read.count, 8)
    // The limit of elements came first: the rest may hold a page.
    XCTAssertEqual(probe(gone, maxElements: 7).found, .unknown)
    XCTAssertEqual(probe(gone, maxElements: 8).found, .absent)
    // So may what lies below the last level read. A tree that ends there was seen whole.
    XCTAssertEqual(probe(gone, maxDepth: 2).found, .unknown)
    XCTAssertEqual(probe(gone, maxDepth: 3).found, .absent)
    // And an element that did not say what it is: it is not gone into, and the tree is not said to have no page.
    var silent = gone
    silent["tabs"] = (nil, ["tab"])
    XCTAssertEqual(probe(silent).found, .unknown)
    XCTAssertFalse(probe(silent).read.contains("tab"))
    // Nor is it when an element did not answer for its children, as a busy app does not.
    var busy = gone
    busy["bar"] = ("AXToolbar", nil)
    XCTAssertEqual(probe(busy).found, .unknown)
  }

  func testAPageThatIsFoundIsFoundWhateverElseDidNotAnswer() {
    var busy = browser
    busy["tabs"] = (nil, ["tab"]); busy["bar"] = ("AXToolbar", nil)
    XCTAssertEqual(probe(busy).found, .found)
    XCTAssertEqual(probe(browser, maxElements: 9).found, .found, "the page is the ninth element read")
    XCTAssertEqual(probe(browser, maxElements: 8).found, .unknown)
  }

  // MARK: looking for a page under the middle of the window

  typealias Laid = [String: (role: String, frame: CGRect?, kids: [String])]
  /// The window above with so many tabs open, as it is laid out: the tabs lie in a strip along the top, the toolbar
  /// under them, and the page fills the rest. Level by level the tabs come before the page.
  func crowded(tabs: Int = 900, page: Bool = true) -> Laid {
    let f = window.frame, x = f.minX, y = f.minY
    let below = CGRect(x: x, y: y + 80, width: f.width, height: f.height - 80)
    var tree: Laid = [:]
    func put(_ id: String, _ role: String, _ frame: CGRect, _ kids: [String] = []) { tree[id] = (role, frame, kids) }
    put("w", "AXWindow", f, ["close", "root"])
    put("close", "AXButton", CGRect(x: x + 7, y: y + 6, width: 14, height: 16))
    put("root", "AXGroup", f, ["tabs", "bar", "view"])
    put("tabs", "AXTabGroup", CGRect(x: x, y: y, width: f.width, height: 40), (0..<tabs).map { "tab\($0)" })
    for i in 0..<tabs { put("tab\(i)", "AXRadioButton", CGRect(x: x + CGFloat(i), y: y, width: 1, height: 40)) }
    put("bar", "AXToolbar", CGRect(x: x, y: y + 40, width: f.width, height: 40), ["back", "address"])
    put("back", "AXButton", CGRect(x: x + 6, y: y + 46, width: 28, height: 28))
    put("address", "AXTextField", CGRect(x: x + 80, y: y + 46, width: 600, height: 28))
    put("view", "AXGroup", below, page ? ["web"] : [])
    put("web", "AXWebArea", below, ["h1", "pass"])
    put("h1", "AXHeading", CGRect(x: x + 20, y: y + 100, width: 400, height: 30))
    put("pass", "AXTextField", CGRect(x: x + 20, y: f.midY - 12, width: 400, height: 24))
    return tree
  }
  var middle: CGPoint { CGPoint(x: window.frame.midX, y: window.frame.midY) }
  /// The look through the whole of `tree`, as `probe` above.
  func whole(_ tree: Laid) -> WebContent.Probe {
    WebContent.probe(root: "w", role: { tree[$0]!.role }, children: { tree[$0]!.kids })
  }
  /// The look for a page under the middle of the window, with the elements it asked for their role and frame.
  /// `silent` do not answer.
  func under(_ tree: Laid, at point: CGPoint? = nil, maxElements: Int = WebContent.pointElements, maxDepth: Int = WebContent.pointDepth,
             silent: Set<String> = []) -> (found: Bool, read: [String]) {
    var read: [String] = []
    let found = WebContent.pageCovers(point ?? middle, under: "w", maxElements: maxElements, maxDepth: maxDepth, box: { e in
      read.append(e)
      guard !silent.contains(e), let node = tree[e] else { return nil }
      return (node.role, node.frame)
    }, children: { tree[$0]!.kids })
    return (found, read)
  }

  func testAPageUnderTheMiddleIsFoundBesideMoreTabsThanTheWholeLookReads() {
    let tree = crowded()
    XCTAssertEqual(whole(tree), .unknown, "the look through the whole tree ends among the tabs")
    XCTAssertEqual(whole(crowded(page: false)), .unknown, "and so it does with the page gone: the two look the same to it")
    let look = under(tree)
    XCTAssertTrue(look.found)
    XCTAssertEqual(look.read, ["close", "root", "tabs", "bar", "view", "web"], "only what covers the middle is gone into: no tab, and nothing of the page")
    // A window with few tabs is no other.
    XCTAssertEqual(whole(crowded(tabs: 3)), .found)
    XCTAssertEqual(under(crowded(tabs: 3)).read, look.read)
  }

  func testNoPageUnderTheMiddleIsFoundWhereThereIsNone() {
    let gone = crowded(page: false)
    XCTAssertFalse(under(gone).found)
    XCTAssertEqual(under(gone).read, ["close", "root", "tabs", "bar", "view"])
    // A page that lies beside the middle is not one under it: this look says nothing of the rest of the window.
    var beside = crowded()
    beside["web"]!.frame = CGRect(x: window.frame.maxX - 200, y: window.frame.minY + 80, width: 200, height: window.frame.height - 80)
    XCTAssertFalse(under(beside).found)
    XCTAssertTrue(under(beside, at: CGPoint(x: window.frame.maxX - 100, y: window.frame.midY)).found)
    // Nor is one that the look does not come to within its bounds: the page is the sixth element read, three levels down.
    XCTAssertTrue(under(crowded(), maxElements: 6).found)
    XCTAssertFalse(under(crowded(), maxElements: 5).found)
    XCTAssertTrue(under(crowded(), maxDepth: 3).found)
    XCTAssertFalse(under(crowded(), maxDepth: 2).found)
    // An element that did not answer is not gone into.
    XCTAssertFalse(under(crowded(), silent: ["view"]).found)
    XCTAssertFalse(under(crowded(), silent: ["view"]).read.contains("web"))
    XCTAssertTrue(under(crowded(), silent: ["tabs", "bar", "close"]).found, "one beside the way down does not matter")
    // One that reports no frame is followed: nothing rules it out.
    var frameless = crowded()
    frameless["view"]!.frame = nil
    XCTAssertTrue(under(frameless).found)
    frameless["web"]!.frame = nil
    XCTAssertTrue(under(frameless).found)
  }

  // MARK: what a read without its page says

  let asked = WebContent.Look(applies: true, asked: true, settling: true, page: false, seconds: WebContent.settle)
  let givesPages = WebContent.Look(applies: true)

  func testNoPageAfterAskingSaysToReadAgain() {
    let why = WebContent.missing(look: asked, metPage: false, onscreen: true, probe: { .absent }, covered: { false })
    XCTAssertEqual(why, .asked)
    XCTAssertEqual(why?.reason, "page_asked")
    XCTAssertEqual(why?.retryable, true)
    XCTAssertEqual(why?.note(app: "Ferry Desk"),
                   "… no page in this read: Ferry Desk was not giving its pages to accessibility and has been asked for them; read again\n")
    XCTAssertEqual(why?.json["reason"] as? String, "page_asked")
    XCTAssertEqual(why?.json["retryable"] as? Bool, true)
    // A look that waited out another look's write says the same.
    let waited = WebContent.Look(applies: true, asked: false, settling: true, page: false, seconds: 3)
    XCTAssertEqual(WebContent.missing(look: waited, metPage: false, onscreen: true, probe: { .absent }, covered: { false }), .asked)
  }

  func testNoPageInAWindowThatIsNotShowingNamesWhatWorks() {
    let covered = WebContent.missing(look: givesPages, metPage: false, onscreen: true, probe: { .absent }, covered: { true })
    XCTAssertEqual(covered, .hidden(covered: true))
    XCTAssertEqual(covered?.reason, "page_hidden")
    XCTAssertEqual(covered?.retryable, false, "the same read would find the same")
    XCTAssertEqual(covered?.note(app: "Ferry Desk"),
                   "… no page in this read: other windows cover this window, and Ferry Desk does not build a page's accessibility tree while its window is not showing; show part of the window, or read the page over DevTools\n")
    XCTAssertEqual(covered?.json["reason"] as? String, "page_hidden")
    XCTAssertEqual(covered?.json["retryable"] as? Bool, false)
    // On another desktop the window is not covered: it is not on screen at all, and what covers it is not asked.
    var askedWhatCovers = false
    let away = WebContent.missing(look: givesPages, metPage: false, onscreen: false, probe: { .absent }, covered: { askedWhatCovers = true; return true })
    XCTAssertEqual(away, .hidden(covered: false))
    XCTAssertFalse(askedWhatCovers)
    XCTAssertEqual(away?.reason, "page_hidden")
    XCTAssertEqual(away?.note(app: "Ferry Desk"),
                   "… no page in this read: this window is not on screen, and Ferry Desk does not build a page's accessibility tree while its window is not showing; bring the window on screen, or read the page over DevTools\n")
  }

  func testAPageJustAskedForIsToldApartFromOneThatIsHidden() {
    // Right after a write the helper cannot know that the page will stay out, covered or not: read again.
    for onscreen in [true, false] {
      XCTAssertEqual(WebContent.missing(look: asked, metPage: false, onscreen: onscreen, probe: { .absent }, covered: { true }), .asked)
    }
    // The read after it finds the flag on, and says what hides the page.
    XCTAssertEqual(WebContent.missing(look: givesPages, metPage: false, onscreen: true, probe: { .absent }, covered: { true }), .hidden(covered: true))
  }

  func testEachNoteIsOneClosingLine() {
    for why in [WebContent.Missing.asked, .hidden(covered: true), .hidden(covered: false), .unseen(covered: true), .unseen(covered: false), .awaited] {
      let note = why.note(app: "Ferry Desk")
      XCTAssertTrue(note.hasPrefix("… no page in this read: "), note)
      XCTAssertEqual(note.filter { $0 == "\n" }.count, 1, note)
      XCTAssertTrue(note.hasSuffix("\n"), note)
      XCTAssertFalse(note.contains("\""), "a quoted part would make it read as an element's line")
    }
  }

  func testTheClosingLineIsSaidOnlyWhereItFitsInTheBytesAskedFor() {
    let text = "e1 AXButton \"Back\" press @6,46 34×34\n"
    for why in [WebContent.Missing.asked, .hidden(covered: true), .hidden(covered: false), .unseen(covered: true), .unseen(covered: false)] {
      let line = why.note(app: "Ferry Desk"), whole = text.utf8.count + line.utf8.count
      XCTAssertEqual(why.closing(text, app: "Ferry Desk", maxBytes: 8192), text + line)
      XCTAssertEqual(why.closing(text, app: "Ferry Desk", maxBytes: whole), text + line, "a text that fills its bytes exactly is whole")
      // A read gives no more text than it was asked for. The line is left out, never cut: the reply's field says why.
      XCTAssertEqual(why.closing(text, app: "Ferry Desk", maxBytes: whole - 1), text)
      XCTAssertEqual(why.closing(text, app: "Ferry Desk", maxBytes: text.utf8.count), text)
      XCTAssertEqual(why.json["reason"] as? String, why.reason)
    }
  }

  func testWhyTextWithNoElementNamedIsNotSentSaysWhatCannotBeSeenAndTheWayOn() {
    let asked = WebContent.Missing.asked.unseenKeyboard(app: "Ferry Desk", window: 7, held: "nothing was typed")
    XCTAssertEqual(asked, "Ferry Desk was not giving its pages to accessibility and has been asked for them, and the page of window 7 is not in the tree yet, so the field that has the keyboard cannot be read, and it may be a password field; nothing was typed. Send it again, when the page may be there, or read the window first")
    let covered = WebContent.Missing.hidden(covered: true).unseenKeyboard(app: "Ferry Desk", window: 7, held: "no key was sent")
    XCTAssertEqual(covered, "other windows cover window 7, and Ferry Desk does not build a page's accessibility tree while its window is not showing, so the field that has the keyboard cannot be read, and it may be a password field; no key was sent. Show part of the window, or act on the page over DevTools")
    let away = WebContent.Missing.hidden(covered: false).unseenKeyboard(app: "Ferry Desk", window: 7, held: "nothing was clicked or typed")
    XCTAssertEqual(away, "window 7 is not on screen, and Ferry Desk does not build a page's accessibility tree while its window is not showing, so the field that has the keyboard cannot be read, and it may be a password field; nothing was clicked or typed. Bring the window on screen, or act on the page over DevTools")
  }

  func testNothingIsSaidOfAPageThatIsThereOrMayBe() {
    var probed = 0
    func why(_ look: WebContent.Look, met: Bool = false, _ tree: WebContent.Probe = .absent, covered: Bool = true) -> WebContent.Missing? {
      WebContent.missing(look: look, metPage: met, onscreen: true, probe: { probed += 1; return tree }, covered: { covered })
    }
    // The read came to a web area: the tree is not looked through again.
    XCTAssertNil(why(asked, met: true)); XCTAssertNil(why(givesPages, met: true))
    XCTAssertEqual(probed, 0)
    // The look that waited saw the page come, and the read was one that stops above it.
    XCTAssertNil(why(WebContent.Look(applies: true, asked: true, settling: true, page: true, seconds: 2.75)))
    XCTAssertEqual(probed, 0)
    // The read came to none and the tree has one, or could not be seen whole.
    XCTAssertNil(why(asked, .found)); XCTAssertNil(why(givesPages, .found))
    XCTAssertNil(why(asked, .unknown)); XCTAssertNil(why(givesPages, .unknown))
    XCTAssertEqual(probed, 4)
    // The flag is on and the window is showing: a window that never had a page says nothing new.
    XCTAssertNil(why(givesPages, covered: false))
  }

  // MARK: before text that names no element

  /// The look an act hands on when its own ask had waited for the page.
  let waited = WebContent.Look(applies: true, settling: true)

  func testBeforeTextATreeThatWasSeenWholeIsAnsweredAsForARead() {
    var askedTheMiddle = false
    for look in [givesPages, waited, asked] { for onscreen in [true, false] { for covered in [true, false] { for tree in [WebContent.Probe.found, .absent] {
      let before = WebContent.missingBeforeText(look: look, onscreen: onscreen, probe: { tree }, middle: { askedTheMiddle = true; return false }, covered: { covered })
      let read = WebContent.missing(look: look, metPage: false, onscreen: onscreen, probe: { tree }, covered: { covered })
      XCTAssertEqual(before, read, "\(look) on screen \(onscreen) covered \(covered) \(tree)")
    } } } }
    XCTAssertFalse(askedTheMiddle, "the second look is for a tree the first could not see all of")
    XCTAssertEqual(WebContent.missingBeforeText(look: givesPages, onscreen: true, probe: { .absent }, middle: { false }, covered: { true }), .hidden(covered: true))
    XCTAssertEqual(WebContent.missingBeforeText(look: waited, onscreen: true, probe: { .absent }, middle: { false }, covered: { true }), .asked)
    // An app of neither kind, and a look that saw the page come: nothing is looked at.
    var looked = 0
    for look in [WebContent.Look(), WebContent.Look(applies: true, asked: true, settling: true, page: true, seconds: 2.75)] {
      XCTAssertNil(WebContent.missingBeforeText(look: look, onscreen: false, probe: { looked += 1; return .unknown }, middle: { looked += 1; return false }, covered: { looked += 1; return true }))
    }
    XCTAssertEqual(looked, 0)
  }

  func testBeforeTextATreeThatCouldNotBeSeenWholeGoesByThePageUnderTheMiddle() {
    var askedWhatCovers = 0
    func why(_ look: WebContent.Look, onscreen: Bool = true, middle: Bool, covered: Bool = true) -> WebContent.Missing? {
      WebContent.missingBeforeText(look: look, onscreen: onscreen, probe: { .unknown }, middle: { middle }, covered: { askedWhatCovers += 1; return covered })
    }
    // A web area under the middle: the window's page is in the tree, whatever else is so. Nothing is said, and the
    // text goes on to the look at what has the keyboard.
    for look in [givesPages, waited, asked] { for onscreen in [true, false] { for covered in [true, false] {
      XCTAssertNil(why(look, onscreen: onscreen, middle: true, covered: covered), "\(look) on screen \(onscreen) covered \(covered)")
    } } }
    XCTAssertEqual(askedWhatCovers, 0)
    // None there right after the app was asked: the page may be on its way, covered or not.
    for look in [waited, asked] { for onscreen in [true, false] {
      XCTAssertEqual(why(look, onscreen: onscreen, middle: false), .asked)
    } }
    XCTAssertEqual(askedWhatCovers, 0)
    // None there in a window that is not showing, while the app gives its pages: the window may have kept its page
    // or have none built, and neither look can say which.
    XCTAssertEqual(why(givesPages, onscreen: false, middle: false), .unseen(covered: false))
    XCTAssertEqual(askedWhatCovers, 0, "a window that is not on screen is not asked what covers it")
    XCTAssertEqual(why(givesPages, middle: false, covered: true), .unseen(covered: true))
    // None there in a window that is showing: a page it has is in the tree, so there is nothing to say, as a read
    // of such a window says nothing.
    XCTAssertNil(why(givesPages, middle: false, covered: false))
    XCTAssertEqual(askedWhatCovers, 2)
  }

  func testAWindowWhosePageIsInTheTreeIsNotRefusedTextHoweverManyTabsItHas() {
    /// What an act that would send text with no element named is told of a window whose tree is `tree`.
    func before(_ tree: Laid, _ look: WebContent.Look, onscreen: Bool = true, covered: Bool = true) -> WebContent.Missing? {
      WebContent.missingBeforeText(look: look, onscreen: onscreen, probe: { self.whole(tree) }, middle: { self.under(tree).found }, covered: { covered })
    }
    // Nine hundred tabs and the page: the first look cannot finish, and the second finds the page. Covered, off
    // screen or just asked, the window is not refused.
    let kept = crowded()
    XCTAssertEqual(whole(kept), .unknown)
    for look in [givesPages, waited, asked] {
      XCTAssertNil(before(kept, look), "\(look)")
      XCTAssertNil(before(kept, look, onscreen: false), "\(look)")
      XCTAssertNil(before(kept, look, covered: false), "\(look)")
    }
    // The same window with its page out of the tree, where the first look cannot finish either.
    let gone = crowded(page: false)
    XCTAssertEqual(whole(gone), .unknown)
    XCTAssertEqual(before(gone, givesPages), .unseen(covered: true))
    XCTAssertEqual(before(gone, givesPages, onscreen: false), .unseen(covered: false))
    XCTAssertEqual(before(gone, waited), .asked)
    XCTAssertNil(before(gone, givesPages, covered: false), "showing, while the app gives its pages: a page it had would be in the tree")
    // With few tabs the first look sees the whole tree, and the answer is a read's.
    XCTAssertEqual(before(crowded(tabs: 3, page: false), givesPages), .hidden(covered: true))
    XCTAssertNil(before(crowded(tabs: 3), givesPages))
  }

  func testAPageThatMayBeOutOfATreeTheLookCouldNotFinishHasAReasonOfItsOwn() {
    let covered = WebContent.Missing.unseen(covered: true), away = WebContent.Missing.unseen(covered: false)
    for why in [covered, away] {
      XCTAssertEqual(why.reason, "page_unknown")
      XCTAssertEqual(why.retryable, false, "the same call would be refused again while the window is not showing")
      XCTAssertEqual(why.json["reason"] as? String, "page_unknown")
      XCTAssertEqual(why.json["retryable"] as? Bool, false)
    }
    XCTAssertEqual(covered.unseenKeyboard(app: "Ferry Desk", window: 7, held: "nothing was typed"),
                   "other windows cover window 7, and whether its page is in the accessibility tree is not known: Ferry Desk builds no page's tree while a window is not showing, and the look for a page could not see all of this window's tree (too many elements beside the page, or one that did not answer) and found none under the middle of it. So the field that has the keyboard may be out of the tree, and it may be a password field; nothing was typed. Show part of the window, or read the window and send the text to the field by its ref")
    XCTAssertEqual(away.unseenKeyboard(app: "Ferry Desk", window: 7, held: "no key was sent"),
                   "window 7 is not on screen, and whether its page is in the accessibility tree is not known: Ferry Desk builds no page's tree while a window is not showing, and the look for a page could not see all of this window's tree (too many elements beside the page, or one that did not answer) and found none under the middle of it. So the field that has the keyboard may be out of the tree, and it may be a password field; no key was sent. Bring the window on screen, or read the window and send the text to the field by its ref")
    XCTAssertEqual(covered.note(app: "Ferry Desk"),
                   "… no page in this read: other windows cover this window, and its accessibility tree could not be looked through to its end, so whether a page of Ferry Desk is in it is not known; show part of the window, or read the page over DevTools\n")
    XCTAssertEqual(away.note(app: "Ferry Desk"),
                   "… no page in this read: this window is not on screen, and its accessibility tree could not be looked through to its end, so whether a page of Ferry Desk is in it is not known; bring the window on screen, or read the page over DevTools\n")
  }

  func testAFallThenAReadWithoutItsPageThenAReadOfACoveredWindow() {
    // The whole of it on one window that other windows cover: the flag falls, the next read asks again and waits,
    // the page does not come, and that read says to read again. The read after it says what hides the page.
    app.on = [.enhanced]; app.pageFrom = 0
    _ = gate.look(window)
    clock += 300
    app.on = []; app.pageFrom = nil
    func read() -> WebContent.Missing? {
      let look = gate.look(window)
      return WebContent.missing(look: look, metPage: false, onscreen: true, probe: { self.app.page(in: self.window) }, covered: { true })
    }
    XCTAssertEqual(read(), .asked)
    XCTAssertEqual(rests.reduce(0, +), WebContent.settle, accuracy: 0.001)
    rests = []
    XCTAssertEqual(read(), .hidden(covered: true))
    XCTAssertEqual(rests, [], "and waits for nothing")
    XCTAssertEqual(app.writes, ["enhanced"])
  }

  // MARK: a page that was said to be out is awaited once its window shows

  /// What a read of a window says of its page, as the helper makes it: the look, then the gate's answer. `covered`
  /// puts other windows over it, `away` takes it off the screen, and `met` is a read whose own walk came to a page.
  func said(covered: Bool = false, away: Bool = false, met: Bool = false, of other: WindowInfo? = nil) -> WebContent.Missing? {
    var w = other ?? window
    if away { w.onscreen = false }
    return gate.missing(in: w, look: gate.look(w), metPage: met, covered: { covered })
  }

  func testAWindowThatWasReadWithoutItsPageKeepsSayingSoOnceItShows() {
    // Other windows cover a window whose page is out of the tree, and the read says what hides the page. The
    // caller shows part of the window, as that read advised, and reads at once. No write was recent, so nothing is
    // waited for, and a page takes seconds to be built: this read lists the app's own controls and nothing of the
    // page. It said nothing of that, and passed for a whole one.
    app.on = [.enhanced]
    XCTAssertEqual(said(covered: true), .hidden(covered: true))
    clock += 60
    // The page comes three seconds after the window shows, as one was seen to.
    app.pageFrom = clock + 3
    let shown = said()
    XCTAssertEqual(shown, .awaited)
    XCTAssertEqual(shown?.reason, "page_asked", "for a caller it is the reason that says to read again")
    XCTAssertEqual(shown?.retryable, true)
    XCTAssertEqual(shown?.json["reason"] as? String, "page_asked")
    XCTAssertEqual(shown?.json["retryable"] as? Bool, true)
    XCTAssertEqual(shown?.note(app: "Ferry Desk"),
                   "… no page in this read: this window had none in its accessibility tree at an earlier look either, and Ferry Desk may still be building one now that the window is showing; read again\n")
    XCTAssertEqual(rests, [], "nothing is waited for: the caller reads again")
    XCTAssertEqual(app.writes, [], "and nothing is written")
    // It keeps saying so until the page is there.
    clock += 2.75
    XCTAssertEqual(said(), .awaited)
    clock += 0.25
    XCTAssertNil(said(), "three seconds on the read has the page, and nothing is said")
    // Nothing is remembered after that: without a page the window says nothing while it shows, as it did.
    app.pageFrom = nil
    XCTAssertNil(said())
  }

  func testAPageThatDoesNotComeIsAwaitedForItsTimeAndNoLonger() {
    app.on = [.enhanced]
    XCTAssertEqual(said(away: true), .hidden(covered: false))
    // While the window stays off the screen no page is built for it, and no time runs.
    clock += 600
    XCTAssertEqual(said(away: true), .hidden(covered: false))
    // The time runs from the first look that finds the window showing.
    XCTAssertEqual(said(), .awaited)
    clock += WebContent.arrival - 0.25
    XCTAssertEqual(said(), .awaited)
    clock += 0.25
    XCTAssertNil(said(), "the page has had its time: the window says nothing again, as one that has no page")
    XCTAssertNil(said())
    XCTAssertEqual(WebContent.arrival, 8)
    XCTAssertGreaterThan(WebContent.arrival, WebContent.settle, "longer than the wait after a write")
  }

  func testAPageAskedForWhileItsWindowShowsIsAwaitedFromTheWrite() {
    // The flag had fallen. The look writes it and waits out its bound, the page takes longer than that, and the
    // read says to read again. The next read is past the bound of the write: it waits for nothing, and said nothing.
    XCTAssertEqual(said(), .asked)
    XCTAssertEqual(clock, 1000 + WebContent.settle, accuracy: 0.001)
    rests = []
    XCTAssertEqual(said(), .awaited)
    XCTAssertEqual(rests, [])
    clock = 1000 + WebContent.arrival - 0.1
    XCTAssertEqual(said(), .awaited)
    clock = 1000 + WebContent.arrival
    XCTAssertNil(said(), "the page has been on its way since the write, and its time runs from there")
    // A page that comes six seconds after the write: later than the helper waits, and within its time.
    setUp()
    pageReturns(after: 6)
    XCTAssertEqual(said(), .asked)
    XCTAssertEqual(clock, 1000 + WebContent.settle, accuracy: 0.001)
    XCTAssertEqual(said(), .awaited, "read again at once, past the bound of the write")
    clock += 2.5
    XCTAssertNil(said(), "the read has the page")
    app.pageFrom = nil
    XCTAssertNil(said(), "and nothing is remembered")
  }

  func testAPageAskedForWhileItsWindowIsCoveredIsAwaitedFromTheLookThatFindsItShowing() {
    // Asked at 1000, and the window was covered then: no page is built for it, so no time has run when it shows.
    XCTAssertEqual(said(covered: true), .asked)
    clock = 1005
    XCTAssertEqual(said(), .awaited)
    clock = 1005 + WebContent.arrival - 0.1
    XCTAssertEqual(said(), .awaited, "well past eight seconds after the write")
    clock = 1005 + WebContent.arrival
    XCTAssertNil(said())
    // What covers the window is asked once of a page that was asked for, and no second time of one that is hidden.
    setUp()
    var askedWhatCovers = 0
    let justAsked = gate.missing(in: window, look: gate.look(window), metPage: false, covered: { askedWhatCovers += 1; return true })
    XCTAssertEqual(justAsked, .asked)
    XCTAssertEqual(askedWhatCovers, 1)
    clock += 30
    let hidden = gate.missing(in: window, look: gate.look(window), metPage: false, covered: { askedWhatCovers += 1; return true })
    XCTAssertEqual(hidden, .hidden(covered: true))
    XCTAssertEqual(askedWhatCovers, 2)
  }

  func testSaidToBeOutAnewThePageStartsOver() {
    app.on = [.enhanced]
    XCTAssertEqual(said(covered: true), .hidden(covered: true))
    XCTAssertEqual(said(), .awaited)
    clock += 7
    XCTAssertEqual(said(covered: true), .hidden(covered: true), "covered again before its page came")
    clock += 7
    XCTAssertEqual(said(), .awaited, "fourteen seconds after it was first seen showing")
    clock += 7
    XCTAssertEqual(said(), .awaited)
    clock += 1
    XCTAssertNil(said())
    // A flag that falls while the page is awaited is written again, and the page is asked for anew.
    setUp(); app.on = [.enhanced]
    XCTAssertEqual(said(away: true), .hidden(covered: false))
    XCTAssertEqual(said(), .awaited)
    clock += 7; app.on = []
    XCTAssertEqual(said(), .asked)
    XCTAssertEqual(app.writes, ["enhanced"])
    clock += 3.75
    XCTAssertEqual(said(), .awaited, "almost eight seconds after that write, and fifteen after it was first seen showing")
    clock += 0.25
    XCTAssertNil(said())
  }

  func testAWebAreaSeenAnyWayEndsIt() {
    // The read's own walk came to one.
    app.on = [.enhanced]
    XCTAssertEqual(said(covered: true), .hidden(covered: true))
    XCTAssertNil(said(met: true))
    XCTAssertNil(said(), "and the window is one that says nothing again")
    // The look through the tree found one, in a window that is covered: it kept its page.
    XCTAssertEqual(said(covered: true), .hidden(covered: true))
    app.tree = .found
    XCTAssertNil(said(covered: true))
    app.tree = .absent
    XCTAssertNil(said())
    // The look that waited after a write saw it come. An act that looks its target up asks and waits as a read
    // does and asks nothing more (text for an element by its ref): the page it saw is awaited no longer.
    setUp(); app.on = [.enhanced]
    XCTAssertEqual(said(covered: true), .hidden(covered: true))
    app.on = []; pageReturns(after: 2.3)
    XCTAssertEqual(gate.look(window).page, true)
    app.pageFrom = nil; clock += 60
    XCTAssertNil(said())
  }

  func testALookThatCouldNotSeeAllOfTheTreeChangesNothing() {
    app.on = [.enhanced]
    XCTAssertEqual(said(covered: true), .hidden(covered: true))
    app.tree = .unknown
    XCTAssertNil(said(), "the window may have a page that the look did not reach, so nothing is said of it")
    XCTAssertNil(said(covered: true))
    app.tree = .absent
    XCTAssertEqual(said(), .awaited, "and the page is awaited as it was")
  }

  func testOnlyAWindowThatWasSaidToBeWithoutItsPageIsAwaited() {
    app.on = [.enhanced]
    // A window that shows and has no page says nothing, as it did: a page that is missing and a window that never
    // had one look the same.
    XCTAssertNil(said())
    clock += 1
    XCTAssertNil(said())
    // What was said of one window says nothing of another one.
    XCTAssertEqual(said(covered: true), .hidden(covered: true))
    let beside = WindowInfo(id: 8, pid: 200, bundle: "org.example.browser", app: "Ferry Desk", title: "Fares", frame: window.frame)
    XCTAssertNil(said(of: beside))
    XCTAssertEqual(said(), .awaited)
    // Nor of another process's window that has its number.
    app.builds = [200, 201]
    let later = WindowInfo(id: 7, pid: 201, bundle: "org.example.notes", app: "Harbour Notes", title: "Berths", frame: window.frame)
    XCTAssertNil(said(of: later))
    // An app that builds no pages on request is asked nothing, and nothing is kept of its windows.
    let plain = WindowInfo(id: 9, pid: 300, bundle: "org.example.plain", app: "Tide Table", frame: window.frame)
    XCTAssertNil(said(covered: true, of: plain))
    XCTAssertNil(said(of: plain))
  }

  func testNoMoreWindowsAreRememberedThanTheBound() {
    app.on = [.enhanced]
    func numbered(_ id: Int) -> WindowInfo {
      WindowInfo(id: UInt32(100 + id), pid: 200, bundle: "org.example.browser", app: "Ferry Desk", frame: window.frame)
    }
    for id in 0...WebContent.windowsRemembered {
      clock += 1
      XCTAssertEqual(said(covered: true, of: numbered(id)), .hidden(covered: true))
    }
    XCTAssertNil(said(of: numbered(0)), "the one heard of longest ago made room for the last")
    XCTAssertEqual(said(of: numbered(1)), .awaited)
    XCTAssertEqual(said(of: numbered(WebContent.windowsRemembered)), .awaited)
    // A window that is said to be out again takes no second place: the ones heard of longest ago stay.
    for _ in 0..<3 { XCTAssertEqual(said(covered: true, of: numbered(WebContent.windowsRemembered)), .hidden(covered: true)) }
    XCTAssertEqual(said(of: numbered(2)), .awaited)
    XCTAssertEqual(said(of: numbered(4)), .awaited)
  }

  func testWhatAnAnswerAboutAPageRestsOn() {
    func sight(_ look: WebContent.Look, met: Bool = false, onscreen: Bool = true, _ tree: WebContent.Probe = .absent, covered: Bool = false) -> WebContent.Sight {
      WebContent.sight(look: look, metPage: met, onscreen: onscreen, probe: { tree }, covered: { covered })
    }
    XCTAssertEqual(sight(WebContent.Look()), .unsaid, "an app that builds no pages on request")
    XCTAssertEqual(sight(givesPages, met: true), .page)
    XCTAssertEqual(sight(WebContent.Look(applies: true, asked: true, settling: true, page: true, seconds: 2.75)), .page)
    XCTAssertEqual(sight(givesPages, .found, covered: true), .page)
    XCTAssertEqual(sight(givesPages, .unknown, covered: true), .unsaid, "the look could not see all of the tree")
    XCTAssertEqual(sight(asked), .out(.asked))
    XCTAssertEqual(sight(givesPages, onscreen: false), .out(.hidden(covered: false)))
    XCTAssertEqual(sight(givesPages, covered: true), .out(.hidden(covered: true)))
    XCTAssertEqual(sight(givesPages), .showing)
    // `missing` says what keeps a page out, and nothing for the rest.
    XCTAssertEqual(WebContent.missing(look: givesPages, metPage: false, onscreen: true, probe: { .absent }, covered: { true }), .hidden(covered: true))
    XCTAssertNil(WebContent.missing(look: givesPages, metPage: false, onscreen: true, probe: { .absent }, covered: { false }))
  }

  // MARK: text with no element named is held by the same memory

  /// What an act that would send text with no element named is told of the window, as the helper makes it: the
  /// act's ask, then the gate's answer. `middle`: a web area lies under the middle of the window.
  func beforeText(covered: Bool = false, away: Bool = false, middle: Bool = false) -> WebContent.Missing? {
    var w = window
    if away { w.onscreen = false }
    let settling = gate.look(w).settling
    return gate.missingBeforeText(in: w, look: WebContent.Look(applies: true, settling: settling), middle: { middle }, covered: { covered })
  }

  func testTextIsHeldWhileAPageIsAwaitedInATreeThatCouldNotBeSeenWhole() {
    // More tabs than the look goes through, other windows over the window, and no web area under its middle: an
    // act that would send text is told that the page may be out of the tree. A read says nothing of such a tree.
    app.on = [.enhanced]; app.tree = .unknown
    XCTAssertEqual(beforeText(covered: true), .unseen(covered: true))
    XCTAssertNil(said(covered: true), "a read says nothing of a tree it could not see all of")
    // The window is shown, and no web area is under its middle yet. A showing window says nothing by itself, so the
    // text went through here. It is held now, as what a caller may send again.
    let shown = beforeText()
    XCTAssertEqual(shown, .awaited)
    XCTAssertEqual(shown?.reason, "page_asked")
    XCTAssertEqual(shown?.retryable, true)
    XCTAssertNil(said(), "the read still says nothing of this tree, and ends nothing")
    clock += WebContent.arrival - 0.25
    XCTAssertEqual(beforeText(), .awaited)
    // A web area under the middle: the page is in the tree. The text goes on, and nothing is remembered.
    XCTAssertNil(beforeText(middle: true))
    XCTAssertNil(beforeText(), "a showing window that was not said to be without its page holds no text")
    // The page has its time and no more, as in a read.
    XCTAssertEqual(beforeText(away: true), .unseen(covered: false))
    XCTAssertEqual(beforeText(), .awaited)
    clock += WebContent.arrival
    XCTAssertNil(beforeText())
    XCTAssertEqual(rests, [], "nothing was waited for")
    XCTAssertEqual(app.writes, [], "and nothing was written")
  }

  func testWhatAReadSaidHoldsTheTextAndWhatAnActWasToldIsInTheRead() {
    // One memory for both. A read said the page was hidden: text with no element named is held once the window
    // shows, and the read says that the page is awaited.
    app.on = [.enhanced]
    XCTAssertEqual(said(covered: true), .hidden(covered: true))
    XCTAssertEqual(beforeText(), .awaited)
    XCTAssertEqual(said(), .awaited)
    // An act was told so: the read after it, of the window that shows now, says that the page is awaited.
    setUp(); app.on = [.enhanced]
    XCTAssertEqual(beforeText(away: true), .hidden(covered: false))
    XCTAssertEqual(said(), .awaited)
    XCTAssertEqual(beforeText(), .awaited)
    // An act whose own ask wrote the flag and waited is told to send again. From then on the page is awaited from
    // that write, as in a read, in a tree that could not be seen whole as well.
    setUp(); app.tree = .unknown
    XCTAssertEqual(beforeText(), .asked)
    XCTAssertEqual(clock, 1000 + WebContent.settle, accuracy: 0.001)
    XCTAssertEqual(beforeText(), .awaited)
    clock = 1000 + WebContent.arrival
    XCTAssertNil(beforeText())
  }

  // MARK: a read counts the web areas it came to

  func testAReadSaysHowManyWebAreasItCameTo() {
    let frame = CGRect(x: 0, y: 0, width: 800, height: 600)
    var nodes: [String: (NodeInfo, [String])] = [
      "w": (NodeInfo(role: "AXWindow", label: "Timetable", frame: frame), ["bar", "web"]),
      "bar": (NodeInfo(role: "AXToolbar", frame: CGRect(x: 0, y: 0, width: 800, height: 40)), ["back"]),
      "back": (NodeInfo(role: "AXButton", label: "Back", actions: ["AXPress"], frame: CGRect(x: 10, y: 8, width: 24, height: 24)), []),
      "web": (NodeInfo(role: "AXWebArea", label: "Timetable", frame: CGRect(x: 0, y: 40, width: 800, height: 560)), ["h1"]),
      "h1": (NodeInfo(role: "AXHeading", label: "Sailings", frame: CGRect(x: 20, y: 60, width: 400, height: 30)), []),
    ]
    func read(_ o: AXTree.Options = AXTree.Options()) -> AXTree.Result {
      AXTree.render(root: "w", source: FakeAX(nodes: nodes), clip: frame, maxBytes: 8192, maxDepth: 40, options: o) { $0 }
    }
    XCTAssertEqual(read().webAreas, 1)
    XCTAssertEqual(read(AXTree.Options(query: "back")).webAreas, 1, "a search walks the window all the same")
    XCTAssertEqual(read(AXTree.Options(webOnly: true)).webAreas, 1)
    // A page below the window's edge is a page.
    nodes["web"]!.0.frame = CGRect(x: 0, y: 700, width: 800, height: 560)
    XCTAssertEqual(read().webAreas, 1)
    // The page has left the tree: the toolbar is all a read lists, and it came to no web area.
    nodes["w"]!.1 = ["bar"]
    let bare = read()
    XCTAssertEqual(bare.webAreas, 0)
    XCTAssertTrue(bare.text.contains("\"Back\""), bare.text)
    XCTAssertFalse(bare.truncated, "all the tree has is listed: the read is whole")
    XCTAssertEqual(read(AXTree.Options(webOnly: true)).text, "… no web page in this window\n")
  }
}

/// An act looks its target up in the tree: a ref, the element under a point, the field that has the keyboard. In a
/// Chromium or Electron app whose flag has fallen none of the page is there, so the app is asked first.
final class WebContentActTests: XCTestCase {
  var mac: FakeMac!
  var leases: LeaseTable!
  var runner: Runner<FakeMac>!
  let t0 = Date(timeIntervalSince1970: 2_000_000)

  override func setUp() {
    mac = FakeMac()
    mac.windows[7] = WindowInfo(id: 7, pid: 200, bundle: "com.example.target", app: "Target", frame: CGRect(x: 100, y: 100, width: 600, height: 400))
    mac.nodes["ok"] = NodeInfo(role: "AXButton", label: "OK", actions: ["AXPress"], frame: CGRect(x: 150, y: 150, width: 60, height: 30))
    leases = LeaseTable()
    runner = Runner(platform: mac, leases: leases, refs: RefTable<String>())
    runner.now = { [unowned self] in self.t0 }
    runner.spawn = { _ in }
    try! leases.set(Lease(id: "L", agent: Agent(name: "clara", colour: "#0a0"), window: 7, expires: t0.addingTimeInterval(60)))
  }

  func act(_ op: ActOp, _ target: Target?, _ edit: (inout ActRequest) -> Void = { _ in }) throws -> JSON {
    var a = ActRequest(op: op, window: 7); a.lease = "L"; a.target = target; edit(&a)
    return try runner.act(a)
  }
  func error(_ f: () throws -> Any) -> ScreenError? {
    do { _ = try f(); return nil } catch { return error as? ScreenError }
  }
  func click() throws -> JSON { try act(.click, .point(CGPoint(x: 60, y: 60))) { $0.method = .event } }

  func testAPointClickSeesThePasswordFieldOfAPageThatCameBack() {
    // With the page out of the tree nothing under the point says it is a password field. Asked first, the page is
    // back and the field is seen, so the click is refused as it would have been.
    let pw = NodeInfo(role: "AXTextField", subrole: "AXSecureTextField", frame: CGRect(x: 150, y: 150, width: 200, height: 24))
    mac.onWebContent = { [unowned self] _ in mac.candidates = [("pw", pw, false, true, 7)] }
    let e = error { try self.click() }
    XCTAssertEqual(e?.extra["reason"] as? String, "secure_field")
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual(mac.webContentAsks, [7])
  }

  func testTypingSeesThePasswordFieldOfAPageThatCameBack() {
    var back = false
    mac.onWebContent = { _ in back = true }
    mac.focusedSecure = { back }
    let e = error { try self.act(.type, nil) { $0.text = "hunter2" } }
    XCTAssertEqual(e?.extra["reason"] as? String, "secure_field")
    XCTAssertTrue(mac.posted.isEmpty)
  }

  func testARefIsLookedUpAfterTheAppWasAsked() throws {
    // The order alone: what the look brings into the tree is there when the ref is resolved.
    runner.refs.observe(7, size: mac.windows[7]!.frame.size)
    let ok = Target.ref(runner.refs.ref(for: "ok", window: 7))
    let node = mac.nodes["ok"]
    mac.nodes["ok"] = nil
    mac.onWebContent = { [unowned self] _ in mac.nodes["ok"] = node }
    let r = try act(.click, ok)
    XCTAssertEqual(r["method_used"] as? String, "ax")
    XCTAssertTrue(mac.log.contains("perform ok AXPress"))
  }

  func testAnActAsksOnceAndARefusedOneAsksNothing() throws {
    _ = try click()
    XCTAssertEqual(mac.webContentAsks, [7])
    mac.webContentAsks = []
    // No lease, a hidden app, a minimized window, a locked screen, a stop: the app is not touched.
    XCTAssertEqual(error { var a = ActRequest(op: .click, window: 7); a.target = .point(.zero); return try self.runner.act(a) }?.code, .notLeased)
    mac.hidden.insert("com.example.target")
    XCTAssertEqual(error { try self.click() }?.code, .hiddenApp)
    mac.hidden.remove("com.example.target")
    mac.windows[7]!.minimized = true
    XCTAssertEqual(error { try self.click() }?.code, .minimized)
    mac.windows[7]!.minimized = false
    mac.locked = true
    XCTAssertEqual(error { try self.click() }?.code, .locked)
    mac.locked = false
    _ = leases.stop()
    XCTAssertEqual(error { try self.click() }?.code, .stopped)
    XCTAssertEqual(mac.webContentAsks, [])
  }

  func testAfterAWaitForThePageAnActLooksAtItsWindowAgain() throws {
    // Seconds can pass while a page is waited for, and what the act read about its window before does not stand.
    mac.webContentWaits = true
    // The window was minimized meanwhile.
    mac.onWebContent = { [unowned self] _ in mac.windows[7]!.minimized = true }
    XCTAssertEqual(error { try self.click() }?.code, .minimized)
    mac.windows[7]!.minimized = false
    // Its app was hidden from agents.
    mac.onWebContent = { [unowned self] _ in mac.hidden.insert("com.example.target") }
    XCTAssertEqual(error { try self.click() }?.code, .hiddenApp)
    mac.hidden.remove("com.example.target")
    // The screen was locked.
    mac.onWebContent = { [unowned self] _ in mac.locked = true }
    XCTAssertEqual(error { try self.click() }?.code, .locked)
    mac.locked = false
    XCTAssertTrue(mac.posted.isEmpty)
    // The window moved: the click goes where it is now.
    mac.onWebContent = { [unowned self] _ in mac.windows[7]!.frame.origin = CGPoint(x: 300, y: 300) }
    _ = try click()
    guard case let .mouse(_, _, global, local, _, _)? = mac.posted.first else { return XCTFail("no click") }
    XCTAssertEqual(global, CGPoint(x: 360, y: 360))
    XCTAssertEqual(local, CGPoint(x: 60, y: 60))
    // The person stopped the agent.
    mac.posted = []
    mac.onWebContent = { [unowned self] _ in _ = leases.stop() }
    XCTAssertEqual(error { try self.click() }?.code, .stopped)
    XCTAssertTrue(mac.posted.isEmpty)
  }

  // MARK: text with no element named, while the page is out of the tree

  /// The page of window 7 is out of the tree, and the app names the frame around it as its keyboard focus, or
  /// nothing at all. A password field of the page may have the keyboard: nothing here can see it. What the app
  /// names says that it is in `window`, as an element of a window does; nil is one that cannot say.
  private func pageOut(_ why: WebContent.Missing, focus: String? = "frame", in window: UInt32? = 7) {
    mac.pageMissing = why
    mac.nodes["frame"] = NodeInfo(role: "AXGroup", label: "Ferry notes - Browser", frame: mac.windows[7]!.frame)
    mac.focused = focus
    if let focus { mac.elementWindows[focus] = window }
  }

  func testTextWithNoElementNamedIsNotSentWhileThePageIsOutOfTheTree() {
    pageOut(.hidden(covered: true))
    let e = error { try self.act(.type, nil) { $0.text = "hunter2" } }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.extra["reason"] as? String, "page_hidden")
    XCTAssertEqual(e?.retryable, false, "the same call would be refused again while the window is covered")
    XCTAssertEqual((e?.extra["no_page"] as? JSON)?["reason"] as? String, "page_hidden")
    XCTAssertEqual((e?.extra["no_page"] as? JSON)?["retryable"] as? Bool, false)
    XCTAssertEqual(e?.extra["input_sent"] as? Bool, false, "and it says that nothing went into the app")
    XCTAssertEqual(e?.detail, WebContent.Missing.hidden(covered: true).unseenKeyboard(app: "Target", window: 7, held: "nothing was typed"))
    XCTAssertNil(e?.extra["typed_chars"])
    XCTAssertTrue(mac.posted.isEmpty, "no key went")
    // The app names nothing as its keyboard focus: that is no look that saw no password field either.
    pageOut(.hidden(covered: false), focus: nil)
    XCTAssertEqual(error { try self.act(.type, nil) { $0.text = "a" } }?.extra["reason"] as? String, "page_hidden")
    // A page just asked for may be there the next time: the same call may go through.
    pageOut(.asked)
    let again = error { try self.act(.type, nil) { $0.text = "hunter2" } }
    XCTAssertEqual(again?.extra["reason"] as? String, "page_asked")
    XCTAssertEqual(again?.retryable, true)
    XCTAssertEqual((again?.extra["no_page"] as? JSON)?["retryable"] as? Bool, true)
    // A point puts a click before the text. The field under it cannot be read either, so neither is sent.
    let aimed = error { try self.act(.type, .point(CGPoint(x: 60, y: 60))) { $0.text = "hunter2"; $0.method = .event } }
    XCTAssertEqual(aimed?.extra["reason"] as? String, "page_asked")
    XCTAssertEqual(aimed?.detail, WebContent.Missing.asked.unseenKeyboard(app: "Target", window: 7, held: "nothing was clicked or typed"))
    XCTAssertTrue(mac.posted.isEmpty, "no click and no key went")
  }

  func testTextWithNoElementNamedIsNotSentWhereThePageMayBeOutOfATreeTheLookCouldNotFinish() throws {
    // A window that is not showing, with more beside its page than the look for a page reads, and no page under
    // its middle: the page may be out of the tree, and a password field of it may have the keyboard.
    pageOut(.unseen(covered: true))
    let e = error { try self.act(.type, nil) { $0.text = "hunter2" } }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.extra["reason"] as? String, "page_unknown")
    XCTAssertEqual(e?.retryable, false, "the same call would be refused again while the window is covered")
    XCTAssertEqual((e?.extra["no_page"] as? JSON)?["reason"] as? String, "page_unknown")
    XCTAssertEqual((e?.extra["no_page"] as? JSON)?["retryable"] as? Bool, false)
    XCTAssertEqual(e?.extra["input_sent"] as? Bool, false, "and it says that nothing went into the app")
    XCTAssertEqual(e?.detail, WebContent.Missing.unseen(covered: true).unseenKeyboard(app: "Target", window: 7, held: "nothing was typed"))
    XCTAssertNil(e?.extra["typed_chars"])
    // Keys that make text are held back the same way, and so is a click that a point would have put before the text.
    let key = error { try self.act(.keys, nil) { $0.keys = try! Keys.parseSequence("x") } }
    XCTAssertEqual(key?.extra["reason"] as? String, "page_unknown")
    XCTAssertEqual(key?.detail, WebContent.Missing.unseen(covered: true).unseenKeyboard(app: "Target", window: 7, held: "no key was sent"))
    XCTAssertTrue(mac.posted.isEmpty, "no key went")
    // Keys that make no text go as before.
    _ = try act(.keys, nil) { $0.keys = try! Keys.parseSequence("escape") }
    XCTAssertFalse(mac.posted.isEmpty)
    mac.posted = []
    // The window is on no screen and the app names nothing as its keyboard focus: no other answer.
    pageOut(.unseen(covered: false), focus: nil)
    let aimed = error { try self.act(.type, .point(CGPoint(x: 60, y: 60))) { $0.text = "hunter2"; $0.method = .event } }
    XCTAssertEqual(aimed?.extra["reason"] as? String, "page_unknown")
    XCTAssertEqual(aimed?.detail, WebContent.Missing.unseen(covered: false).unseenKeyboard(app: "Target", window: 7, held: "nothing was clicked or typed"))
    XCTAssertTrue(mac.posted.isEmpty, "no click and no key went")
    // A field of the app's own that has the keyboard is typed at as ever.
    pageOut(.unseen(covered: true), focus: "address")
    mac.nodes["address"] = NodeInfo(role: "AXTextField", label: "Address and search bar", frame: CGRect(x: 180, y: 130, width: 300, height: 24))
    mac.posted = []
    let sent = try act(.keys, nil) { $0.keys = try! Keys.parseSequence("x") }
    XCTAssertEqual(sent["method_used"] as? String, "event")
    XCTAssertFalse(mac.posted.isEmpty)
    // And a password field the app does name stops the text for its own reason.
    pageOut(.unseen(covered: true))
    mac.focusedSecure = { true }
    mac.posted = []
    XCTAssertEqual(error { try self.act(.type, nil) { $0.text = "hunter2" } }?.extra["reason"] as? String, "secure_field")
    XCTAssertTrue(mac.posted.isEmpty)
  }

  func testKeysThatMakeTextAreNotSentWhileThePageIsOutOfTheTree() throws {
    pageOut(.hidden(covered: true))
    for sequence in ["x", "7", "space", "shift+a", "tab,x"] {
      let e = error { try self.act(.keys, nil) { $0.keys = try! Keys.parseSequence(sequence) } }
      XCTAssertEqual(e?.extra["reason"] as? String, "page_hidden", sequence)
      XCTAssertEqual(e?.detail, WebContent.Missing.hidden(covered: true).unseenKeyboard(app: "Target", window: 7, held: "no key was sent"), sequence)
    }
    XCTAssertTrue(mac.posted.isEmpty, "no key went")
    // Keys that make no text are what an app takes anywhere, and they go as before: nothing is asked for them.
    mac.missingPageAsks = []
    for sequence in ["escape", "down", "return", "tab", "shift+tab"] {
      mac.posted = []
      do {
        _ = try act(.keys, nil) { $0.keys = try! Keys.parseSequence(sequence) }
        XCTAssertFalse(mac.posted.isEmpty, sequence)
      } catch { XCTFail("\(sequence): \(error)") }
    }
    XCTAssertTrue(mac.missingPageAsks.isEmpty)
  }

  func testTextWithNoElementNamedIsNotSentWhileThePageIsAwaited() {
    // The window was found without its page a moment ago and is showing now. Its page may be on its way, and until
    // it is in the tree the field that has the keyboard cannot be read: the same refusal, and one that may go through
    // the next time.
    pageOut(.awaited)
    let e = error { try self.act(.type, nil) { $0.text = "hunter2" } }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.extra["reason"] as? String, "page_asked")
    XCTAssertEqual(e?.retryable, true)
    XCTAssertEqual((e?.extra["no_page"] as? JSON)?["reason"] as? String, "page_asked")
    XCTAssertEqual((e?.extra["no_page"] as? JSON)?["retryable"] as? Bool, true)
    XCTAssertEqual(e?.extra["input_sent"] as? Bool, false)
    XCTAssertEqual(e?.detail, "window 7 had no page in its accessibility tree at an earlier look and has none yet, and Target may still be building one now that the window is showing, so the field that has the keyboard cannot be read, and it may be a password field; nothing was typed. Send it again, when the page may be there, or read the window first")
    let keys = error { try self.act(.keys, nil) { $0.keys = try! Keys.parseSequence("x") } }
    XCTAssertEqual(keys?.extra["reason"] as? String, "page_asked")
    XCTAssertEqual(keys?.detail, WebContent.Missing.awaited.unseenKeyboard(app: "Target", window: 7, held: "no key was sent"))
    XCTAssertTrue(mac.posted.isEmpty, "no key went")
  }

  func testTextGoesToAFieldOfTheAppsOwnThatHasTheKeyboardAndAPasswordFieldStillStopsIt() throws {
    // A browser's address bar is no part of the page. With the keyboard in it, what has the keyboard is read as
    // ever, page or no page.
    pageOut(.hidden(covered: true), focus: "address")
    mac.nodes["address"] = NodeInfo(role: "AXTextField", label: "Address and search bar", frame: CGRect(x: 180, y: 130, width: 300, height: 24))
    let sent = try act(.keys, nil) { $0.keys = try! Keys.parseSequence("x") }
    XCTAssertEqual(sent["method_used"] as? String, "event")
    XCTAssertFalse(mac.posted.isEmpty)
    let typed = error { try self.act(.type, nil) { $0.text = "ferry" } }
    XCTAssertNil(typed?.extra["no_page"], "typing there is not refused for the page")
    // A password field the app does name stops the text for its own reason, as it always did.
    pageOut(.hidden(covered: true))
    mac.focusedSecure = { true }
    mac.posted = []
    XCTAssertEqual(error { try self.act(.type, nil) { $0.text = "hunter2" } }?.extra["reason"] as? String, "secure_field")
    XCTAssertEqual(error { try self.act(.keys, nil) { $0.keys = try! Keys.parseSequence("x") } }?.extra["reason"] as? String, "secure_field")
    XCTAssertTrue(mac.posted.isEmpty)
  }

  func testOnlyTextWithNoElementNamedAsksWhetherThePageIsThere() throws {
    // Text sent to an element by its ref is held to that element, and a click sends no text: neither asks.
    pageOut(.hidden(covered: true))
    runner.refs.observe(7, size: mac.windows[7]!.frame.size)
    mac.nodes["subject"] = NodeInfo(role: "AXTextField", label: "Subject", frame: CGRect(x: 150, y: 200, width: 200, height: 24))
    let named = error { try self.act(.type, .ref(self.runner.refs.ref(for: "subject", window: 7))) { $0.text = "ferry" } }
    XCTAssertNil(named?.extra["no_page"])
    _ = try click()
    XCTAssertTrue(mac.missingPageAsks.isEmpty)
    // The act says whether its own ask had waited for the page: a page just asked for is told from one that is hidden.
    mac.webContentWaits = true
    _ = error { try self.act(.type, nil) { $0.text = "a" } }
    XCTAssertEqual(mac.missingPageAsks.map { $0.window }, [7])
    XCTAssertEqual(mac.missingPageAsks.map { $0.settling }, [true])
    mac.webContentWaits = false
    _ = error { try self.act(.keys, nil) { $0.keys = try! Keys.parseSequence("x") } }
    XCTAssertEqual(mac.missingPageAsks.map { $0.settling }, [true, false])
    // With the page in the tree the text goes as it always did.
    mac.pageMissing = nil
    mac.posted = []
    _ = try act(.keys, nil) { $0.keys = try! Keys.parseSequence("x") }
    XCTAssertFalse(mac.posted.isEmpty)
  }

  // MARK: a field of another window, and a window that comes forward

  /// The caller holds the foreground, as an act with method foreground needs.
  private func holdTheForeground() {
    try! leases.set(Lease(id: "L", agent: Agent(name: "clara", colour: "#0a0"), window: nil, expires: t0.addingTimeInterval(60)))
  }
  private var keysDown: Int {
    mac.posted.filter { if case .key(let k) = $0 { return k.down } else { return false } }.count
  }
  private var broughtForward: Bool { mac.log.contains { $0.hasPrefix("raise") || $0.hasPrefix("activate") } }
  private var addressBar: NodeInfo { NodeInfo(role: "AXTextField", label: "Address and search bar", frame: CGRect(x: 180, y: 130, width: 300, height: 24)) }

  func testAFieldInAnotherWindowOfTheAppLetsNoTextIntoAWindowWithoutItsPage() {
    // Window 8 is another window of the same app and the key one, and its address bar has the keyboard. Window 7
    // is covered and its page is out of the tree. What the app names is a field, and it is no field of window 7.
    pageOut(.hidden(covered: true), focus: "address8", in: 8)
    mac.windows[8] = WindowInfo(id: 8, pid: 200, bundle: "com.example.target", app: "Target", frame: CGRect(x: 800, y: 100, width: 400, height: 300))
    mac.nodes["address8"] = addressBar
    mac.keyWindow = 8
    // Behind, the refusal is the one for the page. It does not send the caller on to the foreground.
    let behind = error { try self.act(.type, nil) { $0.text = "hunter2" } }
    XCTAssertEqual(behind?.code, .failed)
    XCTAssertEqual(behind?.extra["reason"] as? String, "page_hidden")
    XCTAssertEqual(behind?.retryable, false)
    // In front the keys would go to window 7 once it is forward, so the text is refused before the window moves.
    // Whatever the app would name once window 7 had come forward: the frame around its page, or nothing.
    holdTheForeground()
    mac.elementWindows["frame"] = 7
    for moved in ["frame", nil] as [String?] {
      mac.focused = "address8"; mac.keyWindow = 8; mac.front = 100; mac.log = []
      mac.onPause = { [unowned self] in if mac.keyWindow == 7 { mac.focused = moved } }
      let typed = error { try self.act(.type, nil) { $0.text = "hunter2"; $0.method = .foreground } }
      XCTAssertEqual(typed?.extra["reason"] as? String, "page_hidden")
      XCTAssertEqual(typed?.detail, WebContent.Missing.hidden(covered: true).unseenKeyboard(app: "Target", window: 7, held: "nothing was typed"))
      XCTAssertEqual(typed?.extra["input_sent"] as? Bool, false)
      let keys = error { try self.act(.keys, nil) { $0.keys = try! Keys.parseSequence("x"); $0.method = .foreground } }
      XCTAssertEqual(keys?.extra["reason"] as? String, "page_hidden")
      XCTAssertFalse(broughtForward, "a window is not brought forward for text that is not sent")
    }
    XCTAssertEqual(keysDown, 0, "no key went")
    // A password field in the other window is no field of this one either: the text is held back for the page.
    mac.focused = "address8"; mac.keyWindow = 8; mac.front = 100
    mac.focusedSecure = { true }
    XCTAssertEqual(error { try self.act(.type, nil) { $0.text = "hunter2"; $0.method = .foreground } }?.extra["reason"] as? String, "page_hidden")
    XCTAssertTrue(mac.posted.isEmpty)
  }

  func testAnElementThatDoesNotSayWhichWindowItIsInIsNoFieldOfTheWindow() {
    // The app names a text field and the field cannot say where it is: it is not known to be in window 7.
    pageOut(.hidden(covered: true), focus: "address", in: nil)
    mac.nodes["address"] = addressBar
    XCTAssertEqual(error { try self.act(.keys, nil) { $0.keys = try! Keys.parseSequence("x") } }?.extra["reason"] as? String, "page_hidden")
    XCTAssertEqual(error { try self.act(.type, nil) { $0.text = "ferry" } }?.extra["reason"] as? String, "page_hidden")
    XCTAssertTrue(mac.posted.isEmpty)
    // Once it says that it is in window 7 the keys go to it.
    mac.elementWindows["address"] = 7
    _ = try? act(.keys, nil) { $0.keys = try! Keys.parseSequence("x") }
    XCTAssertEqual(keysDown, 1)
  }

  func testTextInFrontIsAskedAgainOnceItsWindowIsInFront() {
    // Window 7 is behind another app and covered, its page is out of the tree, and its address bar has the
    // keyboard: the text is let through to be typed there. As the window comes forward the app moves its
    // keyboard into the page, and names the frame around it or nothing. What has the keyboard cannot be read.
    let left = "the keyboard was in a field of window 7 and is in none of its fields now that the window is in front, and the window's page was out of the accessibility tree when this began, so what has the keyboard now may not be in the tree yet, and it may be a password field; "
    let way = ". Send it again, when the page may be there, or read the window first"
    holdTheForeground()
    mac.elementWindows["frame"] = 7
    for moved in ["frame", nil] as [String?] {
      pageOut(.hidden(covered: true), focus: "address")
      mac.nodes["address"] = addressBar
      mac.front = 100; mac.log = []; mac.missingPageAsks = []
      mac.onPause = { [unowned self] in if mac.log.contains("raise 7") { mac.focused = moved } }
      let typed = error { try self.act(.type, nil) { $0.text = "hunter2"; $0.method = .foreground } }
      XCTAssertEqual(typed?.code, .failed)
      XCTAssertEqual(typed?.extra["reason"] as? String, "page_asked", "a window that shows gets its page built")
      XCTAssertEqual(typed?.retryable, true, "so the same call may go through")
      XCTAssertEqual((typed?.extra["no_page"] as? JSON)?["reason"] as? String, "page_asked")
      XCTAssertEqual((typed?.extra["no_page"] as? JSON)?["retryable"] as? Bool, true)
      XCTAssertEqual(typed?.extra["input_sent"] as? Bool, false)
      XCTAssertNil(typed?.extra["typed_chars"])
      XCTAssertEqual(typed?.detail, left + "nothing was typed" + way)
      XCTAssertTrue(mac.log.contains("raise 7"), "the window had come forward by then")
      XCTAssertEqual(mac.missingPageAsks.count, 1, "the page is looked for once, before the window moves")
      // Keys that make text are held back the same way.
      mac.focused = "address"; mac.front = 100; mac.log = []
      let keys = error { try self.act(.keys, nil) { $0.keys = try! Keys.parseSequence("x"); $0.method = .foreground } }
      XCTAssertEqual(keys?.extra["reason"] as? String, "page_asked")
      XCTAssertEqual(keys?.detail, left + "no key was sent" + way)
    }
    XCTAssertTrue(mac.posted.isEmpty, "no key went")
    // A password field of another window that takes the keyboard as this one comes forward stops it the same way.
    pageOut(.hidden(covered: true), focus: "address")
    mac.front = 100; mac.log = []
    mac.elementWindows["elsewhere"] = 8
    mac.onPause = { [unowned self] in if mac.log.contains("raise 7") { mac.focused = "elsewhere"; mac.focusedSecure = { true } } }
    XCTAssertEqual(error { try self.act(.type, nil) { $0.text = "hunter2"; $0.method = .foreground } }?.extra["reason"] as? String, "page_asked")
    XCTAssertTrue(mac.posted.isEmpty)
  }

  func testTextInFrontGoesWhereAFieldOfItsWindowKeepsTheKeyboard() throws {
    // The address bar has the keyboard before the window comes forward and after: what the keys go to is read.
    pageOut(.hidden(covered: true), focus: "address")
    mac.nodes["address"] = addressBar
    holdTheForeground()
    mac.front = 100
    let sent = try act(.keys, nil) { $0.keys = try! Keys.parseSequence("x"); $0.method = .foreground }
    XCTAssertEqual(sent["method_used"] as? String, "foreground")
    XCTAssertTrue(mac.log.contains("raise 7"))
    XCTAssertEqual(keysDown, 1)
    mac.front = 100
    let typed = error { try self.act(.type, nil) { $0.text = "ferry"; $0.method = .foreground } }
    XCTAssertNil(typed?.extra["no_page"], "typing there is not refused for the page")
    // A password field of the window that takes the keyboard as it comes forward is read, and stops the text for
    // its own reason.
    mac.front = 100; mac.posted = []; mac.log = []
    mac.nodes["password"] = NodeInfo(role: "AXTextField", subrole: "AXSecureTextField", frame: CGRect(x: 180, y: 200, width: 300, height: 24))
    mac.elementWindows["password"] = 7
    mac.onPause = { [unowned self] in if mac.log.contains("raise 7") { mac.focused = "password"; mac.focusedSecure = { true } } }
    XCTAssertEqual(error { try self.act(.type, nil) { $0.text = "hunter2"; $0.method = .foreground } }?.extra["reason"] as? String, "secure_field")
    XCTAssertTrue(mac.posted.isEmpty)
    // With the page in the tree nothing is asked of the keyboard once the window is in front: the text goes as it
    // always did, whatever the app names.
    mac.pageMissing = nil
    mac.focusedSecure = { false }
    mac.focused = "frame"; mac.front = 100; mac.posted = []
    mac.onPause = nil
    _ = try act(.keys, nil) { $0.keys = try! Keys.parseSequence("x"); $0.method = .foreground }
    XCTAssertEqual(keysDown, 1)
  }
}

final class PageLoadingTests: XCTestCase {
  private struct Page: AXSource {
    var loading: Set<Int>, silent = false
    func info(_ e: Int) -> NodeInfo {
      NodeInfo(role: e == 0 ? "AXWindow" : e < 3 ? "AXWebArea" : "AXButton", label: "n\(e)", actions: e < 3 ? [] : ["AXPress"],
               frame: CGRect(x: 0, y: 0, width: 100, height: 100))
    }
    // The page holds a button and an embedded page.
    func children(_ e: Int) -> [Int] { e == 0 ? [1] : e == 1 ? [3, 2] : e == 2 ? [4] : [] }
    func isLoading(_ e: Int) -> Bool? { silent ? nil : loading.contains(e) }
  }
  private func read(_ loading: Set<Int>, within: String? = nil) -> AXTree.Result {
    AXTree.render(root: 0, source: Page(loading: loading), clip: nil, maxBytes: 4096, maxDepth: 40,
                  options: AXTree.Options(within: within)) { e, _ in "e\(e)" }
  }

  func testAReadSaysThatThePageIsLoadingAndIsNotKept() {
    XCTAssertEqual(read([1]).loading, true)
    XCTAssertFalse(read([1]).cacheable)
    XCTAssertEqual(read([]).loading, false)
    XCTAssertTrue(read([]).cacheable)
    XCTAssertEqual(read([1], within: "n1").loading, true)
  }

  func testAnEmbeddedPageThatLoadsDoesNotHoldThePage() {
    XCTAssertEqual(read([2]).loading, false)
  }

  func testAPageThatDoesNotSayIsNotCalledLoaded() {
    let read = AXTree.render(root: 0, source: Page(loading: [2], silent: true), clip: nil, maxBytes: 4096, maxDepth: 40) { e, _ in "e\(e)" }
    XCTAssertNil(read.loading)
  }
}
