import ScreenCore
import XCTest
@testable import clara_screen

/// What the helper's live source makes of reads an app did not answer: `LiveReads`, through which `LiveAX` passes
/// an element's attributes, whether a row can open, and its children, and `AX.listsAnswer`. The elements here are
/// made-up names. That an app which hangs answers these reads with `cannotComplete` is not shown here: the live
/// rows are for that.
final class LiveReadsTests: XCTestCase {
  private let row = NodeInfo(role: "AXRow", label: "Sailing 1")
  private func came(_ info: NodeInfo) -> Result<NodeInfo, AX.ReadError> { .success(info) }
  private func failed(_ err: AX.ReadError) -> Result<NodeInfo, AX.ReadError> { .failure(err) }
  private let none = (elements: [String](), answered: false)

  // MARK: which reads leave their question open

  func testAttributeNamesThatDidNotComeAreNoAnswer() {
    XCTAssertNil(AX.listsAnswer(code: AXCode.cannotComplete, names: nil, "AXExpanded"))
    XCTAssertEqual(AX.listsAnswer(code: AXCode.success, names: ["AXRole", "AXExpanded"], "AXExpanded"), true)
    XCTAssertEqual(AX.listsAnswer(code: AXCode.success, names: ["AXRole"], "AXExpanded"), false)
    XCTAssertEqual(AX.listsAnswer(code: AXCode.success, names: nil, "AXExpanded"), false)
    // Any other error is an answer, and the answer is no.
    for code in [AXCode.failure, AXCode.invalidUIElement, AXCode.attributeUnsupported, AXCode.notImplemented, AXCode.apiDisabled] {
      XCTAssertEqual(AX.listsAnswer(code: code, names: nil, "AXExpanded"), false, "\(code)")
    }
  }

  func testOnlyAnAppThatDidNotAnswerLeavesAnElementsAttributesOpen() {
    XCTAssertTrue(LiveReads<String>.leftOpen(failed(.unresponsive)))
    XCTAssertFalse(LiveReads<String>.leftOpen(failed(.gone)))
    XCTAssertFalse(LiveReads<String>.leftOpen(failed(.denied)))
    XCTAssertFalse(LiveReads<String>.leftOpen(came(row)))
  }

  // MARK: what the walk gets, and what is counted

  func testAnElementWhoseAttributesDidNotComeHasNoneAndIsCounted() {
    let reads = LiveReads<String>()
    XCTAssertNil(reads.info("r1", failed(.unresponsive)))
    XCTAssertEqual(reads.unanswered, 1)
    // One that is gone has none either, and leaves nothing open.
    XCTAssertNil(reads.info("r2", failed(.gone)))
    XCTAssertEqual(reads.unanswered, 1)
    XCTAssertEqual(reads.info("r3", came(row))?.label, "Sailing 1")
    XCTAssertEqual(reads.unanswered, 1)
  }

  func testARowThatDidNotSayWhetherItCanOpenReadsAsOneThatCannotAndIsCounted() {
    let reads = LiveReads<String>()
    XCTAssertFalse(reads.canOpen("r1", lists: nil))
    XCTAssertEqual(reads.unanswered, 1)
    XCTAssertTrue(reads.canOpen("r2", lists: true))
    XCTAssertFalse(reads.canOpen("r3", lists: false))
    XCTAssertEqual(reads.unanswered, 1, "an answer, yes or no, leaves nothing open")
  }

  func testAPageTooBusyToSayWhetherItHasLoadedIsCounted() {
    let reads = LiveReads<String>()
    XCTAssertEqual(reads.isLoading("p", loaded: false, answered: true), true)
    XCTAssertEqual(reads.isLoading("p", loaded: true, answered: true), false)
    XCTAssertNil(reads.isLoading("p", loaded: nil, answered: true), "an app without the attribute says nothing")
    XCTAssertEqual(reads.unanswered, 0)
    XCTAssertNil(reads.isLoading("p", loaded: nil, answered: false))
    XCTAssertEqual(reads.unanswered, 1)
  }

  func testChildrenThatDidNotComeAreNoneAndAreCounted() {
    let reads = LiveReads<String>()
    XCTAssertEqual(reads.children("t", none), [])
    XCTAssertEqual(reads.unanswered, 1)
    XCTAssertEqual(reads.children("u", (elements: ["a", "b"], answered: true)), ["a", "b"])
    XCTAssertEqual(reads.unanswered, 1)
  }

  func testAnElementThatLeftSeveralReadsOpenCountsOnce() {
    // Its attributes, then its children: an app that hangs leaves both.
    let hung = LiveReads<String>()
    _ = hung.info("r1", failed(.unresponsive))
    _ = hung.children("r1", none)
    XCTAssertEqual(hung.unanswered, 1)
    // Whether it can open, asked twice, then its children.
    let reads = LiveReads<String>()
    _ = reads.info("r1", came(row))
    XCTAssertFalse(reads.canOpen("r1", lists: nil))
    XCTAssertFalse(reads.canOpen("r1", lists: nil))
    _ = reads.children("r1", none)
    XCTAssertEqual(reads.unanswered, 1)
    // Another element is another one.
    _ = reads.children("r2", none)
    XCTAssertEqual(reads.unanswered, 2)
  }

  /// A source is walked more than once in one read (a window's open surfaces are read before the window is), and
  /// each walk takes the difference of the count: silence in the first must not hide silence in the second.
  func testAnElementThatIsSilentAgainCountsAgain() {
    let reads = LiveReads<String>()
    _ = reads.info("s", failed(.unresponsive))
    XCTAssertEqual(reads.unanswered, 1)
    _ = reads.info("s", failed(.unresponsive))
    XCTAssertEqual(reads.unanswered, 2, "its attributes did not come the second time either")
    // Then they came, and its children did not: that is open once more.
    _ = reads.info("s", came(row))
    _ = reads.children("s", none)
    XCTAssertEqual(reads.unanswered, 3)
  }
}
