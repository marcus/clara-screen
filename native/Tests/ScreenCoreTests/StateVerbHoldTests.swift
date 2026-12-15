import XCTest
@testable import ScreenCore

/// A state verb can send more than one thing: a write and then a press, or up to five steps for a row that will
/// not open. Each step waits for the app's answer and then up to half a second for the state to show. Before
/// every step after the first, the act asks again what it asked before the first.
final class StateVerbHoldTests: XCTestCase {
  var mac: FakeMac!
  var runner: Runner<FakeMac>!
  var leases: LeaseTable!
  let t0 = Date(timeIntervalSince1970: 2_000_000)
  var clock = Date(timeIntervalSince1970: 2_000_000)

  override func setUp() {
    mac = FakeMac()
    mac.windows[7] = WindowInfo(id: 7, pid: 200, bundle: "com.example.target", app: "Target", frame: CGRect(x: 100, y: 100, width: 600, height: 400))
    let f = CGRect(x: 150, y: 150, width: 60, height: 30)
    mac.nodes["box"] = NodeInfo(role: "AXCheckBox", label: "Wrap", value: "0", actions: ["AXPress"], frame: f)
    mac.nodes["deck"] = NodeInfo(role: "AXRow", label: "Deck plans", actions: ["AXExpand", "AXCollapse", "AXPress"], frame: f)
    mac.nodes["tri"] = NodeInfo(role: "AXDisclosureTriangle", actions: ["AXPress"], frame: f)
    mac.nodes["table"] = NodeInfo(role: "AXTable", frame: f)
    mac.nodes["row"] = NodeInfo(role: "AXRow", frame: f)
    mac.nodes["cell"] = NodeInfo(role: "AXCell", label: "Cabin 4", actions: ["AXPress"], frame: f)
    mac.parents = ["tri": "deck", "cell": "row", "row": "table"]
    leases = LeaseTable()
    runner = Runner(platform: mac, leases: leases, refs: RefTable<String>())
    clock = t0
    runner.now = { [unowned self] in self.clock }
    runner.spawn = { _ in }
    try! leases.set(Lease(id: "L", agent: Agent(name: "clara", colour: "#0a0"), window: 7, expires: t0.addingTimeInterval(60)))
  }

  private func verb(_ e: String, _ name: String) throws -> JSON {
    var a = ActRequest(op: .action, window: 7); a.lease = "L"; a.action = name
    runner.refs.observe(7, size: mac.windows[7]!.frame.size)
    a.target = .ref(runner.refs.ref(for: e, window: 7))
    return try sentChecked(runner, mac, a)
  }
  private func error(_ f: () throws -> Any) -> ScreenError? {
    do { _ = try f(); return nil } catch { return error as? ScreenError }
  }
  /// What the app was sent, in order: the writes, the actions and the selection asked of a parent.
  private var sent: [String] {
    mac.log.filter { $0.hasPrefix("attr ") || $0.hasPrefix("perform ") || $0.hasPrefix("select-child ") }
  }

  /// A chain whose every step the app takes and does not show, so each step is followed by the looks for its
  /// state and then by the next. `steps` is what goes out, in order, where nothing comes between.
  private struct Chain {
    let verb: String, element: String, steps: [String]
    let app: (FakeMac) -> Void
  }
  private let chains: [Chain] = [
    // A box of a page: the browser takes the value written to it and does nothing with it, so the press is the act.
    Chain(verb: "check", element: "box", steps: ["attr box AXValue=int(1)", "perform box AXPress"]) {
      $0.values["box"] = "0"; $0.ignoredAttrs = ["AXValue"]
    },
    Chain(verb: "uncheck", element: "box", steps: ["attr box AXValue=int(0)", "perform box AXPress"]) {
      $0.values["box"] = "1"; $0.ignoredAttrs = ["AXValue"]
    },
    // A row that will not open: its own action, the two attributes, its press, and the press of its triangle.
    Chain(verb: "expand", element: "deck",
          steps: ["perform deck AXExpand", "attr deck AXDisclosing=bool(true)", "attr deck AXExpanded=bool(true)", "perform deck AXPress", "perform tri AXPress"]) {
      $0.states["deck"] = AXState(expanded: false); $0.ignoredAttrs = ["AXDisclosing", "AXExpanded"]
    },
    Chain(verb: "collapse", element: "deck",
          steps: ["perform deck AXCollapse", "attr deck AXDisclosing=bool(false)", "attr deck AXExpanded=bool(false)", "perform deck AXPress", "perform tri AXPress"]) {
      $0.states["deck"] = AXState(expanded: true); $0.ignoredAttrs = ["AXDisclosing", "AXExpanded"]
    },
    // A cell in a row: the row's selection, its own, the selection asked of its parent, and its press.
    Chain(verb: "select", element: "cell",
          steps: ["attr row AXSelected=bool(true)", "attr cell AXSelected=bool(true)", "select-child cell in row", "perform cell AXPress"]) {
      $0.states["row"] = AXState(selected: false); $0.states["cell"] = AXState(selected: false)
      $0.ignoredAttrs = ["AXSelected"]; $0.selectChildResult = .stillRunning
    },
  ]

  /// What can come between two steps of one act, with the refusal that is its own: the person stops screen control,
  /// uses the window themselves or locks the screen, or the lease runs out.
  private let interruptions: [(what: String, code: ErrorCode)] = [
    ("a stop", .stopped), ("the person's own key", .userActive), ("the lock", .locked), ("the end of the lease", .notLeased),
  ]
  private func interrupt(_ what: String) {
    switch what {
    case "a stop": _ = leases.stop(now: t0.addingTimeInterval(1))
    case "the person's own key": _ = leases.noteUserInput(window: 7, now: t0.addingTimeInterval(1), kind: "key")
    case "the lock": mac.locked = true
    default: clock = t0.addingTimeInterval(61)
    }
  }
  private func earlierStep(of verb: String) -> String {
    ". An earlier step of \(verb) was sent before that and the state did not show it, so read the element before sending \(verb) again"
  }

  /// What the tests below cut. With nothing in between, each verb sends its whole chain, and the app shows none of it.
  func testEachVerbSendsEveryStepOfItsChainWhereTheAppShowsNothing() throws {
    for chain in chains {
      setUp(); chain.app(mac)
      let r = try verb(chain.element, chain.verb)
      XCTAssertEqual(sent, chain.steps, chain.verb)
      XCTAssertEqual(r["effect"] as? String, "no_effect", chain.verb)
      XCTAssertEqual(r["input_sent"] as? Bool, true, chain.verb)
    }
  }

  /// Between any two steps of a verb the app has answered one and the act has looked for its state, which takes
  /// up to half a second each time. What comes in that time holds every step that is left: the press after a write
  /// a page ignored, each further step of a row that will not open, each further way of selecting. The refusal is
  /// the one of what came. It says that an earlier step was sent and did not show, it names no state, and it is not
  /// one to send again as it stands: the element is read first.
  func testWhatComesBetweenTwoStepsOfAVerbHoldsTheRestOfItsChain() {
    for chain in chains {
      for gone in 1..<chain.steps.count {
        for (what, code) in interruptions {
          setUp(); chain.app(mac)
          let label = "\(chain.verb), after \(gone) of \(chain.steps.count), \(what)"
          var came = false
          mac.onPause = { [unowned self] in
            guard !came, self.sent.count == gone else { return }
            came = true; self.interrupt(what)
          }
          let e = error { try self.verb(chain.element, chain.verb) }
          XCTAssertEqual(e?.code, code, label)
          XCTAssertEqual(e?.detail.hasSuffix(earlierStep(of: chain.verb)), true, "\(label): \(e?.detail ?? "no refusal")")
          XCTAssertEqual(e?.extra["input_sent"] as? Bool, true, label)
          XCTAssertEqual(e?.retryable, false, label)
          for key in ["checked", "expanded", "selected", "effect", "already"] { XCTAssertNil(e?.extra[key], "\(label): \(key)") }
          XCTAssertEqual(sent, Array(chain.steps.prefix(gone)), label)
        }
      }
    }
  }

  /// Where the app refused every earlier step outright, nothing went. What comes then still holds the next step,
  /// and the refusal is the one the same call gets before it sends anything: nothing is added to it, it says that
  /// no input was sent, and it may be sent again where that one may.
  func testWhatComesAfterAStepTheAppRefusedOutrightHoldsTheNextWithTheRefusalOfAFirstStep() {
    for (what, code) in interruptions {
      setUp(); chains[2].app(mac)
      // A row whose own action the app does not take: what comes, comes while the app answers that.
      mac.performResults["AXExpand"] = .unsupported("AXError -25205")
      mac.onPerform = { [unowned self] _ in self.mac.onPerform = nil; self.interrupt(what) }
      let held = error { try self.verb("deck", "expand") }
      XCTAssertEqual(held?.code, code, what)
      XCTAssertEqual(held?.extra["input_sent"] as? Bool, false, what)
      XCTAssertEqual(held?.retryable, true, what)
      XCTAssertEqual(sent, ["perform deck AXExpand"], what)
      // The same call, sent now, is refused before anything is sent.
      mac.log = []
      let again = error { try self.verb("deck", "expand") }
      XCTAssertEqual(sent, [], what)
      XCTAssertEqual(again?.code, code, what)
      XCTAssertEqual(held?.detail, again?.detail, what)
      XCTAssertEqual(held?.retryable, again?.retryable, what)
    }
  }

  /// One act answers one way. What holds a later step is asked as it is asked before the first, with its reasons
  /// in the same order: where two things come at once, the refusal is the same one whether they come before the
  /// first step (here, while the cursor travels to the element) or between two steps.
  func testTwoThingsAtOnceAreAnsweredBetweenTwoStepsAsTheyAreBeforeTheFirst() {
    let chain = chains[0]
    for (i, first) in interruptions.enumerated() {
      for second in interruptions[(i + 1)...] {
        let label = "\(first.what) and \(second.what)"
        var came = false
        setUp(); chain.app(mac)
        mac.elapse = { [unowned self] _ in
          guard !came else { return }
          came = true; self.interrupt(first.what); self.interrupt(second.what)
        }
        let before = error { try self.verb(chain.element, chain.verb) }
        XCTAssertNotNil(before, label)
        XCTAssertEqual(sent, [], label)

        came = false
        setUp(); chain.app(mac)
        mac.onPause = { [unowned self] in
          guard !came, self.sent.count == 1 else { return }
          came = true; self.interrupt(first.what); self.interrupt(second.what)
        }
        let between = error { try self.verb(chain.element, chain.verb) }
        XCTAssertEqual(between?.code, before?.code, label)
        XCTAssertEqual(between?.detail, (before?.detail ?? "no refusal") + earlierStep(of: chain.verb), label)
        XCTAssertEqual(sent, [chain.steps[0]], label)
      }
    }
  }
}
