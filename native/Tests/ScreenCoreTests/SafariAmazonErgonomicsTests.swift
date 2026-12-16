import XCTest
@testable import ScreenCore

final class SafariAmazonErgonomicsTests: XCTestCase {
  // MARK: - Fake BrowserScripting & Desk for newTab tests

  private final class FakeScripting: BrowserScripting {
    var perm: AutomationPermission = .allowed
    var windows: [(id: ScriptingID, frame: CGRect)] = []
    var currentTab: [String: TabInfo] = [:]
    var tabCounts: [String: Int] = [:]
    private func key(_ id: ScriptingID) -> String {
      switch id { case .number(let n): return "n:\(n)"; case .text(let s): return "t:\(s)" }
    }
    var nextTabResult: ((ScriptingID, String) throws -> TabInfo?)?
    var makeTabCalls: [(family: BrowserFamily, window: ScriptingID, url: String)] = []
    var broughtToFront: [ScriptingID] = []

    func permission(pid: Int32, wait: TimeInterval) -> AutomationPermission { perm }
    func frontWindow(pid: Int32) throws -> ScriptingID? { windows.first?.id }
    func windowIDs(pid: Int32) throws -> [ScriptingID] { windows.map(\.id) }
    func makeDocument(pid: Int32, url: String) throws {}
    func makeWindow(pid: Int32) throws -> ScriptingID { .number(999) }
    func bounds(pid: Int32, window: ScriptingID) throws -> CGRect {
      guard let hit = windows.first(where: { $0.id == window }) else { throw ScriptFailure.refused(code: -1728, message: "no window") }
      return hit.frame
    }
    func navigate(pid: Int32, family: BrowserFamily, window: ScriptingID, url: String) throws {}
    func makeTab(pid: Int32, family: BrowserFamily, window: ScriptingID, url: String) throws -> TabInfo? {
      makeTabCalls.append((family, window, url))
      if let handler = nextTabResult { return try handler(window, url) }
      let k = key(window)
      let count = (tabCounts[k] ?? 1) + 1
      tabCounts[k] = count
      let info = TabInfo(index: count, count: count, url: url, title: "New Tab", selected: true)
      currentTab[k] = info
      return info
    }
    func selectedTab(pid: Int32, family: BrowserFamily, window: ScriptingID) throws -> TabInfo? {
      currentTab[key(window)]
    }
    func bringToFront(pid: Int32, window: ScriptingID) throws { broughtToFront.append(window) }
  }

  private final class FakeDesk: BrowserDesk {
    var list: [DeskWindow] = []
    var front: Int32? = nil
    var active = false
    var clock = Date(timeIntervalSince1970: 1_700_000_000)

    func windows(pid: Int32) -> [DeskWindow] { list }
    func frontPid() -> Int32? { front }
    func userActive() -> Bool { active }
    func raise(pid: Int32, window: UInt32) {}
    func pause(_ seconds: TimeInterval) { clock = clock.addingTimeInterval(seconds) }
    func now() -> Date { clock }
  }

  private let safari = BrowserOpener.Target(pid: 100, bundle: "com.apple.Safari", name: "Safari", family: .safari)
  private let chrome = BrowserOpener.Target(pid: 200, bundle: "com.google.Chrome", name: "Google Chrome", family: .chromium)

  func testNewTabInExplicitSafariWindowVerifiesSelectedTab() throws {
    let scripting = FakeScripting()
    let desk = FakeDesk()
    let ledger = WindowLedger()
    let w42 = DeskWindow(id: 42, frame: CGRect(x: 0, y: 0, width: 1200, height: 800))
    desk.list = [w42]
    scripting.tabCounts["n:42"] = 2
    scripting.currentTab["n:42"] = TabInfo(index: 1, count: 2, url: "https://apple.com/", title: "Apple", selected: true)

    let opener = BrowserOpener(scripting: scripting, desk: desk, ledger: ledger, heldBy: { _ in nil })
    let opened = try opener.open(
      BrowserOpener.Request(agent: "agent-a", url: "https://example.com/search", newTab: true, window: 42),
      in: safari
    )
    XCTAssertEqual(opened.window, 42)
    XCTAssertTrue(opened.newTab)
    XCTAssertTrue(opened.reused)
    XCTAssertEqual(opened.tab?.index, 3)
    XCTAssertEqual(opened.tab?.count, 3)
    XCTAssertEqual(opened.tab?.url, "https://example.com/search")
    XCTAssertEqual(opened.tab?.selected, true)
    XCTAssertEqual(scripting.makeTabCalls.count, 1)
    XCTAssertEqual(scripting.makeTabCalls[0].window, .number(42))
  }

  func testNewTabWithoutWindowUsesExistingSafariWindowWithoutSpawningNewWindow() throws {
    let scripting = FakeScripting()
    let desk = FakeDesk()
    let ledger = WindowLedger()
    desk.list = [DeskWindow(id: 55, frame: CGRect(x: 10, y: 10, width: 1000, height: 700))]
    scripting.tabCounts["n:55"] = 1

    let opener = BrowserOpener(scripting: scripting, desk: desk, ledger: ledger, heldBy: { _ in nil })
    let opened = try opener.open(
      BrowserOpener.Request(agent: "agent-a", url: "https://example.org/", newTab: true),
      in: safari
    )
    XCTAssertEqual(opened.window, 55)
    XCTAssertTrue(opened.newTab)
    XCTAssertEqual(opened.tab?.index, 2)
  }

  func testNewTabRefusesCleanlyWhenBrowserHasNoOpenWindow() {
    let scripting = FakeScripting()
    let desk = FakeDesk()
    let ledger = WindowLedger()
    desk.list = []

    let opener = BrowserOpener(scripting: scripting, desk: desk, ledger: ledger, heldBy: { _ in nil })
    XCTAssertThrowsError(try opener.open(
      BrowserOpener.Request(agent: "agent-a", url: "https://example.com/", newTab: true),
      in: safari
    )) { error in
      guard let e = error as? ScreenError else { return XCTFail("expected ScreenError") }
      XCTAssertEqual(e.code, .noWindow)
      XCTAssertEqual(e.extra["reason"] as? String, "no_target_window")
      XCTAssertTrue(scripting.makeTabCalls.isEmpty)
    }
  }

  func testNewTabRefusesUserActiveOnFrontBrowserWindow() {
    let scripting = FakeScripting()
    let desk = FakeDesk()
    let ledger = WindowLedger()
    desk.list = [DeskWindow(id: 77, frame: CGRect(x: 0, y: 0, width: 900, height: 700))]
    desk.front = safari.pid
    desk.active = true

    let opener = BrowserOpener(scripting: scripting, desk: desk, ledger: ledger, heldBy: { _ in nil })
    XCTAssertThrowsError(try opener.open(
      BrowserOpener.Request(agent: "agent-a", url: "https://example.com/", newTab: true, window: 77),
      in: safari
    )) { error in
      guard let e = error as? ScreenError else { return XCTFail("expected ScreenError") }
      XCTAssertEqual(e.code, .userActive)
      XCTAssertTrue(scripting.makeTabCalls.isEmpty)
    }
  }

  func testNewTabFailsUnconfirmedWhenSelectedTabNeverMatches() {
    let scripting = FakeScripting()
    let desk = FakeDesk()
    let ledger = WindowLedger()
    desk.list = [DeskWindow(id: 88, frame: CGRect(x: 0, y: 0, width: 900, height: 700))]
    scripting.currentTab["n:88"] = TabInfo(index: 1, count: 1, url: "https://old.example/", title: "Old", selected: true)
    scripting.nextTabResult = { _, _ in TabInfo(index: 2, count: 2, url: "https://new.example/", title: nil, selected: true) }

    let opener = BrowserOpener(scripting: scripting, desk: desk, ledger: ledger, heldBy: { _ in nil })
    XCTAssertThrowsError(try opener.open(
      BrowserOpener.Request(agent: "agent-a", url: "https://new.example/", newTab: true, window: 88),
      in: safari
    )) { error in
      guard let e = error as? ScreenError else { return XCTFail("expected ScreenError") }
      XCTAssertEqual(e.extra["reason"] as? String, "new_tab_unconfirmed")
    }
  }

  func testNewTabChromiumMatchesWindowByBounds() throws {
    let scripting = FakeScripting()
    let desk = FakeDesk()
    let ledger = WindowLedger()
    let frame = CGRect(x: 50, y: 60, width: 1100, height: 750)
    desk.list = [DeskWindow(id: 301, frame: frame)]
    scripting.windows = [(.text("win-abc"), frame)]
    scripting.tabCounts["t:win-abc"] = 1

    let opener = BrowserOpener(scripting: scripting, desk: desk, ledger: ledger, heldBy: { _ in nil })
    let opened = try opener.open(
      BrowserOpener.Request(agent: "agent-a", url: "https://example.com/item", newTab: true, window: 301),
      in: chrome
    )
    XCTAssertEqual(opened.window, 301)
    XCTAssertEqual(opened.tab?.index, 2)
    XCTAssertEqual(scripting.makeTabCalls[0].window, .text("win-abc"))
  }

  // MARK: - Fake AXSource for scoped `within`, `pageURL`, and `AXHeading` tests

  private final class FakeNode: Hashable {
    let id: Int
    let info: NodeInfo
    let url: String?
    var children: [FakeNode]
    init(_ id: Int, role: String, label: String = "", subrole: String = "", actions: [String] = [],
         frame: CGRect = CGRect(x: 0, y: 0, width: 100, height: 30), url: String? = nil, children: [FakeNode] = []) {
      self.id = id
      self.info = NodeInfo(role: role, subrole: subrole, label: label, actions: actions, frame: frame)
      self.url = url
      self.children = children
    }
    static func == (a: FakeNode, b: FakeNode) -> Bool { a.id == b.id }
    func hash(into h: inout Hasher) { h.combine(id) }
  }

  private struct FakeAX: AXSource {
    func info(_ e: FakeNode) -> NodeInfo { e.info }
    func children(_ e: FakeNode) -> [FakeNode] { e.children }
    func url(_ e: FakeNode) -> String? { e.url }
  }

  func testWithinScopesIdenticalProductCardButtonsWithoutCrossingCards() {
    // Two Amazon-like product cards under an unnamed results AXGroup.
    let fageLink = FakeNode(11, role: "AXLink", label: "Fage Total 2% Greek Yogurt", actions: ["AXPress"])
    let fageBtn = FakeNode(12, role: "AXButton", label: "Add to cart", actions: ["AXPress"])
    let card1 = FakeNode(10, role: "AXGroup", children: [
      FakeNode(101, role: "AXGroup", children: [fageLink]),
      FakeNode(102, role: "AXGroup", children: [fageBtn]),
    ])

    let chobaniLink = FakeNode(21, role: "AXLink", label: "Chobani Greek Yogurt", actions: ["AXPress"])
    let chobaniBtn = FakeNode(22, role: "AXButton", label: "Add to cart", actions: ["AXPress"])
    let card2 = FakeNode(20, role: "AXGroup", children: [
      FakeNode(201, role: "AXGroup", children: [chobaniLink]),
      FakeNode(202, role: "AXGroup", children: [chobaniBtn]),
    ])

    let outOfStockLink = FakeNode(31, role: "AXLink", label: "Siggi's Skyr Yogurt", actions: ["AXPress"])
    let card3 = FakeNode(30, role: "AXGroup", children: [
      FakeNode(301, role: "AXGroup", children: [outOfStockLink]),
      FakeNode(302, role: "AXStaticText", label: "Currently unavailable"),
    ])

    let results = FakeNode(3, role: "AXGroup", children: [card1, card2, card3])
    let web = FakeNode(2, role: "AXWebArea", label: "Amazon Search", url: "https://user:secret@www.amazon.com/s?k=yogurt", children: [results])
    let win = FakeNode(1, role: "AXWindow", label: "Amazon.com : yogurt", frame: CGRect(x: 0, y: 0, width: 1200, height: 900), children: [web])

    let refs = RefTable<FakeNode>()
    let source = FakeAX()
    let clip = CGRect(x: 0, y: 0, width: 1200, height: 900)

    // 1. Unique card match for Fage
    let fageRes = AXTree.render(
      root: win, source: source, clip: clip, maxBytes: 8192, maxDepth: 20,
      options: AXTree.Options(query: "Add to cart", role: "button", breadcrumbs: true, within: "Fage Total 2%")
    ) { e, i in refs.ref(for: e, window: 1, info: i) }
    XCTAssertEqual(fageRes.refs, 1)
    XCTAssertNotNil(fageRes.uniqueRef)
    XCTAssertTrue(fageRes.text.contains("AXButton \"Add to cart\""))
    XCTAssertEqual(fageRes.pageURL, "https://www.amazon.com/s?k=yogurt", "credentials stripped from AXWebArea URL")

    // Verify resolved ref points to fageBtn specifically
    let resolved = try? refs.resolve(fageRes.uniqueRef!, window: 1)
    XCTAssertEqual(resolved?.id, fageBtn.id)

    // 2. Out-of-stock card MUST NOT climb into results and steal Chobani's button!
    let oosRes = AXTree.render(
      root: win, source: source, clip: clip, maxBytes: 8192, maxDepth: 20,
      options: AXTree.Options(query: "Add to cart", role: "button", breadcrumbs: true, within: "Siggi's Skyr")
    ) { e, i in refs.ref(for: e, window: 1, info: i) }
    XCTAssertEqual(oosRes.refs, 0)
    XCTAssertNil(oosRes.uniqueRef)

    // 3. Broad scope matching two cards returns both candidates (ambiguous, no uniqueRef)
    let bothRes = AXTree.render(
      root: win, source: source, clip: clip, maxBytes: 8192, maxDepth: 20,
      options: AXTree.Options(query: "Add to cart", role: "button", breadcrumbs: true, within: "Greek Yogurt")
    ) { e, i in refs.ref(for: e, window: 1, info: i) }
    XCTAssertEqual(bothRes.refs, 2)
    XCTAssertNil(bothRes.uniqueRef)
  }

  func testWithinScopesDialogChoicesCleanly() {
    let zipText = FakeNode(11, role: "AXStaticText", label: "Enter a US zip code")
    let zipSubmit = FakeNode(12, role: "AXButton", label: "Submit", actions: ["AXPress"])
    let zipGroup = FakeNode(10, role: "AXGroup", children: [zipText, zipSubmit])

    let intlText = FakeNode(21, role: "AXStaticText", label: "Ship outside the US")
    let intlSubmit = FakeNode(22, role: "AXButton", label: "Submit", actions: ["AXPress"])
    let intlGroup = FakeNode(20, role: "AXGroup", children: [intlText, intlSubmit])

    let dialog = FakeNode(5, role: "AXDialog", label: "Choose your location", children: [zipGroup, intlGroup])
    let win = FakeNode(1, role: "AXWindow", label: "Amazon", frame: CGRect(x: 0, y: 0, width: 1200, height: 900), children: [dialog])

    let refs = RefTable<FakeNode>()
    let source = FakeAX()
    let clip = CGRect(x: 0, y: 0, width: 1200, height: 900)

    // Scoped to the zip code row -> unique Submit
    let zipRes = AXTree.render(
      root: win, source: source, clip: clip, maxBytes: 8192, maxDepth: 20,
      options: AXTree.Options(query: "Submit", role: "button", breadcrumbs: true, within: "Enter a US zip code")
    ) { e, i in refs.ref(for: e, window: 2, info: i) }
    XCTAssertEqual(zipRes.refs, 1)
    XCTAssertEqual(try? refs.resolve(zipRes.uniqueRef!, window: 2).id, zipSubmit.id)

    // Scoped to the dialog as a whole -> returns both Submit buttons (ambiguous, refuses to guess)
    let dlgRes = AXTree.render(
      root: win, source: source, clip: clip, maxBytes: 8192, maxDepth: 20,
      options: AXTree.Options(query: "Submit", role: "button", breadcrumbs: true, within: "Choose your location", withinRole: "dialog")
    ) { e, i in refs.ref(for: e, window: 2, info: i) }
    XCTAssertEqual(dlgRes.refs, 2)
    XCTAssertNil(dlgRes.uniqueRef)
  }

  func testHeadingInheritsChildTextLabel() {
    let (label, _) = AXTree.labelAndValue(
      role: "AXHeading",
      labels: [nil, nil, nil],
      value: nil,
      childText: { "Results for Greek Yogurt" },
      titleElement: { nil }
    )
    XCTAssertEqual(label, "Results for Greek Yogurt")
  }
}
