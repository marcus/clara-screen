import CoreGraphics
import XCTest
@testable import ScreenCore

/// The decisions of a click on a ref inside web content: which ways, in which order, and when to stop.
final class ClickLadderTests: XCTestCase {
  typealias F = ClickLadder.Facts
  typealias Rung = ClickLadder.Rung
  typealias R = ClickLadder.RungResult

  /// Walks `rungs` with a result per rung (delivered and not judged unless given), and says which were sent.
  private func walk(_ rungs: [Rung], _ results: [Rung: R] = [:]) -> (sent: [Rung], out: ClickLadder.Outcome) {
    var sent: [Rung] = []
    let out = ClickLadder.walk(rungs) { rung in sent.append(rung); return results[rung] ?? .delivered(.unjudged) }
    return (sent, out)
  }

  // MARK: the plan

  func testAccessibilityComesFirstAndThePointerLast() {
    XCTAssertEqual(ClickLadder.plan(F(pressable: true, keyed: true)), [.press, .focusKey, .pointer])
    XCTAssertEqual(ClickLadder.plan(F(pressable: true, keyed: false)), [.press, .pointer])
    XCTAssertEqual(ClickLadder.plan(F(pressable: false, keyed: true)), [.focusKey, .pointer])
    XCTAssertEqual(ClickLadder.plan(F(pressable: false, keyed: false)), [.pointer], "nothing to press and no key: a pointer event, as before")
  }

  func testMethodAxNeverSendsAPointerEventAndMethodEventSendsNothingElse() {
    XCTAssertEqual(ClickLadder.plan(F(method: .ax, pressable: true, keyed: true)), [.press, .focusKey])
    XCTAssertEqual(ClickLadder.plan(F(method: .ax, pressable: true)), [.press])
    XCTAssertEqual(ClickLadder.plan(F(method: .ax)), [], "nothing accessibility can do: the caller is told")
    XCTAssertEqual(ClickLadder.plan(F(method: .event, pressable: true, keyed: true)), [.pointer])
  }

  func testTheLadderNeverTakesTheForegroundItself() {
    XCTAssertEqual(ClickLadder.plan(F(method: .foreground, pressable: true, keyed: true)), [])
    XCTAssertEqual(Rung.allCases.map(\.rawValue), ["ax", "ax_focus_key", "event"])
  }

  // MARK: the walk

  private let nothing = R.delivered(.nothing)

  func testStopsAtTheFirstRungThatOpensTheControl() {
    let (sent, out) = walk([.press, .focusKey, .pointer], [.press: nothing, .focusKey: .delivered(.opened)])
    XCTAssertEqual(sent, [.press, .focusKey])
    XCTAssertEqual(out.end, .delivered(.focusKey, .opened))
    XCTAssertEqual(out.earlier, [ClickLadder.Tried(.press, nothing)])
    XCTAssertFalse(out.pointerIsFallback)
  }

  func testADeliveredPressIsNotRepeatedAnotherWay() {
    // A button's press went through and nothing says what it did: pressing again could do it twice.
    let (sent, out) = walk([.press, .focusKey, .pointer])
    XCTAssertEqual(sent, [.press])
    XCTAssertEqual(out.end, .delivered(.press, .unjudged))
    XCTAssertTrue(out.earlier.isEmpty, "the first rung answered: the reply has nothing to add")
  }

  func testAnythingSeenToChangeEndsTheLadderWhileTheControlStillReadsClosed() {
    // "Still reads closed" does not say that the press did nothing: a page can toggle and leave the attribute stale,
    // answer late, or put a ticket in a basket.
    for seen in [ClickLadder.Seen.changed([.pixels]), .changed([.focus, .windows]), .focused, .unread] {
      let (sent, out) = walk([.press, .focusKey, .pointer], [.press: .delivered(seen)])
      XCTAssertEqual(sent, [.press], "\(seen)")
      XCTAssertEqual(out.end, .delivered(.press, seen))
      XCTAssertTrue(out.earlier.isEmpty)
    }
  }

  func testOnlyARungThatChangedNothingAtAllIsFollowedByAnotherAndThenByOneAtMost() {
    // In front: a press, then focus plus the key. A pointer event would be a third activation.
    let front = walk([.press, .focusKey, .pointer], [.press: nothing, .focusKey: nothing, .pointer: .delivered(.opened)])
    XCTAssertEqual(front.sent, [.press, .focusKey])
    XCTAssertEqual(front.out.end, .stillClosed(.focusKey))
    XCTAssertEqual(front.out.tried.map(\.result.word), ["no_change", "no_change"])
    // In the background no key is sent, so the one further way is the pointer event.
    let back = walk([.press, .focusKey, .pointer], [.press: nothing, .focusKey: .skipped(.notInFront), .pointer: .delivered(.opened)])
    XCTAssertEqual(back.sent, [.press, .focusKey, .pointer])
    XCTAssertEqual(back.out.end, .delivered(.pointer, .opened))
    XCTAssertEqual(back.out.earlier.map(\.result.word), ["no_change", "not_in_front"])
    XCTAssertTrue(back.out.pointerIsFallback)
    XCTAssertEqual(ClickLadder.deliveries, 2)
  }

  func testARungThatCannotBeSentOrIsRefusedOutrightIsPassedOverAndIsNoDelivery() {
    let (sent, out) = walk([.press, .focusKey, .pointer], [.press: .refused, .focusKey: .skipped(.focusElsewhere)])
    XCTAssertEqual(sent, [.press, .focusKey, .pointer])
    XCTAssertEqual(out.end, .delivered(.pointer, .unjudged))
    XCTAssertEqual(out.earlier.map(\.result.word), ["refused", "focus_elsewhere"])
    // A press the app refused outright was certainly not taken: two ways may still be delivered after it.
    let after = walk([.press, .focusKey, .pointer], [.press: .refused, .focusKey: nothing, .pointer: nothing])
    XCTAssertEqual(after.sent, [.press, .focusKey, .pointer])
    XCTAssertEqual(after.out.end, .stillClosed(.pointer))
  }

  func testARungThatMayHaveActedEndsTheLadder() {
    let first = walk([.press, .focusKey, .pointer], [.press: .uncertain])
    XCTAssertEqual(first.sent, [.press], "never a second press for one request")
    XCTAssertEqual(first.out.end, .uncertain(.press))
    XCTAssertTrue(first.out.earlier.isEmpty)
    let later = walk([.press, .focusKey, .pointer], [.press: nothing, .focusKey: .uncertain])
    XCTAssertEqual(later.sent, [.press, .focusKey])
    XCTAssertEqual(later.out.end, .uncertain(.focusKey))
    XCTAssertEqual(later.out.earlier.map(\.rung), [.press])
  }

  func testALadderThatRunsOutSaysTheControlIsStillClosed() {
    let (sent, out) = walk([.press, .focusKey, .pointer], [.press: nothing, .focusKey: .skipped(.notInFront), .pointer: nothing])
    XCTAssertEqual(sent, [.press, .focusKey, .pointer])
    XCTAssertEqual(out.end, .stillClosed(.pointer))
    XCTAssertEqual(out.earlier, out.tried, "no rung answered, so every one is named")
    // The last rungs could not be sent: the one that was delivered still decides.
    let partly = walk([.press, .focusKey, .pointer], [.press: nothing, .focusKey: .skipped(.notKeyWindow), .pointer: .skipped(.covered)])
    XCTAssertEqual(partly.out.end, .stillClosed(.press))
    XCTAssertEqual(partly.out.tried.map(\.result.word), ["no_change", "not_key_window", "covered"])
  }

  func testAClickNothingCouldSendIsNotADeliveredOne() {
    let (sent, out) = walk([.press, .focusKey], [.press: .refused, .focusKey: .skipped(.notInFront)])
    XCTAssertEqual(sent, [.press, .focusKey])
    XCTAssertEqual(out.end, .nothingSent)
    XCTAssertEqual(out.earlier.count, 2)
    XCTAssertEqual(walk([]).out.end, .nothingSent)
  }

  func testAFailureWhileSendingIsTheClicksFailure() {
    var sent = 0
    XCTAssertThrowsError(try ClickLadder.walk([.press, .pointer]) { _ in sent += 1; throw ScreenError(.userActive) }) {
      XCTAssertEqual(($0 as? ScreenError)?.code, .userActive)
    }
    XCTAssertEqual(sent, 1)
  }

  func testEachRungTriedSaysWhatCameOfItAndWhetherItWasDelivered() {
    func said(_ rung: Rung, _ result: R) -> [String] {
      let j = ClickLadder.Tried(rung, result).json
      return [j["method"] as? String ?? "?", j["result"] as? String ?? "?", (j["delivered"] as? Bool).map { "\($0)" } ?? "not said"]
    }
    XCTAssertEqual(said(.press, nothing), ["ax", "no_change", "true"], "delivered, and nothing was seen to change")
    XCTAssertEqual(said(.focusKey, .skipped(.notInFront)), ["ax_focus_key", "not_in_front", "false"])
    XCTAssertEqual(said(.focusKey, .skipped(.secureFocus)), ["ax_focus_key", "secure_focus", "false"])
    XCTAssertEqual(said(.pointer, .skipped(.covered)), ["event", "covered", "false"])
    XCTAssertEqual(said(.press, .refused), ["ax", "refused", "false"])
    XCTAssertEqual(said(.press, .uncertain), ["ax", "uncertain", "not said"], "it may have happened")
    XCTAssertEqual(said(.press, .delivered(.opened)), ["ax", "opened", "true"])
    for seen in [ClickLadder.Seen.unjudged, .changed([.windows]), .focused, .unread] {
      XCTAssertEqual(said(.pointer, .delivered(seen)), ["event", "delivered", "true"], "\(seen): it took, or may have")
    }
  }

  // MARK: what a watched control shows

  func testAControlThatOpensOrNoLongerSaysEndsTheWatch() {
    XCTAssertEqual(ClickLadder.look(expanded: true, changed: [], picture: nil, last: false), .opened)
    XCTAssertEqual(ClickLadder.look(expanded: true, changed: [.focus], picture: .near, last: true), .opened)
    XCTAssertEqual(ClickLadder.look(expanded: nil, changed: [], picture: nil, last: false), .unjudged,
                   "gone or replaced: not known to be closed, so nothing more is sent")
  }

  func testAnythingElseThatChangedEndsTheWatchAndIsNamed() {
    XCTAssertEqual(ClickLadder.signs(state: true, focus: true, windows: true), [.state, .focus, .windows])
    XCTAssertEqual(ClickLadder.signs(state: false, focus: false, windows: false), [])
    // A window above the app layer that came or went: the menu of this window, or some other pop-up or panel.
    XCTAssertEqual(ClickLadder.signs(state: false, focus: false, windows: false, above: .menu), [.menu])
    XCTAssertEqual(ClickLadder.signs(state: true, focus: false, windows: true, above: .chrome), [.state, .windows, .chrome])
    XCTAssertEqual(ClickLadder.look(expanded: false, changed: [.menu], picture: nil, last: false), .changed([.menu]))
    XCTAssertEqual(ClickLadder.look(expanded: false, changed: [.windows], picture: nil, last: false), .changed([.windows]))
    XCTAssertEqual(ClickLadder.look(expanded: false, changed: [], picture: .near, last: false), .changed([.pixels]))
    // The basket's count is somewhere else in the window.
    XCTAssertEqual(ClickLadder.look(expanded: false, changed: [], picture: .window, last: false), .changed([.windowPixels]))
    XCTAssertEqual(ClickLadder.look(expanded: false, changed: [.state], picture: .window, last: true), .changed([.state, .windowPixels]))
  }

  func testOnlyTheLastLookCanSayThatNothingChangedAndOnlyWithAPictureThatReadsTheSame() {
    XCTAssertNil(ClickLadder.look(expanded: false, changed: [], picture: nil, last: false), "look again")
    XCTAssertNil(ClickLadder.look(expanded: false, changed: [], picture: .same, last: false), "a page can answer late")
    XCTAssertNil(ClickLadder.look(expanded: false, changed: [], picture: .unreadable, last: false), "it may still open")
    XCTAssertEqual(ClickLadder.look(expanded: false, changed: [], picture: .same, last: true), .nothing)
    // What cannot be read is not known to be the same.
    XCTAssertEqual(ClickLadder.look(expanded: false, changed: [], picture: .unreadable, last: true), .unread)
    XCTAssertEqual(ClickLadder.look(expanded: false, changed: [], picture: nil, last: true), .unread)
  }

  func testAControlThatOnlyTookTheFocusIsWatchedToTheEndAndIsNeverNothing() {
    // The focus arrives before the page has answered, so it does not end the watch. It still rules out "nothing".
    XCTAssertNil(ClickLadder.look(expanded: false, changed: [.focus], onControl: true, picture: nil, last: false))
    XCTAssertNil(ClickLadder.look(expanded: false, changed: [.focus], onControl: true, picture: .same, last: false))
    XCTAssertEqual(ClickLadder.look(expanded: false, changed: [.focus], onControl: true, picture: .same, last: true), .focused)
    XCTAssertEqual(ClickLadder.look(expanded: false, changed: [.focus], onControl: true, picture: .unreadable, last: true), .focused)
    XCTAssertEqual(ClickLadder.look(expanded: true, changed: [.focus], onControl: true, picture: nil, last: false), .opened)
    // Anything besides ends it at once, and focus that went anywhere else does too.
    XCTAssertEqual(ClickLadder.look(expanded: false, changed: [.focus], onControl: true, picture: .near, last: false), .changed([.focus, .pixels]))
    XCTAssertEqual(ClickLadder.look(expanded: false, changed: [.focus], onControl: false, picture: nil, last: false), .changed([.focus]))
  }

  func testTheWatchOutlastsAPageThatAnswersLateAndTakesItsPictureEveryFourthLook() {
    XCTAssertGreaterThanOrEqual(Double(ClickLadder.looks) * ClickLadder.lookGap, 1.0, "a page that answers after 0.7 s is still watched")
    XCTAssertEqual((1...ClickLadder.looks).filter(ClickLadder.takesPicture), [4, 8, 12, 16, 20])
    XCTAssertTrue(ClickLadder.takesPicture(look: ClickLadder.looks), "the last look always takes one")
  }

  func testAWatchThatMaySendMoreNeedsTheWholePictureToReadTheSame() {
    let still = [UInt8](repeating: 10, count: 64), painted = [UInt8](repeating: 200, count: 64)
    // A window that changed size between two captures is compared around the point only, and that says nothing of
    // the rest. For a verdict that is enough. For a watch that may send more, "the same" needs the whole of it.
    let wider = [UInt8](repeating: 10, count: 80)
    XCTAssertEqual(Effect.picture(before: (still, still), after: (wider, still)), .same)
    XCTAssertEqual(Effect.picture(before: (still, still), after: (wider, still), whole: true), .unreadable)
    XCTAssertEqual(Effect.picture(before: (still, still), after: (still, []), whole: true), .unreadable)
    XCTAssertEqual(Effect.picture(before: (still, still), after: (still, still), whole: true), .same)
    XCTAssertEqual(Effect.picture(before: (still, still), after: (wider, painted), whole: true), .near, "a change that was seen is one")
    XCTAssertEqual(Effect.picture(before: (still, still), after: (painted, []), whole: true), .window)
  }

  // MARK: which key a control takes

  func testTheActivationKeyIsNeverReturnExceptOnALink() {
    XCTAssertEqual(ClickLadder.activationKey(role: "AXLink"), "return")
    XCTAssertEqual(ClickLadder.activationKey(role: "AXComboBox"), "down")
    for role in ["AXPopUpButton", "AXMenuButton", "AXButton", "AXCheckBox", "AXRadioButton", "AXSwitch", "AXDisclosureTriangle"] {
      XCTAssertEqual(ClickLadder.activationKey(role: role), "space", role)
    }
    XCTAssertEqual(ClickLadder.activationKey(role: "AXGroup", subrole: "AXSwitch"), "space")
    XCTAssertEqual(ClickLadder.activationKey(role: "AXGroup", subrole: "AXToggle"), "space")
  }

  func testNoKeyWhereOneWouldTypeOrScroll() {
    for role in ["AXTextField", "AXTextArea", "AXSearchField", "AXSecureTextField"] {
      XCTAssertNil(ClickLadder.activationKey(role: role), "\(role): Space would type")
    }
    for role in ["AXStaticText", "AXImage", "AXGroup", "AXCell", "AXRow", "AXList", "AXWebArea", "AXUnknown"] {
      XCTAssertNil(ClickLadder.activationKey(role: role), "\(role): Space would scroll the page")
    }
  }

  func testAPlaceToTypeTakesNoKey() {
    // A search field lists AXExpanded for its suggestions, and a click on it is for typing.
    XCTAssertTrue(ClickLadder.isField(role: "AXTextField", listsSelection: false))
    XCTAssertTrue(ClickLadder.isField(role: "AXGroup", subrole: "AXSearchField", listsSelection: false))
    // A combo box that takes text has a text selection of its own. One that only offers a list has none.
    XCTAssertTrue(ClickLadder.isField(role: "AXComboBox", listsSelection: true))
    XCTAssertFalse(ClickLadder.isField(role: "AXComboBox", listsSelection: false))
    XCTAssertFalse(ClickLadder.isField(role: "AXPopUpButton", listsSelection: true), "only a combo box is asked")
    // A combo box around its text field is a place to type too. Nothing else is, whatever is inside it.
    XCTAssertTrue(ClickLadder.takesCaret(role: "AXComboBox", listsSelection: false, holdsField: true))
    XCTAssertFalse(ClickLadder.takesCaret(role: "AXComboBox", listsSelection: false, holdsField: false))
    XCTAssertFalse(ClickLadder.takesCaret(role: "AXButton", listsSelection: true, holdsField: true))
    XCTAssertEqual(ClickLadder.activationKey(role: "AXComboBox"), "down")
    XCTAssertNil(ClickLadder.activationKey(role: "AXComboBox", takesCaret: true), "Down would move the choice")
  }

  func testStillClosedIsAMissOnlyWhereOpeningIsWhatAClickDoes() {
    for role in ["AXButton", "AXPopUpButton", "AXMenuButton", "AXDisclosureTriangle", "AXComboBox"] {
      XCTAssertTrue(ClickLadder.opens(role: role, expanded: false, takesCaret: false, listsExpanded: true), role)
    }
    // A tree item or a row says whether it is open, and a click selects it. A link is followed.
    for role in ["AXRow", "AXCell", "AXLink", "AXMenuItem", "AXRadioButton", "AXCheckBox", "AXGroup", "AXTextField"] {
      XCTAssertFalse(ClickLadder.opens(role: role, expanded: false, takesCaret: false, listsExpanded: true), role)
    }
    XCTAssertFalse(ClickLadder.opens(role: "AXComboBox", expanded: false, takesCaret: true, listsExpanded: true), "a place to type")
    XCTAssertFalse(ClickLadder.opens(role: "AXButton", expanded: false, takesCaret: false, listsExpanded: false), "a page answers not expanded for anything")
    XCTAssertFalse(ClickLadder.opens(role: "AXButton", expanded: true, takesCaret: false, listsExpanded: true), "open already: the click closes it")
    XCTAssertFalse(ClickLadder.opens(role: "AXButton", expanded: nil, takesCaret: false, listsExpanded: true))
  }

  // MARK: the pressable element above a ref

  private let text = CGRect(x: 200, y: 300, width: 80, height: 16)
  private func node(_ role: String, _ frame: CGRect?, press: Bool = true, enabled: Bool = true, subrole: String = "") -> NodeInfo {
    NodeInfo(role: role, subrole: subrole, actions: press ? ["AXPress"] : [], frame: frame, enabled: enabled)
  }

  func testATextInsideALinkOrAnIconInsideAButtonIsPartOfIt() {
    let link = node("AXLink", CGRect(x: 196, y: 298, width: 120, height: 20))
    XCTAssertEqual(ClickLadder.pressableAncestor(of: text, above: [link]), 0)
    let span = node("AXGroup", CGRect(x: 198, y: 299, width: 84, height: 18), press: false)
    let button = node("AXButton", CGRect(x: 160, y: 290, width: 200, height: 36))
    XCTAssertEqual(ClickLadder.pressableAncestor(of: text, above: [span, button]), 1, "the nearest one that offers a press")
    let tab = node("AXGroup", CGRect(x: 100, y: 290, width: 400, height: 36), subrole: "AXTabButton")
    XCTAssertEqual(ClickLadder.pressableAncestor(of: text, above: [tab]), 0, "a control by its subrole")
  }

  func testNeverThePageAndNeverFarAbove() {
    let group = node("AXGroup", CGRect(x: 0, y: 0, width: 900, height: 900), press: false)
    let page = node("AXWebArea", CGRect(x: 0, y: 0, width: 900, height: 900))
    let link = node("AXLink", CGRect(x: 196, y: 298, width: 120, height: 20))
    XCTAssertNil(ClickLadder.pressableAncestor(of: text, above: [group, page]))
    XCTAssertNil(ClickLadder.pressableAncestor(of: text, above: [page, link]), "nothing beyond the page")
    XCTAssertNil(ClickLadder.pressableAncestor(of: text, above: [node("AXScrollArea", page.frame), link]))
    XCTAssertNil(ClickLadder.pressableAncestor(of: text, above: [group, group, group, group, link]), "four levels and no more")
    XCTAssertEqual(ClickLadder.pressableAncestor(of: text, above: [group, group, group, link]), 3)
  }

  func testItMustCoverTheRefAndTheRefMustHaveAPlace() {
    let elsewhere = node("AXLink", CGRect(x: 500, y: 300, width: 120, height: 20))
    XCTAssertNil(ClickLadder.pressableAncestor(of: text, above: [elsewhere]))
    XCTAssertNil(ClickLadder.pressableAncestor(of: nil, above: [node("AXLink", CGRect(x: 196, y: 298, width: 120, height: 20))]))
    XCTAssertNil(ClickLadder.pressableAncestor(of: text, above: [node("AXLink", nil)]))
  }

  func testAContainerIsPressedAtItsOwnMiddleSoOnlyATightOneStandsForTheRef() {
    // A plain element with a click handler around its own text: its middle is in the text.
    let tight = node("AXGroup", CGRect(x: 190, y: 294, width: 100, height: 28))
    XCTAssertEqual(ClickLadder.pressableAncestor(of: text, above: [tight]), 0)
    // A list with one handler for all its rows: a press on it would land on the row at its middle.
    let list = node("AXList", CGRect(x: 100, y: 280, width: 400, height: 600))
    XCTAssertNil(ClickLadder.pressableAncestor(of: text, above: [list]))
    let row = node("AXRow", CGRect(x: 100, y: 296, width: 700, height: 24))
    XCTAssertNil(ClickLadder.pressableAncestor(of: text, above: [row]), "the row's middle is in another cell")
    // A control further up still counts.
    XCTAssertEqual(ClickLadder.pressableAncestor(of: text, above: [list, node("AXLink", list.frame)]), 1)
  }

  func testNothingAboveADisabledControlIsPressedInItsPlace() {
    let off = node("AXButton", CGRect(x: 160, y: 290, width: 200, height: 36), enabled: false)
    let card = node("AXLink", CGRect(x: 100, y: 200, width: 400, height: 300))
    XCTAssertNil(ClickLadder.pressableAncestor(of: text, above: [off, card]))
  }

  // MARK: a click by point on a canvas

  func testAPointOnAPagesCanvasIsNeverAPress() {
    // A page draws its seating plan on a canvas: one image, and the point says which seat.
    let plan = NodeInfo(role: "AXImage", label: "Seating plan", actions: ["AXPress"])
    let canvas: (Int) -> Bool = { $0 == 0 }
    XCTAssertNil(AXTree.pick([(plan, false, false)], right: false, canvas: canvas), "a press carries no coordinates")
    let group = NodeInfo(role: "AXGroup", actions: ["AXPress"])
    XCTAssertNil(AXTree.pick([(plan, false, false), (group, false, false)], right: false, canvas: canvas))
    // An image inside a link is the link.
    let link = NodeInfo(role: "AXLink", label: "Deck plan", actions: ["AXPress"])
    XCTAssertEqual(AXTree.pick([(plan, false, false), (link, false, false)], right: false, canvas: canvas)?.index, 1)
    XCTAssertEqual(AXTree.pick([(plan, false, false), (link, false, false)], right: false, canvas: canvas)?.how, .press)
    // An image that is no canvas is a control, pressed as before.
    XCTAssertEqual(AXTree.pick([(plan, false, false)], right: false)?.how, .press)
  }

  func testOnlyAnImageOfAPageThatNamesNoSourceIsACanvas() {
    XCTAssertTrue(AXTree.isCanvas(role: "AXImage", inPage: true, listsURL: false), "drawn by the page")
    XCTAssertFalse(AXTree.isCanvas(role: "AXImage", inPage: true, listsURL: true), "a picture with a click handler keeps its press")
    XCTAssertFalse(AXTree.isCanvas(role: "AXImage", inPage: false, listsURL: false), "an app's own image")
    XCTAssertFalse(AXTree.isCanvas(role: "AXButton", inPage: true, listsURL: false))
    XCTAssertFalse(AXTree.isCanvas(role: "AXGroup", inPage: true, listsURL: false), "a canvas with fallback content is a group")
    // Nothing is asked of an element that is no image.
    var asked = 0
    func ask(_ answer: Bool) -> Bool { asked += 1; return answer }
    XCTAssertFalse(AXTree.isCanvas(role: "AXLink", inPage: ask(true), listsURL: ask(false)))
    XCTAssertEqual(asked, 0)
  }
}

/// The ladder as the runner walks it, on a page in memory: a ferry timetable with a fare link, a port picker, a
/// Book button and a return-trip checkbox. The browser is in the background unless a test brings it forward.
final class ClickLadderRunnerTests: XCTestCase {
  var mac: FakeMac!
  var leases: LeaseTable!
  var runner: Runner<FakeMac>!
  let t0 = Date(timeIntervalSince1970: 2_000_000)
  /// Two pictures of the window: as it stands, and with something painted.
  let still = [UInt8](repeating: 10, count: 64), painted = [UInt8](repeating: 200, count: 64)

  override func setUp() {
    mac = FakeMac()
    mac.windows[7] = WindowInfo(id: 7, pid: 200, bundle: "com.example.browser", app: "Browser", frame: CGRect(x: 100, y: 100, width: 600, height: 400))
    mac.nodes["page"] = NodeInfo(role: "AXWebArea", actions: ["AXPress"], frame: CGRect(x: 100, y: 150, width: 600, height: 350))
    mac.nodes["link"] = NodeInfo(role: "AXLink", label: "Fare rules", actions: ["AXPress"], frame: CGRect(x: 146, y: 198, width: 88, height: 20))
    mac.nodes["text"] = NodeInfo(role: "AXStaticText", label: "Fare rules", frame: CGRect(x: 150, y: 200, width: 80, height: 16))
    mac.nodes["note"] = NodeInfo(role: "AXStaticText", label: "Sailings may change", frame: CGRect(x: 150, y: 240, width: 160, height: 16))
    mac.nodes["port"] = NodeInfo(role: "AXComboBox", label: "Port", actions: ["AXPress"], frame: CGRect(x: 150, y: 280, width: 200, height: 24))
    mac.nodes["book"] = NodeInfo(role: "AXButton", label: "Book", actions: ["AXPress"], frame: CGRect(x: 150, y: 320, width: 60, height: 24))
    mac.nodes["trip"] = NodeInfo(role: "AXCheckBox", label: "Return trip", value: "0", actions: ["AXPress"], frame: CGRect(x: 150, y: 360, width: 110, height: 20))
    mac.parents = ["text": "link", "link": "page", "note": "page", "port": "page", "book": "page", "trip": "page"]
    mac.webArea = ["link", "text", "note", "port", "book", "trip"]
    // Asked outright, a page answers "not expanded" for any element. Only the port picker lists the attribute.
    // The fixture models a Chromium browser (ChromeAXNodeId), where background pointer events reach the page;
    // WebKit first-mouse refusals are tested separately below.
    for e in ["link", "text", "note", "port", "book", "trip"] {
      mac.states[e] = AXState(expanded: false)
      mac.listed[e] = ["ChromeAXNodeId"]
    }
    mac.listed["port"] = ["AXExpanded", "ChromeAXNodeId"]
    mac.values["trip"] = "0"
    mac.picture = (still, still)
    leases = LeaseTable()
    runner = Runner(platform: mac, leases: leases, refs: RefTable<String>())
    runner.now = { [unowned self] in self.t0 }
    runner.spawn = { _ in }
    try! leases.set(Lease(id: "L", agent: Agent(name: "clara", colour: "#0a0"), window: 7, expires: t0.addingTimeInterval(60)))
  }

  private func request(_ e: String, _ edit: (inout ActRequest) -> Void = { _ in }) -> ActRequest {
    var a = ActRequest(op: .click, window: 7); a.lease = "L"
    runner.refs.observe(7, size: mac.windows[7]!.frame.size)
    a.target = .ref(runner.refs.ref(for: e, window: 7))
    edit(&a)
    return a
  }
  private func click(_ e: String, _ edit: (inout ActRequest) -> Void = { _ in }) throws -> JSON { try sentChecked(runner, mac, request(e, edit)) }
  private func error(_ f: () throws -> Any) -> ScreenError? {
    do { _ = try f(); return nil } catch { return error as? ScreenError }
  }
  private var presses: [String] { mac.log.filter { $0.hasSuffix(" AXPress") } }
  private var mouseDowns: Int { mac.posted.filter { if case .mouse(.down, _, _, _, _, _) = $0 { return true }; return false }.count }
  private var keysDown: [UInt16] { mac.posted.compactMap { if case .key(let k) = $0, k.down { return k.keyCode }; return nil } }
  private func tried(_ j: JSON?) -> [String] { (j?["tried"] as? [JSON] ?? []).map { "\($0["method"] ?? "?") \($0["result"] ?? "?")" } }
  private func delivered(_ j: JSON?) -> [Bool?] { (j?["tried"] as? [JSON] ?? []).map { $0["delivered"] as? Bool } }
  /// The picker opens on a key or on a pointer release, as a page's own widget does.
  private func openPort(onKey: UInt16? = nil, onPointer: Bool = false) {
    mac.onPost = { [unowned self] event in
      if case .key(let k) = event, k.down, k.keyCode == onKey { mac.states["port"]!.expanded = true }
      if onPointer, case .mouse(.up, _, _, _, _, _) = event { mac.states["port"]!.expanded = true }
    }
  }
  /// The browser is the app in front, as when its owner is in it or asked for it.
  private func inFront(focus: String? = nil) { mac.front = 200; mac.focused = focus }
  /// The caller's own hold on the foreground, taken as a client takes it. A click that may bring its app forward
  /// (`borrowFocus`) needs it, as a click by method foreground does.
  private func holdFront() throws {
    let window = try XCTUnwrap(leases.lease(forWindow: 7))
    try runner.setForegroundLease(Lease(id: "F", agent: window.agent, window: nil, expires: window.expires), prompt: false)
  }
  /// What the page hears of a click: a press, a key, a pointer release.
  private func hear(_ heard: @escaping (String) -> Void) {
    mac.onPress = { _ in heard("press") }
    mac.onPost = { event in
      if case .key(let k) = event, k.down { heard("key") }
      if case .mouse(.up, _, _, _, _, _) = event { heard("pointer") }
    }
  }
  /// A page that is busy: it handles each thing it hears `lag` looks after it arrives, in order. The returned
  /// closure lets it finish what is still waiting.
  private func slowPage(lag: Int, _ handle: @escaping (String) -> Void) -> () -> Void {
    var tick = 0, queue: [(due: Int, what: String)] = []
    func drain() { while let next = queue.first, next.due <= tick { queue.removeFirst(); handle(next.what) } }
    mac.onPause = { tick += 1; drain() }
    hear { queue.append((tick + lag, $0)) }
    return { tick += 1000; drain() }
  }

  // MARK: the pressable element above the ref

  func testATextInsideALinkPressesTheLink() throws {
    let r = try click("text")
    XCTAssertEqual(presses, ["perform link AXPress"])
    XCTAssertTrue(mac.posted.isEmpty, "no pointer event for a page in the background to drop")
    XCTAssertEqual(r["method_used"] as? String, "ax")
    XCTAssertEqual(r["picked"] as? String, "link \"Fare rules\"")
    XCTAssertEqual((r["acted"] as? JSON)?["role"] as? String, "link")
    XCTAssertNil(r["tried"], "one rung, nothing to add to the reply")
    XCTAssertNil(r["fallback"])
  }

  func testMethodAxPressesTheLinkTooInsteadOfRefusing() throws {
    let r = try click("text") { $0.method = .ax }
    XCTAssertEqual(presses, ["perform link AXPress"])
    XCTAssertEqual(r["method_used"] as? String, "ax")
  }

  func testATextFarBelowTheWindowIsPressedThroughItsLink() throws {
    // A pointer event cannot reach it there, and a press needs no place on screen.
    mac.nodes["link"]!.frame = CGRect(x: 146, y: 898, width: 88, height: 20)
    mac.nodes["text"]!.frame = CGRect(x: 150, y: 900, width: 80, height: 16)
    let r = try click("text")
    XCTAssertEqual(presses, ["perform link AXPress"])
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual(r["method_used"] as? String, "ax")
  }

  func testOutsideWebContentNothingAboveARefIsPressed() throws {
    mac.webArea = []
    let r = try click("text")
    XCTAssertTrue(presses.isEmpty)
    XCTAssertEqual(mouseDowns, 1)
    XCTAssertEqual(r["method_used"] as? String, "event")
    XCTAssertNil(r["picked"])
  }

  func testAGuardedActPressesOnlyWhatPolicySaw() throws {
    var a = request("text")
    a.expectedFacts = try runner.describe(a)
    let r = try runner.act(a)
    XCTAssertTrue(presses.isEmpty, "policy approved the text, not the link around it")
    XCTAssertEqual(mouseDowns, 1)
    XCTAssertEqual(r["method_used"] as? String, "event")
  }

  // MARK: a control the press leaves closed, with nothing at all seen to change

  func testAPressThatOpensTheControlStopsTheLadder() throws {
    mac.onPress = { [unowned self] e in mac.states[e]!.expanded = true }
    let r = try click("port")
    XCTAssertEqual(presses, ["perform port AXPress"])
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertFalse(mac.log.contains("focus port"))
    XCTAssertEqual(r["method_used"] as? String, "ax")
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertNil(r["tried"])
    XCTAssertNil(r["still_closed"])
    XCTAssertEqual(mac.captures, 1, "the picture taken before the press, in case it shows nothing")
  }

  func testInTheBackgroundAPressThatChangedNothingIsFollowedByAPointerEventAndNoKey() throws {
    var looks = 0
    mac.onPause = { looks += 1 }
    openPort(onPointer: true)
    let r = try click("port")
    XCTAssertEqual(presses, ["perform port AXPress"], "pressed once")
    XCTAssertFalse(mac.log.contains("focus port"), "no focus write into an app that is not in front")
    XCTAssertTrue(keysDown.isEmpty)
    XCTAssertEqual(mouseDowns, 1)
    XCTAssertEqual(r["method_used"] as? String, "event")
    XCTAssertEqual(r["fallback"] as? String, "event")
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertEqual(tried(r), ["ax no_change", "ax_focus_key not_in_front"])
    XCTAssertEqual(delivered(r), [true, false])
    XCTAssertGreaterThanOrEqual(looks, ClickLadder.looks, "the press was watched for the whole second first")
    // One picture before each way, and one at every fourth look while nothing shows: five for the press, none
    // for the pointer event, which opened the control at the first look.
    XCTAssertEqual(mac.captures, 7)
  }

  func testAnAppThatLeftTheFrontMeanwhileGetsNoKey() throws {
    // In front when the click began, and behind another app once the press was watched.
    inFront(focus: "port")
    mac.onPress = { [unowned self] _ in mac.front = 100 }
    openPort(onKey: Keys.named["down"], onPointer: true)
    let r = try click("port")
    XCTAssertFalse(mac.log.contains("focus port"))
    XCTAssertTrue(keysDown.isEmpty, "the key would go to an app that is not in front")
    XCTAssertEqual(mouseDowns, 1)
    XCTAssertEqual(tried(r), ["ax no_change", "ax_focus_key not_in_front"])
    XCTAssertEqual(r["method_used"] as? String, "event")
  }

  func testInFrontAComboBoxThePressLeavesClosedGetsItsKey() throws {
    // The press left it closed with the keyboard focus on it, as a page's own combo box does. Down opens it.
    inFront(focus: "port")
    openPort(onKey: 125)
    let r = try click("port")
    XCTAssertEqual(presses, ["perform port AXPress"], "pressed once")
    XCTAssertFalse(mac.log.contains("focus port"), "focus was there already, so it is not written again")
    XCTAssertEqual(keysDown, [125], "Down for a combo box")
    XCTAssertEqual(mouseDowns, 0)
    XCTAssertEqual(r["method_used"] as? String, "ax_focus_key")
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertEqual(tried(r), ["ax no_change"])
    XCTAssertNil(r["fallback"])
  }

  func testInFrontFocusIsWrittenWhenItIsNotOnTheControl() throws {
    inFront(focus: "book")
    mac.onFocus = { [unowned self] e in mac.focused = e }
    openPort(onKey: 125)
    let r = try click("port")
    XCTAssertTrue(mac.log.contains("focus port"))
    XCTAssertEqual(keysDown, [125])
    XCTAssertEqual(r["method_used"] as? String, "ax_focus_key")
  }

  func testFocusAloneThatOpensTheControlNeedsNoKey() throws {
    inFront(focus: "book")
    mac.onFocus = { [unowned self] e in mac.focused = e; mac.states[e]!.expanded = true }
    let r = try click("port")
    XCTAssertTrue(mac.log.contains("focus port"))
    XCTAssertTrue(mac.posted.isEmpty, "it is open: a key now would move the choice")
    XCTAssertEqual(r["method_used"] as? String, "ax_focus_key")
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertEqual(tried(r), ["ax no_change"])
  }

  func testInFrontTheKeyIsTheOneFurtherWayAndNoPointerEventFollows() {
    inFront(focus: "port")
    let e = error { try self.click("port") }
    XCTAssertEqual(e?.extra["reason"] as? String, "still_closed")
    XCTAssertEqual(tried(e?.extra), ["ax no_change", "ax_focus_key no_change"])
    XCTAssertEqual(keysDown, [125])
    XCTAssertEqual(mouseDowns, 0, "a third way for one request")
    XCTAssertTrue(e?.detail.hasPrefix("a press and focus plus its key were delivered to comboBox \"Port\"") == true, e?.detail ?? "")
  }

  func testThePointerComesLastAndTheReplyNamesWhatWasTriedBeforeIt() throws {
    mac.performResults["AXPress"] = .unsupported("AXError -25206")
    inFront(focus: "book")
    mac.onFocus = { [unowned self] e in mac.focused = e }
    openPort(onPointer: true)
    let r = try click("port")
    XCTAssertEqual(presses, ["perform port AXPress"])
    XCTAssertEqual(keysDown, [125])
    XCTAssertEqual(mouseDowns, 1, "a press the app refused outright was not a delivery")
    XCTAssertEqual(r["method_used"] as? String, "event")
    XCTAssertEqual(r["fallback"] as? String, "event")
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertEqual(tried(r), ["ax refused", "ax_focus_key no_change"])
    XCTAssertEqual(delivered(r), [false, true])
  }

  // MARK: no second way on a guess

  func testAToggleThatLeavesItsAttributeStaleIsClickedOnce() throws {
    // The page shows and hides a panel on every click and never says so: the port still reads closed.
    for method in [InputMethod.auto, .ax, .event] {
      setUp()
      var open = false, heard: [String] = []
      hear { [unowned self] in heard.append($0); open.toggle(); mac.picture = open ? (painted, painted) : (still, still) }
      let r = try click("port") { $0.method = method }
      XCTAssertEqual(heard, [method == .event ? "pointer" : "press"], "\(method): one activation")
      XCTAssertTrue(open, "\(method): a second way would have closed the panel again")
      XCTAssertEqual(r["method_used"] as? String, method == .event ? "event" : "ax")
      XCTAssertEqual(r["effect"] as? String, "changed")
      XCTAssertEqual(r["basis"] as? [String], ["pixels"], "what was seen")
      XCTAssertEqual(r["still_closed"] as? Bool, true, "and it never says the control opened")
      XCTAssertNil(r["tried"])
    }
  }

  func testAControlThatOnlyTookTheFocusIsNotClickedAgain() throws {
    // The press puts the keyboard focus on the button, as a browser does, and whatever else the page did does not
    // show in the window. Focus alone does not say the press did nothing.
    var looks = 0, heard: [String] = []
    mac.onPause = { looks += 1 }
    hear { heard.append($0) }
    mac.onPress = { [unowned self] e in mac.focused = e; heard.append("press") }
    let r = try click("port")
    XCTAssertEqual(heard, ["press"])
    XCTAssertEqual(r["method_used"] as? String, "ax")
    XCTAssertEqual(r["effect"] as? String, "unknown", "taking the focus is the press arriving, not what it did")
    XCTAssertEqual(r["basis"] as? [String], ["focus"])
    XCTAssertEqual(r["still_closed"] as? Bool, true)
    XCTAssertGreaterThanOrEqual(looks, ClickLadder.looks, "watched to the end: the page may still answer")
  }

  func testAPageThatAnswersLateIsClickedOnce() throws {
    // 4 looks are 0.2 s, 14 are 0.7 s. The control opens once the page gets to the click.
    for (lag, focuses) in [(4, false), (14, false), (19, false), (14, true)] {
      setUp()
      var open = false, heard: [String] = []
      let finish = slowPage(lag: lag) { [unowned self] in heard.append($0); open.toggle(); mac.states["port"]!.expanded = open }
      if focuses { let press = mac.onPress; mac.onPress = { [unowned self] e in mac.focused = e; press?(e) } }
      let r = try click("port")
      finish()
      XCTAssertEqual(heard, ["press"], "\(lag) looks late")
      XCTAssertTrue(open, "\(lag) looks late: a key on top of the press's answer would have closed it")
      XCTAssertEqual(r["method_used"] as? String, "ax")
      XCTAssertEqual(r["effect"] as? String, "changed")
      XCTAssertNil(r["tried"])
      XCTAssertNil(r["still_closed"], "it opened while it was watched")
    }
  }

  func testAPageSlowerThanTheWatchGetsOneFurtherWayAndNeverAThird() {
    // Nothing shows for a second and a half. That is what a press that did nothing looks like, so one further way
    // goes out. Whatever comes of it, there is no third.
    var heard: [String] = []
    let finish = slowPage(lag: 30) { heard.append($0) }
    let e = error { try self.click("port") }
    finish()
    XCTAssertEqual(heard, ["press", "pointer"])
    XCTAssertEqual(e?.extra["reason"] as? String, "still_closed")
  }

  func testAButtonThatAddsToABasketAndOpensItLaterIsClickedOnce() throws {
    // The ticket is added at once and counted somewhere else in the window. The basket opens when the page gets to it.
    var tickets = 0
    let finish = slowPage(lag: 14) { [unowned self] _ in mac.states["port"]!.expanded = true }
    let press = mac.onPress
    mac.onPress = { [unowned self] e in tickets += 1; mac.picture = (painted, still); press?(e) }
    let r = try click("port")
    finish()
    XCTAssertEqual(tickets, 1)
    XCTAssertEqual(presses.count, 1)
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual(r["method_used"] as? String, "ax")
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertEqual(r["basis"] as? [String], ["window_pixels"], "not only the pixels near the control")
    XCTAssertEqual(r["still_closed"] as? Bool, true)

    // The same basket, open by the time the act has settled: the reply does not call it closed any more.
    setUp()
    var pauses = 0
    mac.onPress = { [unowned self] _ in mac.picture = (painted, still) }
    mac.onPause = { [unowned self] in pauses += 1; if pauses == ClickLadder.pictureEvery + 1 { mac.states["port"]!.expanded = true } }
    let opened = try click("port")
    XCTAssertEqual(presses.count, 1)
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual(opened["effect"] as? String, "changed")
    XCTAssertEqual(opened["basis"] as? [String], ["state", "window_pixels"])
    XCTAssertNil(opened["still_closed"])
  }

  func testAnOpenerThatMovesTheFocusElsewhereIsClickedOnce() throws {
    // The press opens a layer and the page puts the keyboard focus on its Close button. The opener still says closed.
    inFront(focus: "port")
    mac.nodes["close"] = NodeInfo(role: "AXButton", label: "Close", actions: ["AXPress"], frame: CGRect(x: 600, y: 160, width: 24, height: 24))
    mac.parents["close"] = "page"
    mac.onPress = { [unowned self] _ in mac.focused = "close" }
    let r = try click("port")
    XCTAssertEqual(presses.count, 1)
    XCTAssertTrue(mac.posted.isEmpty, "a key now would go to the Close button")
    XCTAssertFalse(mac.log.contains("focus port"), "and the focus is not pulled back")
    XCTAssertEqual(r["method_used"] as? String, "ax")
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertEqual(r["basis"] as? [String], ["focus"])
    XCTAssertEqual(r["still_closed"] as? Bool, true)
    XCTAssertEqual(mac.captures, 1, "focus that went somewhere else ends the watch at that look: no picture is taken after the one before the press")
  }

  func testAWindowOfTheAppsThatCameIsNamedAndNothingMoreIsSent() throws {
    // A dialog of the app's own: the control still reads closed, the dialog is there.
    mac.onPress = { [unowned self] _ in
      mac.windows[9] = WindowInfo(id: 9, pid: 200, bundle: "com.example.browser", app: "Browser", frame: CGRect(x: 150, y: 304, width: 200, height: 120))
    }
    let r = try click("port")
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual(r["method_used"] as? String, "ax")
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertEqual(r["basis"] as? [String], ["windows"])
    XCTAssertEqual(r["still_closed"] as? Bool, true)
  }

  func testAMenuThatCameIsNamedAndNothingMoreIsSent() throws {
    // A pop-up whose list is a menu: a window above the app layer, and the app says this window has a menu open.
    // The control still reads closed.
    mac.nodes["list"] = NodeInfo(role: "AXMenu")
    mac.onPress = { [unowned self] _ in mac.chrome.insert(9); mac.openMenuElement = "list" }
    let r = try click("port")
    XCTAssertEqual(presses.count, 1)
    XCTAssertTrue(mac.posted.isEmpty, "a pointer event now would land on the menu, or close it")
    XCTAssertEqual(r["method_used"] as? String, "ax")
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertEqual(r["basis"] as? [String], ["menu", "chrome"])
    XCTAssertEqual(r["chrome_opened"] as? [Int], [9], "the window is named as after any pointer click")
    XCTAssertEqual(r["still_closed"] as? Bool, true)
    XCTAssertNil(r["tried"])
  }

  func testTheMenuIsOnlyLookedForOnceAWindowAboveTheAppCameOrWent() {
    // The read walks the app's tree, so a watch that sees no such window never pays for it.
    _ = error { try self.click("port") }
    XCTAssertFalse(mac.log.contains("open-menu?"))
  }

  func testAnotherWindowAboveTheAppEndsTheWatchAndSettlesNothing() throws {
    // A pop-up of the browser's own, or a banner: something came, so nothing more is sent. The reply names the
    // window, and a host decides what a window above the app layer alone says about a click.
    mac.onPress = { [unowned self] _ in mac.chrome.insert(9) }
    var r = try click("port")
    XCTAssertEqual(presses.count, 1)
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertEqual(r["basis"] as? [String], ["chrome"])
    XCTAssertEqual(r["chrome_opened"] as? [Int], [9])
    XCTAssertEqual(r["still_closed"] as? Bool, true)

    // One that came and has gone again by the time the act has settled: it ended the watch, and it shows nothing.
    setUp()
    var pauses = 0
    mac.onPress = { [unowned self] _ in mac.chrome.insert(9) }
    mac.onPause = { [unowned self] in pauses += 1; if pauses == 2 { mac.chrome.remove(9) } }
    r = try click("port")
    XCTAssertEqual(presses.count, 1)
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual(r["effect"] as? String, "unknown")
    XCTAssertEqual(r["basis"] as? [String], ["chrome"])
    XCTAssertNil(r["chrome_opened"])
    XCTAssertEqual(r["still_closed"] as? Bool, true)
  }

  func testWindowsAboveTheAppAreComparedWithHowTheyWereBeforeTheFirstWay() throws {
    // The control refuses the press, and a help tag of the browser's comes up meanwhile. The pointer event then
    // opens the control. The reply names the window that came since the click began, not since its last way.
    mac.performResults["AXPress"] = .unsupported("AXError -25206")
    mac.onPerform = { [unowned self] _ in mac.chrome.insert(9) }
    openPort(onPointer: true)
    let r = try click("port")
    XCTAssertEqual(r["method_used"] as? String, "event")
    XCTAssertEqual(tried(r), ["ax refused", "ax_focus_key not_in_front"])
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertEqual(r["chrome_opened"] as? [Int], [9])
  }

  func testAControlWhoseOwnValueChangedIsNotClickedAgain() throws {
    mac.onPress = { [unowned self] e in mac.values[e] = "Harbour" }
    let r = try click("port")
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual(r["basis"] as? [String], ["state"])
    XCTAssertEqual(r["still_closed"] as? Bool, true)
  }

  func testWithoutAPictureNothingIsKnownToBeTheSameSoNothingMoreIsSent() throws {
    mac.picture = nil
    var r = try click("port")
    XCTAssertEqual(presses.count, 1)
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual(r["method_used"] as? String, "ax")
    XCTAssertEqual(r["effect"] as? String, "unknown")
    XCTAssertEqual(r["still_closed"] as? Bool, true)
    XCTAssertNil(r["basis"], "nothing was seen")

    // A picture that was there before the press and cannot be read after it.
    mac.picture = (still, still); mac.log = []
    mac.onPress = { [unowned self] _ in mac.picture = nil }
    r = try click("port")
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual(r["effect"] as? String, "unknown")
    XCTAssertEqual(r["still_closed"] as? Bool, true)

    // A window that changed size: around the control it reads the same, and the rest cannot be compared.
    mac.picture = (still, still); mac.log = []
    mac.onPress = { [unowned self] _ in mac.picture = ([UInt8](repeating: 10, count: 80), still) }
    r = try click("port")
    XCTAssertEqual(presses.count, 1)
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual(r["effect"] as? String, "unknown")
    XCTAssertEqual(r["still_closed"] as? Bool, true)
    XCTAssertNil(r["basis"])
  }

  // MARK: a place to type

  func testAComboBoxThatTakesTextIsNotChased() throws {
    // It lists a text selection of its own: the click is for the caret, and Down would move the choice.
    mac.listed["port"] = ["AXExpanded", "AXSelectedTextRange", "ChromeAXNodeId"]
    mac.onPress = { [unowned self] e in mac.focused = e }
    let r = try click("port")
    XCTAssertEqual(presses, ["perform port AXPress"])
    XCTAssertTrue(mac.posted.isEmpty, "no key and no pointer event")
    XCTAssertEqual(r["method_used"] as? String, "ax")
    XCTAssertNil(r["tried"])
    XCTAssertNil(r["still_closed"], "it is not watched, so nothing is said about it")
  }

  func testASearchFieldThatListsExpandedIsNotChased() throws {
    mac.nodes["find"] = NodeInfo(role: "AXTextField", label: "Find a sailing", actions: ["AXPress"], frame: CGRect(x: 400, y: 200, width: 200, height: 24))
    mac.parents["find"] = "page"
    mac.webArea.insert("find")
    mac.states["find"] = AXState(expanded: false)
    mac.listed["find"] = ["AXExpanded"]
    let r = try click("find")
    XCTAssertEqual(presses, ["perform find AXPress"])
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual(r["method_used"] as? String, "ax")
    XCTAssertNil(r["tried"])
  }

  func testAComboBoxAroundItsFieldIsAPlaceToType() throws {
    // The press puts the caret in the field, and the list opens on typing.
    mac.nodes["wrap"] = NodeInfo(role: "AXGroup", frame: CGRect(x: 150, y: 280, width: 180, height: 24))
    mac.nodes["entry"] = NodeInfo(role: "AXTextField", label: "Port", frame: CGRect(x: 152, y: 282, width: 170, height: 20))
    mac.parents["wrap"] = "port"
    mac.parents["entry"] = "wrap"
    mac.onPress = { [unowned self] _ in mac.focused = "entry" }
    let r = try click("port")
    XCTAssertEqual(presses, ["perform port AXPress"])
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual(r["method_used"] as? String, "ax")
    XCTAssertNil(r["tried"])
  }

  func testARowOrALinkThatSaysItIsClosedIsNotChased() throws {
    // A tree item says whether it is open, and a click on it selects it.
    mac.nodes["deck"] = NodeInfo(role: "AXRow", subrole: "AXOutlineRow", label: "Car deck", actions: ["AXPress"], frame: CGRect(x: 400, y: 240, width: 200, height: 20))
    mac.nodes["more"] = NodeInfo(role: "AXLink", label: "Routes", actions: ["AXPress"], frame: CGRect(x: 400, y: 280, width: 80, height: 20))
    for e in ["deck", "more"] {
      mac.parents[e] = "page"
      mac.webArea.insert(e)
      mac.states[e] = AXState(expanded: false)
      mac.listed[e] = ["AXExpanded"]
      let r = try click(e)
      XCTAssertEqual(presses.last, "perform \(e) AXPress")
      XCTAssertTrue(mac.posted.isEmpty, e)
      XCTAssertEqual(r["method_used"] as? String, "ax", e)
      XCTAssertNil(r["tried"], e)
    }
    XCTAssertEqual(presses.count, 2)
  }

  func testARefusedPressOnAPlaceToTypeGoesToThePointerWithNoKey() throws {
    mac.listed["port"] = ["AXExpanded", "AXSelectedTextRange", "ChromeAXNodeId"]
    mac.performResults["AXPress"] = .unsupported("AXError -25206")
    inFront()
    let r = try click("port")
    XCTAssertTrue(keysDown.isEmpty)
    XCTAssertFalse(mac.log.contains("focus port"))
    XCTAssertEqual(mouseDowns, 1)
    XCTAssertEqual(r["method_used"] as? String, "event")
    XCTAssertEqual(tried(r), ["ax refused"])
  }

  // MARK: never two presses

  func testAButtonIsPressedOnceWhateverItSays() throws {
    // It reads "not expanded" like everything on the page, and does not list the attribute: that says nothing.
    let r = try click("book")
    XCTAssertEqual(presses, ["perform book AXPress"])
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertFalse(mac.log.contains("focus book"))
    XCTAssertEqual(r["method_used"] as? String, "ax")
    XCTAssertEqual(r["effect"] as? String, "unknown")
    XCTAssertNil(r["tried"])
    XCTAssertEqual(mac.captures, 0, "a press on a control that does not say takes no picture of the window")
  }

  func testACheckboxWhoseValueDidNotMoveIsNotPressedAnotherWay() throws {
    let r = try click("trip")
    XCTAssertEqual(presses, ["perform trip AXPress"])
    XCTAssertTrue(mac.posted.isEmpty, "a value that lags would make a second way toggle it back")
    XCTAssertEqual(r["effect"] as? String, "no_effect")
    mac.onPress = { [unowned self] e in mac.values[e] = "1" }
    XCTAssertEqual(try click("trip")["effect"] as? String, "changed")
  }

  /// An uncertain end carries no reason, or the one that says the click may have happened. Never one that names a
  /// miss (still_closed, unsupported_action, covered), since a miss is what lets another way or route go on.
  static func namesNoMiss(_ e: ScreenError?) -> Bool {
    guard let e else { return false }
    let reason = e.extra["reason"] as? String
    return reason == nil || reason == "delivery_unknown"
  }

  func testAPressThatMayHaveHappenedEndsTheLadder() {
    mac.performResults["AXPress"] = .failed("AXError -25204")
    let failed = error { try self.click("port") }
    XCTAssertEqual(failed?.code, .failed)
    XCTAssertTrue(failed?.detail.contains("may have happened") == true, failed?.detail ?? "")
    XCTAssertTrue(Self.namesNoMiss(failed), "a reason that names a miss would let another route click again")
    XCTAssertEqual(failed?.retryable, false)
    XCTAssertEqual(presses.count, 1)
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertFalse(mac.log.contains("focus port"))

    mac.performResults["AXPress"] = .stillRunning
    let stuck = error { try self.click("port") }
    XCTAssertEqual(stuck?.code, .timeout)
    XCTAssertTrue(Self.namesNoMiss(stuck))
    XCTAssertEqual(stuck?.retryable, false)
    XCTAssertTrue(mac.posted.isEmpty)
  }

  func testAPressThatAccessibilityIsNotGrantedForSendsNothingElse() {
    mac.performResults["AXPress"] = .denied
    let e = error { try self.click("port") }
    XCTAssertEqual(e?.code, .noGrant)
    XCTAssertEqual(e?.retryable, false)
    XCTAssertTrue(mac.posted.isEmpty, "a pointer event would get no further")
  }

  func testTheUserArrivingBetweenRungsStopsTheLadder() {
    mac.onPress = { [unowned self] _ in _ = leases.noteUserInput(window: 7, now: t0.addingTimeInterval(1), kind: "click") }
    XCTAssertEqual(error { try self.click("port") }?.code, .userActive)
    XCTAssertEqual(presses.count, 1)
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertFalse(mac.log.contains("focus port"))
  }

  // MARK: a ladder that runs out

  func testALadderThatRunsOutSaysWhatWasDeliveredAndThatNothingChanged() {
    var looks = 0
    mac.onPause = { looks += 1 }
    let e = error { try self.click("port") }
    XCTAssertEqual(e?.code, .needsForeground, "auto asks for the foreground rather than taking it")
    XCTAssertEqual(e?.extra["reason"] as? String, "still_closed")
    XCTAssertEqual(e?.retryable, false)
    XCTAssertEqual(tried(e?.extra), ["ax no_change", "ax_focus_key not_in_front", "event no_change"])
    XCTAssertEqual(delivered(e?.extra), [true, false, true], "each way says whether it was delivered")
    let said = e?.detail ?? ""
    XCTAssertTrue(said.hasPrefix("a press and a pointer event were delivered to comboBox \"Port\" and nothing in the window changed"), said)
    XCTAssertTrue(said.contains("Read the window before sending more"), said)
    XCTAssertFalse(said.contains("retry"), said)
    XCTAssertEqual(presses.count, 1)
    XCTAssertTrue(keysDown.isEmpty)
    XCTAssertEqual(mouseDowns, 1)
    // What a run-out costs: two watches of a second each, and six pictures of the window for each way.
    XCTAssertGreaterThanOrEqual(looks, 2 * ClickLadder.looks)
    XCTAssertLessThan(looks, 2 * ClickLadder.looks + 8, "and nothing beyond the pointer event's own pauses")
    XCTAssertEqual(mac.captures, 12)
  }

  func testMethodAxRunsOutWithoutAPointerEventAndMethodEventWithoutAPress() {
    let ax = error { try self.click("port") { $0.method = .ax } }
    XCTAssertEqual(ax?.code, .needsForeground, "the key was left out for the front, which is what the way not tried needs")
    XCTAssertEqual(ax?.extra["reason"] as? String, "still_closed", "a reason, so another route may still try")
    XCTAssertEqual(ax?.retryable, false)
    XCTAssertEqual(tried(ax?.extra), ["ax no_change", "ax_focus_key not_in_front"])
    XCTAssertTrue(ax?.detail.hasPrefix("a press was delivered to comboBox \"Port\" and nothing in the window changed") == true, ax?.detail ?? "")
    XCTAssertEqual(mouseDowns, 0)

    mac.log = []; mac.posted = []
    let event = error { try self.click("port") { $0.method = .event } }
    XCTAssertEqual(event?.code, .needsForeground)
    XCTAssertEqual(tried(event?.extra), ["event no_change"])
    XCTAssertTrue(event?.detail.hasPrefix("a pointer event was delivered to comboBox \"Port\"") == true, event?.detail ?? "")
    XCTAssertTrue(presses.isEmpty)
    XCTAssertTrue(keysDown.isEmpty)
    XCTAssertEqual(mouseDowns, 1)
  }

  func testMethodEventStillOpensWhatAPointerOpens() throws {
    openPort(onPointer: true)
    let r = try click("port") { $0.method = .event }
    XCTAssertEqual(r["method_used"] as? String, "event")
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertNil(r["tried"])
    XCTAssertNil(r["fallback"])
  }

  // MARK: a background click does not take the keyboard

  func testABackgroundClickWritesNoFocusAndSendsNoKey() throws {
    // A focus write would bring this browser forward. Under auto, under method ax and in a guarded act alike.
    for (name, edit) in [("auto", { (_: inout ActRequest) in }), ("ax", { $0.method = .ax })] as [(String, (inout ActRequest) -> Void)] {
      setUp()
      mac.stealFocusOnFocus = true
      let e = error { try self.click("port", edit) }
      XCTAssertEqual(e?.extra["reason"] as? String, "still_closed", name)
      XCTAssertEqual(Array(tried(e?.extra).prefix(2)), ["ax no_change", "ax_focus_key not_in_front"], name)
      XCTAssertFalse(mac.log.contains("focus port"), name)
      XCTAssertTrue(keysDown.isEmpty, name)
      XCTAssertEqual(mac.front, 100, name)
      XCTAssertFalse(mac.log.contains { $0.hasPrefix("activate") }, "\(name): nothing was taken, so nothing is handed back")
      XCTAssertEqual(e?.extra["took_focus"] as? Bool, false, "\(name): a refusal says what was taken too")
      XCTAssertNil(e?.extra["focus_restored"], name)
    }
    setUp()
    mac.stealFocusOnFocus = true
    var a = request("port")
    a.expectedFacts = try runner.describe(a)
    let guarded = error { try self.runner.act(a) }
    XCTAssertEqual(tried(guarded?.extra), ["ax no_change", "ax_focus_key not_in_front", "event no_change"])
    XCTAssertFalse(mac.log.contains("focus port"))
    XCTAssertEqual(mac.front, 100)
  }

  func testAPressThatBroughtTheAppForwardHandsTheFrontBackRightAfterItsWatch() {
    mac.onPress = { [unowned self] _ in mac.front = 200 }
    let e = error { try self.click("port") }
    XCTAssertEqual(e?.extra["reason"] as? String, "still_closed")
    XCTAssertEqual(tried(e?.extra), ["ax no_change", "ax_focus_key not_in_front", "event no_change"],
                   "in front only because the press brought it there: still no focus write and no key")
    XCTAssertEqual(mac.front, 100)
    let back = mac.log.firstIndex(of: "activate 100"), pointer = mac.log.firstIndex(of: "event")
    XCTAssertNotNil(back)
    XCTAssertNotNil(pointer)
    if let back, let pointer { XCTAssertLessThan(back, pointer, "not at the end of the act") }
    XCTAssertEqual(e?.extra["took_focus"] as? Bool, true, "the refusal says it")
    XCTAssertEqual(e?.extra["focus_restored"] as? Bool, true)
  }

  func testAPressThatBroughtTheAppForwardHandsTheFrontBackWhateverThePersonPressedJustBefore() {
    leases.noteOpenInput(now: t0.addingTimeInterval(-0.4))      // the person pressed Return a moment before
    mac.onPress = { [unowned self] _ in mac.front = 200 }
    let e = error { try self.click("port") }
    XCTAssertEqual(e?.extra["reason"] as? String, "still_closed")
    XCTAssertEqual(mac.front, 100)
    let back = mac.log.firstIndex(of: "activate 100"), pointer = mac.log.firstIndex(of: "event")
    XCTAssertNotNil(back)
    XCTAssertNotNil(pointer)
    if let back, let pointer { XCTAssertLessThan(back, pointer, "the pointer event is not sent with the app in front on the click's account") }
    XCTAssertEqual(e?.extra["took_focus"] as? Bool, true)
    XCTAssertEqual(e?.extra["focus_restored"] as? Bool, true)
    XCTAssertNil(e?.extra["focus_note"])
  }

  func testTheReplySaysTheFrontWasTakenWhereItCannotBeHandedBack() throws {
    // Another agent holds the foreground: the front is theirs to arrange, and the reply still says what happened.
    try leases.set(Lease(id: "F", agent: Agent(id: "doc", name: "Doc", colour: ""), window: nil, expires: t0.addingTimeInterval(60)))
    mac.onPress = { [unowned self] e in mac.front = 200; mac.states[e]!.expanded = true }
    let r = try click("port")
    XCTAssertEqual(mac.front, 200)
    XCTAssertFalse(mac.log.contains { $0.hasPrefix("activate") })
    XCTAssertEqual(r["took_focus"] as? Bool, true, "never took_focus false with the browser left in front")
    XCTAssertEqual(r["focus_restored"] as? Bool, false)

    // Left in front by a press that changed nothing: the app was not in front when the click began, so it still
    // gets no focus write and no key, and the refusal says what was taken.
    setUp()
    try leases.set(Lease(id: "F", agent: Agent(id: "doc", name: "Doc", colour: ""), window: nil, expires: t0.addingTimeInterval(60)))
    mac.onPress = { [unowned self] _ in mac.front = 200 }
    let e = error { try self.click("port") }
    XCTAssertEqual(tried(e?.extra), ["ax no_change", "ax_focus_key not_in_front", "event no_change"])
    XCTAssertFalse(mac.log.contains("focus port"))
    XCTAssertTrue(keysDown.isEmpty)
    XCTAssertEqual(mac.front, 200)
    XCTAssertEqual(e?.extra["took_focus"] as? Bool, true)
    XCTAssertEqual(e?.extra["focus_restored"] as? Bool, false)
  }

  // MARK: the key way behind other apps, when the caller allows it

  func testAllowedByTheCallerTheKeyGoesToAnAppBehindOthers() throws {
    // A page whose focus write leaves its app where it is, as Chromium's does: nothing comes forward.
    for method in [InputMethod.auto, .ax] {
      setUp()
      try holdFront()
      mac.onFocus = { [unowned self] e in mac.focused = e }
      openPort(onKey: 125)
      let r = try click("port") { $0.method = method; $0.borrowFocus = true }
      XCTAssertEqual(presses, ["perform port AXPress"], "\(method): pressed once")
      XCTAssertTrue(mac.log.contains("focus port"), "\(method)")
      XCTAssertEqual(keysDown, [125], "\(method): Down for a combo box")
      XCTAssertEqual(mouseDowns, 0, "\(method)")
      XCTAssertEqual(r["method_used"] as? String, "ax_focus_key", "\(method)")
      XCTAssertEqual(r["effect"] as? String, "changed", "\(method)")
      XCTAssertEqual(tried(r), ["ax no_change"], "\(method)")
      XCTAssertEqual(mac.front, 100, "\(method)")
      XCTAssertFalse(mac.log.contains { $0.hasPrefix("activate") }, "\(method): nothing came forward, so nothing is handed back")
      XCTAssertEqual(r["took_focus"] as? Bool, false, "\(method)")
      XCTAssertNil(r["focus_restored"], "\(method)")
    }
    // Not allowed, the same click sends no key: under auto it goes on to the pointer event.
    setUp()
    mac.onFocus = { [unowned self] e in mac.focused = e }
    openPort(onKey: 125, onPointer: true)
    let plain = try click("port") { $0.borrowFocus = false }
    XCTAssertFalse(mac.log.contains("focus port"))
    XCTAssertTrue(keysDown.isEmpty)
    XCTAssertEqual(plain["method_used"] as? String, "event")
    XCTAssertEqual(tried(plain), ["ax no_change", "ax_focus_key not_in_front"])
  }

  func testBorrowedFocusReturnsUnderTheCallersOwnForegroundLease() throws {
    for method in [InputMethod.auto, .ax] {
      for sameClient in [true, false] {
        setUp()
        let window = try XCTUnwrap(leases.lease(forWindow: 7))
        try leases.set(window, client: "one", now: t0)
        let hold = Lease(id: "F", agent: window.agent, window: nil, expires: window.expires)
        try runner.setForegroundLease(hold, prompt: false, client: sameClient ? "one" : "two")
        mac.stealFocusOnFocus = true
        mac.onFocus = { [unowned self] e in mac.focused = e }
        openPort(onKey: 125)
        // Under a hold that another connection took, the case holds in one of two ways, by two rules that are
        // each their own. One is how an act that may borrow the front is asked for its lease: as input behind, or
        // as input in front. The other is that input in front needs the foreground lease of its own connection.
        // Asked as input behind, the act goes once and its front is left: a borrowed front is not handed back under
        // another connection's hold. Asked as input in front, the act is refused before anything is pressed,
        // written or posted, and nothing comes forward. Nothing else passes.
        let r: JSON
        do {
          r = try click("port") { $0.method = method; $0.borrowFocus = true }
        } catch let refused as ScreenError where !sameClient && refused.code == .notLeased {
          XCTAssertTrue(refused.detail.hasSuffix("holds it through another client"), "\(method): \(refused.detail)")
          XCTAssertEqual(refused.extra["input_sent"] as? Bool, false, "\(method)")
          XCTAssertTrue(presses.isEmpty, "\(method): nothing was pressed")
          XCTAssertFalse(mac.log.contains("focus port"), "\(method): nothing was written")
          XCTAssertTrue(mac.posted.isEmpty, "\(method): nothing was posted")
          XCTAssertEqual(mac.front, 100, "\(method): the front is as it was")
          XCTAssertEqual(leases.foregroundLease, hold)
          continue
        }
        XCTAssertEqual(presses, ["perform port AXPress"], "\(method): pressed once")
        XCTAssertEqual(keysDown, [125], "\(method): and its key once")
        XCTAssertEqual(r["took_focus"] as? Bool, true)
        XCTAssertEqual(r["focus_restored"] as? Bool, sameClient)
        XCTAssertEqual(mac.front, sameClient ? 100 : 200)
        XCTAssertEqual(leases.foregroundLease, hold)
      }
    }
  }

  func testAllowedToComeForwardAPageGetsItsKeyAndTheFrontIsHandedBack() throws {
    // The write brings this browser forward, as WebKit does, and the caller allowed that for this click. The
    // caller holds the foreground for it, as for any input in front.
    for method in [InputMethod.auto, .ax] {
      setUp()
      try holdFront()
      mac.stealFocusOnFocus = true
      mac.onFocus = { [unowned self] e in mac.focused = e }
      openPort(onKey: 125)
      let r = try click("port") { $0.method = method; $0.borrowFocus = true }
      XCTAssertEqual(presses, ["perform port AXPress"], "\(method): pressed once")
      XCTAssertEqual(keysDown, [125], "\(method)")
      XCTAssertEqual(mouseDowns, 0, "\(method)")
      XCTAssertEqual(r["method_used"] as? String, "ax_focus_key", "\(method)")
      XCTAssertEqual(r["effect"] as? String, "changed", "\(method)")
      XCTAssertEqual(tried(r), ["ax no_change"], "\(method)")
      let write = mac.log.firstIndex(of: "focus port"), back = mac.log.firstIndex(of: "activate 100")
      XCTAssertNotNil(write, "\(method)")
      XCTAssertNotNil(back, "\(method): the front goes back to the app that had it")
      if let write, let back { XCTAssertLessThan(write, back, "\(method)") }
      XCTAssertEqual(mac.front, 100, "\(method)")
      XCTAssertEqual(r["took_focus"] as? Bool, true, "\(method): the reply says what the click took")
      XCTAssertEqual(r["focus_restored"] as? Bool, true, "\(method)")
    }
  }

  func testAClickThatMayBringItsAppForwardIsInputInFrontToTheLease() throws {
    let needsLease = "foreground input needs the foreground lease"
    let paused = "The user is using the Mac. The foreground lease is paused"
    /// A page whose focus write brings its browser forward, and whose picker opens on Down or on a pointer release.
    func page() {
      mac.stealFocusOnFocus = true
      mac.onFocus = { [unowned self] e in mac.focused = e }
      openPort(onKey: 125, onPointer: true)
    }
    /// Nothing reached the app and nothing came forward.
    func untouched(_ what: String) {
      XCTAssertTrue(presses.isEmpty, what)
      XCTAssertFalse(mac.log.contains("focus port"), what)
      XCTAssertTrue(mac.posted.isEmpty, what)
      XCTAssertEqual(mac.front, 100, what)
    }
    for method in [InputMethod.auto, .ax] {
      // On its window lease alone it is refused as a click by method foreground is, before anything is pressed or
      // written. That is what a client gets that sends the word without holding the foreground.
      setUp()
      page()
      let bare = error { try self.click("port") { $0.method = method; $0.borrowFocus = true } }
      XCTAssertEqual(bare?.code, .notLeased, "\(method)")
      XCTAssertEqual(bare?.detail, needsLease, "\(method)")
      XCTAssertEqual(bare?.extra["input_sent"] as? Bool, false, "\(method)")
      untouched("\(method), no hold")
      let front = error { try self.click("port") { $0.method = .foreground } }
      XCTAssertEqual(front?.code, .notLeased)
      XCTAssertEqual(front?.detail, needsLease)
      // The lease is asked first, as it is of any act: before the read of the window that the click names.
      let stale = error { try self.click("port") { $0.method = method; $0.borrowFocus = true; $0.generation = -1 } }
      XCTAssertEqual(stale?.code, .notLeased, "\(method)")
      // The word decides alone, as it does in the session, which takes the lease for every act that says it: with
      // the browser in front already there is nothing to borrow, and the click is still held to the lease.
      setUp()
      page()
      inFront()
      let there = error { try self.click("port") { $0.method = method; $0.borrowFocus = true } }
      XCTAssertEqual(there?.code, .notLeased, "\(method)")
      XCTAssertEqual(there?.detail, needsLease, "\(method)")
      XCTAssertTrue(presses.isEmpty, "\(method)")
      XCTAssertTrue(mac.posted.isEmpty, "\(method)")
      // Another agent's hold on the foreground is not the caller's: under it the click sends nothing, and no app
      // comes forward into what that agent is doing in front.
      setUp()
      page()
      try leases.set(Lease(id: "F", agent: Agent(id: "doc", name: "Doc", colour: ""), window: nil, expires: t0.addingTimeInterval(60)))
      let theirs = error { try self.click("port") { $0.method = method; $0.borrowFocus = true } }
      XCTAssertEqual(theirs?.code, .notLeased, "\(method)")
      XCTAssertEqual(theirs?.detail, needsLease, "\(method)")
      XCTAssertEqual(theirs?.extra["input_sent"] as? Bool, false, "\(method)")
      untouched("\(method), another agent's hold")

      // Under the caller's hold the person's input anywhere pauses it, with the refusal a click by method
      // foreground gets: no app comes forward over what they are typing.
      setUp()
      try holdFront()
      page()
      XCTAssertTrue(leases.noteUserInput(window: nil, now: t0.addingTimeInterval(-1)))
      let held = error { try self.click("port") { $0.method = method; $0.borrowFocus = true } }
      XCTAssertEqual(held?.code, .userActive, "\(method)")
      XCTAssertEqual(held?.detail, paused, "\(method)")
      XCTAssertEqual(held?.extra["input_sent"] as? Bool, false, "\(method)")
      untouched("\(method), the person is typing")
      let same = error { try self.click("port") { $0.method = .foreground } }
      XCTAssertEqual(same?.code, .userActive)
      XCTAssertEqual(same?.detail, paused)
      untouched("\(method), by method foreground")
      // Once they have been idle for the interval it goes, and the front it took is handed back.
      setUp()
      try holdFront()
      page()
      XCTAssertTrue(leases.noteUserInput(window: nil, now: t0.addingTimeInterval(-LeaseTable.userIdleInterval)))
      let idle = try click("port") { $0.method = method; $0.borrowFocus = true }
      XCTAssertEqual(idle["method_used"] as? String, "ax_focus_key", "\(method)")
      XCTAssertEqual(keysDown, [125], "\(method)")
      XCTAssertEqual(mac.front, 100, "\(method)")

      // The person arrives while it runs, after its press and before its focus write: the write and the key are
      // held, the cursor says that it was interrupted, and the refusal says that the press had gone.
      setUp()
      try holdFront()
      page()
      mac.onPress = { [unowned self] _ in _ = leases.noteUserInput(window: nil, now: t0.addingTimeInterval(0.1)) }
      let arrived = error { try self.click("port") { $0.method = method; $0.borrowFocus = true } }
      XCTAssertEqual(arrived?.code, .userActive, "\(method)")
      XCTAssertEqual(presses, ["perform port AXPress"], "\(method)")
      XCTAssertFalse(mac.log.contains("focus port"), "\(method): no focus write that could bring the browser forward")
      XCTAssertTrue(mac.posted.isEmpty, "\(method): and no key")
      XCTAssertEqual(mac.front, 100, "\(method)")
      XCTAssertEqual(arrived?.extra["input_sent"] as? Bool, true, "\(method)")
      XCTAssertEqual(mac.cursorInterruptions, [true], "\(method)")
      // The same once the pause has run out while the click was still under way: what they did since it began
      // ends it, as it ends a click by method foreground.
      setUp()
      try holdFront()
      page()
      mac.onPress = { [unowned self] _ in
        _ = leases.noteUserInput(window: nil, now: t0.addingTimeInterval(0.1))
        runner.now = { [unowned self] in t0.addingTimeInterval(LeaseTable.userIdleInterval + 1) }
      }
      let later = error { try self.click("port") { $0.method = method; $0.borrowFocus = true } }
      XCTAssertEqual(later?.code, .userActive, "\(method)")
      XCTAssertEqual(later?.detail, "The user started using the window. Action cancelled. Check again in a few seconds", "\(method)")
      XCTAssertFalse(mac.log.contains("focus port"), "\(method)")
      XCTAssertTrue(mac.posted.isEmpty, "\(method)")
      XCTAssertEqual(mac.front, 100, "\(method)")
      // The hold ends while the click runs: the focus write that follows needs it as the first press did not.
      setUp()
      try holdFront()
      page()
      mac.onPress = { [unowned self] _ in _ = leases.clear("F") }
      let ended = error { try self.click("port") { $0.method = method; $0.borrowFocus = true } }
      XCTAssertEqual(ended?.code, .notLeased, "\(method)")
      XCTAssertEqual(ended?.detail, needsLease, "\(method)")
      XCTAssertEqual(presses, ["perform port AXPress"], "\(method)")
      XCTAssertFalse(mac.log.contains("focus port"), "\(method)")
      XCTAssertTrue(mac.posted.isEmpty, "\(method)")
      XCTAssertEqual(mac.front, 100, "\(method)")
    }

    // Without the word the same click is a background click: it needs no hold, and input outside its window does
    // not hold it, before it begins or while it runs.
    setUp()
    page()
    XCTAssertFalse(leases.noteUserInput(window: nil, now: t0.addingTimeInterval(-1)), "no hold and not this window: nobody's work is touched")
    let plain = try click("port")
    XCTAssertEqual(plain["method_used"] as? String, "event")
    XCTAssertEqual(tried(plain), ["ax no_change", "ax_focus_key not_in_front"])
    setUp()
    try holdFront()
    page()
    XCTAssertTrue(leases.noteUserInput(window: nil, now: t0.addingTimeInterval(-1)))
    mac.onPress = { [unowned self] _ in _ = leases.noteUserInput(window: nil, now: t0.addingTimeInterval(0.1)) }
    let behind = try click("port")
    XCTAssertEqual(behind["method_used"] as? String, "event", "under a hold too: the click itself asked for nothing in front")
    XCTAssertFalse(mac.log.contains("focus port"))
    XCTAssertEqual(mac.cursorInterruptions, [false])
  }

  func testAFrontThatAClickBorrowedGoesBackWhateverThePersonPressedJustBefore() throws {
    // The caller allowed this click to bring its app forward, so the app in front is the click's own doing. The
    // person's Return a moment before, which could have opened an app, does not leave it there.
    try holdFront()
    mac.stealFocusOnFocus = true
    mac.onFocus = { [unowned self] e in mac.focused = e }
    openPort(onKey: 125)
    leases.noteOpenInput(now: t0.addingTimeInterval(-0.4))
    let r = try click("port") { $0.borrowFocus = true }
    XCTAssertEqual(r["took_focus"] as? Bool, true)
    XCTAssertEqual(r["focus_restored"] as? Bool, true)
    XCTAssertNil(r["focus_note"])
    XCTAssertEqual(mac.front, 100)
    XCTAssertTrue(mac.log.contains("activate 100"))
  }

  func testAKeyWayGivenUpAfterItsFocusWriteHandsTheFrontBackBeforeThePointerEvent() throws {
    // The write brought the browser forward and the keyboard stayed where it was, so no key goes. The pointer event
    // that follows is not sent with the browser still in front on the click's account.
    try holdFront()
    mac.stealFocusOnFocus = true
    openPort(onPointer: true)
    let r = try click("port") { $0.borrowFocus = true }
    XCTAssertEqual(tried(r), ["ax no_change", "ax_focus_key focus_elsewhere"])
    XCTAssertTrue(keysDown.isEmpty)
    XCTAssertEqual(r["method_used"] as? String, "event")
    let back = mac.log.firstIndex(of: "activate 100"), pointer = mac.log.firstIndex(of: "event")
    XCTAssertNotNil(back)
    XCTAssertNotNil(pointer)
    if let back, let pointer { XCTAssertLessThan(back, pointer, "not at the end of the act") }
    XCTAssertEqual(mac.front, 100)
    XCTAssertEqual(r["took_focus"] as? Bool, true)
    XCTAssertEqual(r["focus_restored"] as? Bool, true)
  }

  func testAKeyWayLeftOutForTheFrontIsNamedAsAWayNotTried() {
    let key = "focus plus its key, which was left out because Browser was not in front"
    // Under method ax the press was delivered and changed nothing: the front is what the way not tried needs. No
    // pointer click was asked for, and nothing has looked at what one would land on, so none is named.
    let closed = error { try self.click("port") { $0.method = .ax } }
    XCTAssertEqual(closed?.code, .needsForeground)
    XCTAssertEqual(closed?.extra["reason"] as? String, "still_closed")
    XCTAssertEqual(closed?.retryable, false, "a press was delivered: read the window first")
    XCTAssertEqual(tried(closed?.extra), ["ax no_change", "ax_focus_key not_in_front"])
    XCTAssertEqual(closed?.detail, "a press was delivered to comboBox \"Port\" and nothing in the window changed: it still reads closed. Read the window before sending more; the way not tried is " + key)
    XCTAssertEqual(closed?.extra["took_focus"] as? Bool, false)

    // Under auto the pointer event went out as well, and the key is still a way not tried, beside the real pointer.
    setUp()
    let both = error { try self.click("port") }
    XCTAssertEqual(both?.code, .needsForeground)
    XCTAssertEqual(tried(both?.extra), ["ax no_change", "ax_focus_key not_in_front", "event no_change"])
    XCTAssertEqual(both?.detail, "a press and a pointer event were delivered to comboBox \"Port\" and nothing in the window changed: it still reads closed. Read the window before sending more; the ways not tried are a click with method foreground, and " + key)

    // The press refused outright under method ax: nothing was sent, and in front the same click sends the key. No
    // click with the real pointer is named here either: nothing has looked at what one would land on.
    setUp()
    mac.performResults["AXPress"] = .unsupported("AXError -25206")
    let unsent = error { try self.click("port") { $0.method = .ax } }
    XCTAssertEqual(unsent?.code, .needsForeground)
    XCTAssertEqual(unsent?.extra["reason"] as? String, "not_in_front")
    XCTAssertEqual(unsent?.retryable, true, "nothing was sent")
    XCTAssertEqual(tried(unsent?.extra), ["ax refused", "ax_focus_key not_in_front"])
    XCTAssertEqual(unsent?.detail, "nothing pressed comboBox \"Port\" through accessibility (ax refused, ax_focus_key not_in_front): focus plus its key was left out because Browser was not in front; method auto or event sends a pointer event")
    XCTAssertFalse(unsent?.detail.contains("foreground") == true, unsent?.detail ?? "")
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertFalse(mac.log.contains("focus port"))
    XCTAssertEqual(unsent?.extra["took_focus"] as? Bool, false)

    // Where the key went as well, accessibility has no other way left, and there is nothing more to allow.
    setUp()
    XCTAssertNoThrow(try holdFront())
    mac.onFocus = { [unowned self] e in mac.focused = e }
    let sent = error { try self.click("port") { $0.method = .ax; $0.borrowFocus = true } }
    XCTAssertEqual(sent?.code, .failed)
    XCTAssertEqual(sent?.extra["reason"] as? String, "still_closed")
    XCTAssertEqual(tried(sent?.extra), ["ax no_change", "ax_focus_key no_change"])
    XCTAssertTrue(sent?.detail.hasSuffix("accessibility has no other way to click it") == true, sent?.detail ?? "")
    XCTAssertEqual(keysDown, [125])
    // A key that was skipped for another reason is not named: the front is not what it lacked. Here the browser is
    // in front, and the keyboard stayed where it was when focus was written.
    setUp()
    inFront()
    let elsewhere = error { try self.click("port") }
    XCTAssertEqual(tried(elsewhere?.extra), ["ax no_change", "ax_focus_key focus_elsewhere", "event no_change"])
    XCTAssertTrue(elsewhere?.detail.hasSuffix("; a click with method foreground is the way not tried") == true, elsewhere?.detail ?? "")
    // And a pointer event that ran out alone names no key: its plan has none.
    setUp()
    let event = error { try self.click("port") { $0.method = .event } }
    XCTAssertTrue(event?.detail.hasSuffix("; a click with method foreground is the way not tried") == true, event?.detail ?? "")
  }

  func testBorrowFocusGoesWithAClickOrPressOnARefUnderAutoOrAx() throws {
    func parse(_ extra: JSON) throws -> ActRequest {
      var raw: JSON = ["act": "click", "window": 7, "target": ["ref": "e1"], "borrow_focus": true]
      for (k, v) in extra { raw[k] = v }
      return try ActRequest.parse(Request(raw))
    }
    XCTAssertTrue(try parse([:]).borrowFocus)
    XCTAssertTrue(try parse(["act": "press", "method": "ax"]).borrowFocus)
    XCTAssertFalse(try ActRequest.parse(Request(["act": "click", "window": 7, "target": ["ref": "e1"]])).borrowFocus, "off unless asked for")
    // Nothing else writes keyboard focus on the caller's word: a point, a pointer event, the foreground, typing.
    let refused: [JSON] = [["target": ["point": ["x": 1, "y": 1]]], ["method": "event"], ["method": "foreground"],
                           ["act": "type", "text": "x"], ["act": "focus"], ["borrow_focus": "yes"], ["borrow_focus": 1]]
    for bad in refused {
      XCTAssertThrowsError(try parse(bad), "\(bad)") { XCTAssertEqual(($0 as? ScreenError)?.code, .badRequest) }
    }
    // Asked for nothing, it is no reason to refuse a call that takes none.
    XCTAssertFalse(try parse(["act": "type", "text": "x", "borrow_focus": false]).borrowFocus)
  }

  func testTheKeyGoesToTheControlOrNowhere() throws {
    // Keyboard focus is on the Clear button inside the picker, and the picker takes no focus itself. Space there
    // would clear the port.
    for guarded in [false, true] {
      setUp()
      mac.nodes["clear"] = NodeInfo(role: "AXButton", label: "Clear port", actions: ["AXPress"], frame: CGRect(x: 326, y: 282, width: 20, height: 20))
      mac.parents["clear"] = "port"
      inFront(focus: "clear")
      openPort(onPointer: true)
      var a = request("port")
      if guarded { a.expectedFacts = try runner.describe(a) }
      let r = try runner.act(a)
      XCTAssertTrue(keysDown.isEmpty, "guarded \(guarded): policy saw the picker, not the button inside it")
      XCTAssertTrue(mac.log.contains("focus port"), "the focus was asked for on the picker itself")
      XCTAssertEqual(tried(r), ["ax no_change", "ax_focus_key focus_elsewhere"])
      XCTAssertEqual(delivered(r), [true, false])
      XCTAssertEqual(r["method_used"] as? String, "event")
    }
  }

  func testFocusThatLandsOnAPartOfTheControlSendsNoKeyAndIsNoAnswer() throws {
    // The picker hands the focus it is given to the Clear button inside it. Nothing was activated, so the click
    // goes on as a pointer event, and Space never goes to that button.
    mac.nodes["clear"] = NodeInfo(role: "AXButton", label: "Clear port", actions: ["AXPress"], frame: CGRect(x: 326, y: 282, width: 20, height: 20))
    mac.parents["clear"] = "port"
    inFront(focus: "book")
    mac.onFocus = { [unowned self] _ in mac.focused = "clear" }
    openPort(onPointer: true)
    let r = try click("port")
    XCTAssertTrue(mac.log.contains("focus port"))
    XCTAssertTrue(keysDown.isEmpty)
    XCTAssertEqual(mouseDowns, 1)
    XCTAssertEqual(tried(r), ["ax no_change", "ax_focus_key focus_elsewhere"])
    XCTAssertEqual(r["method_used"] as? String, "event")
  }

  func testAControlThatDoesNotSayIsNeverCalledStillClosed() throws {
    // The Book button offers no press here and does not list AXExpanded. Asked outright it reads "not expanded",
    // like everything on the page: that says nothing, and the reply does not repeat it.
    mac.performResults["AXPress"] = .unsupported("AXError -25206")
    inFront(focus: "port")
    mac.onFocus = { [unowned self] _ in mac.focused = "trip" }
    let r = try click("book")
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual(r["method_used"] as? String, "ax_focus_key")
    XCTAssertEqual(r["effect"] as? String, "changed")
    XCTAssertEqual(r["basis"] as? [String], ["focus"])
    XCTAssertNil(r["still_closed"])
    XCTAssertEqual(mac.captures, 0)
  }

  func testFocusThatWentToAThirdPlaceEndsTheClick() throws {
    // The focus was asked for on the picker and the page put it somewhere else: the page did something.
    inFront(focus: "book")
    mac.onFocus = { [unowned self] _ in mac.focused = "trip" }
    let r = try click("port")
    XCTAssertTrue(mac.posted.isEmpty, "no key, and no pointer event after it")
    XCTAssertEqual(r["method_used"] as? String, "ax_focus_key")
    XCTAssertEqual(r["basis"] as? [String], ["focus"])
    XCTAssertEqual(r["still_closed"] as? Bool, true)
    XCTAssertEqual(tried(r), ["ax no_change"])
  }

  func testAKeyIsOnlySentWhereItWouldLandOnTheControl() throws {
    openPort(onPointer: true)
    func again(focus: String?) { mac.states["port"]!.expanded = false; mac.posted = []; mac.log = []; inFront(focus: focus) }
    // Another window of the app has the keyboard: nothing is focused and no key is sent.
    again(focus: "book")
    mac.keyWindow = 8
    var r = try click("port")
    XCTAssertFalse(mac.log.contains("focus port"))
    XCTAssertTrue(keysDown.isEmpty)
    XCTAssertEqual(tried(r), ["ax no_change", "ax_focus_key not_key_window"])
    XCTAssertEqual(r["method_used"] as? String, "event")

    // The keyboard goes to another window of the app as the focus is written.
    again(focus: "book")
    mac.keyWindow = 7
    mac.onFocus = { [unowned self] e in mac.focused = e; mac.keyWindow = 8 }
    r = try click("port")
    XCTAssertTrue(mac.log.contains("focus port"))
    XCTAssertTrue(keysDown.isEmpty, "the key would go to that window")
    XCTAssertEqual(tried(r), ["ax no_change", "ax_focus_key not_key_window"])

    // The control refuses the focus.
    again(focus: "book")
    mac.keyWindow = 7
    mac.onFocus = nil
    mac.refusesFocus = ["port"]
    r = try click("port")
    XCTAssertTrue(keysDown.isEmpty)
    XCTAssertEqual(tried(r), ["ax no_change", "ax_focus_key focus_refused"])

    // The focus is asked for and stays where it was.
    again(focus: "book")
    mac.refusesFocus = []
    r = try click("port")
    XCTAssertTrue(mac.log.contains("focus port"))
    XCTAssertTrue(keysDown.isEmpty, "a key goes to whatever has the focus")
    XCTAssertEqual(tried(r), ["ax no_change", "ax_focus_key focus_elsewhere"])

    // Focus is in a password field.
    again(focus: "port")
    mac.focusedSecure = { true }
    r = try click("port")
    XCTAssertTrue(keysDown.isEmpty)
    XCTAssertEqual(tried(r), ["ax no_change", "ax_focus_key secure_focus"])
  }

  /// An app that does not say which window has its keyboard, with a dialog of the app in front of the window. The
  /// dialog has the keys, so the key way is passed over with no focus written for it, as it is while another window
  /// of the app is the key window. With no dialog in front the same app's control is asked for the focus.
  func testNoKeyGoesToAControlBehindADialogOfAnAppThatNamesNoFocusedWindow() throws {
    openPort(onPointer: true)
    func again() { mac.states["port"]!.expanded = false; mac.posted = []; mac.log = []; inFront(focus: "book") }
    // What such an app says of its focus: its focused element, in window 7.
    mac.keyWindow = nil
    mac.keyFocusReply = KeyFocus(element: .id(7), focused: .none, main: .id(7), onScreen: [7, 9])
    let dialog = WindowInfo(id: 9, pid: 200, bundle: "com.example.browser", app: "Browser", title: "Leave this page?", frame: CGRect(x: 200, y: 200, width: 300, height: 120))
    again()
    mac.windows[9] = dialog; mac.frontToBack = [9, 7]; mac.blockerList = [Blocker(window: dialog, modal: true)]
    var r = try click("port")
    XCTAssertFalse(mac.log.contains("focus port"))
    XCTAssertTrue(keysDown.isEmpty)
    XCTAssertEqual(tried(r), ["ax no_change", "ax_focus_key not_key_window"])
    XCTAssertEqual(r["method_used"] as? String, "event")

    again()
    mac.windows[9] = nil; mac.frontToBack = [7]; mac.blockerList = []
    r = try click("port")
    XCTAssertTrue(mac.log.contains("focus port"))
    XCTAssertTrue(keysDown.isEmpty, "a key goes to whatever has the focus")
    XCTAssertEqual(tried(r), ["ax no_change", "ax_focus_key focus_elsewhere"])
  }

  /// A Fares button that offers no press: focus plus its key is the first way.
  private func fares() {
    mac.nodes["fares"] = NodeInfo(role: "AXButton", label: "Fares", frame: CGRect(x: 400, y: 320, width: 60, height: 24))
    mac.parents["fares"] = "page"
    mac.webArea.insert("fares")
    mac.states["fares"] = AXState(expanded: false)
    mac.listed["fares"] = ["AXExpanded", "ChromeAXNodeId"]
  }

  func testTheUserArrivingAfterTheFocusWriteStopsTheKey() {
    fares()
    inFront(focus: "book")
    mac.onFocus = { [unowned self] e in mac.focused = e; _ = leases.noteUserInput(window: 7, now: t0.addingTimeInterval(1), kind: "click") }
    let e = error { try self.click("fares") }
    XCTAssertEqual(e?.code, .userActive)
    XCTAssertTrue(mac.log.contains("focus fares"))
    XCTAssertTrue(mac.posted.isEmpty, "the key would go into what the user is doing")
    XCTAssertEqual(e?.retryable, false, "the focus write left the helper")
    XCTAssertEqual(e?.extra["took_focus"] as? Bool, false)
  }

  func testAKeyThatWentIsNotSafeToSendAgain() {
    fares()
    inFront(focus: "fares")
    mac.onPost = { [unowned self] event in
      if case .key(let k) = event, k.down { _ = leases.noteUserInput(window: 7, now: t0.addingTimeInterval(1), kind: "click") }
    }
    let e = error { try self.click("fares") }
    XCTAssertEqual(e?.code, .userActive, "the user arrived before the pointer event")
    XCTAssertEqual(keysDown, [49])
    XCTAssertFalse(mac.log.contains("focus fares"))
    XCTAssertEqual(mouseDowns, 0)
    XCTAssertEqual(e?.retryable, false, "Space went out")
  }

  // MARK: where a pointer event would land

  func testThePointerNeverClicksAPasswordField() {
    // Nothing above the note offers a press and no key activates a text: the pointer event is the only rung.
    let pw = NodeInfo(role: "AXTextField", subrole: "AXSecureTextField", frame: mac.nodes["note"]!.frame)
    mac.candidates = [("pw", pw, false, true, 7)]
    let e = error { try self.click("note") }
    XCTAssertEqual(e?.extra["reason"] as? String, "secure_field")
    XCTAssertEqual(e?.retryable, false, "the same call would be refused again")
    XCTAssertNil(e?.extra["cover"], "and nothing about it is named")
    XCTAssertEqual(mouseDowns, 0)
  }

  func testSomethingElseOverTheRefIsRefusedAndNamedWithItsRef() throws {
    // A link stretched over its card: the text is not in the link, and the link is what a click there reaches.
    let more = NodeInfo(role: "AXLink", label: "Island route", actions: ["AXPress"], frame: CGRect(x: 150, y: 236, width: 300, height: 60))
    mac.nodes["more"] = more
    mac.parents["more"] = "page"
    mac.candidates = [("more", more, false, false, 7)]
    let e = error { try self.click("note") }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.extra["reason"] as? String, "covered")
    XCTAssertEqual(e?.retryable, false, "nothing was sent, and the same call would be refused again")
    XCTAssertEqual(mouseDowns, 0)
    let cover = e?.extra["cover"] as? JSON
    XCTAssertEqual(cover?["role"] as? String, "link")
    XCTAssertEqual(cover?["label"] as? String, "Island route")
    let ref = try XCTUnwrap(cover?["ref"] as? String)
    XCTAssertEqual(try runner.refs.resolve(ref, window: 7), "more", "a ref to click it on purpose")
    XCTAssertTrue(e?.detail.hasPrefix("link \"Island route\" (\(ref)) is over the middle of staticText \"Sailings may change\"") == true, e?.detail ?? "")

    // What is there sits in a window that could not be read: it is named, with no ref for this window.
    mac.candidates = [("more", more, false, false, nil)]
    let unread = error { try self.click("note") }
    XCTAssertEqual(unread?.extra["reason"] as? String, "covered")
    XCTAssertNil((unread?.extra["cover"] as? JSON)?["ref"])
    XCTAssertEqual(mouseDowns, 0)
  }

  func testARefsOwnContentIsNoCoverHoweverDeep() throws {
    // A section whose middle is on a time twelve levels down inside it.
    mac.nodes["section"] = NodeInfo(role: "AXGroup", label: "Sailings", frame: CGRect(x: 150, y: 320, width: 400, height: 150))
    mac.nodes["time"] = NodeInfo(role: "AXStaticText", label: "07:40", frame: CGRect(x: 340, y: 390, width: 40, height: 16))
    mac.parents["section"] = "page"
    mac.webArea.insert("section")
    mac.listed["section"] = ["ChromeAXNodeId"]
    var above = "section"
    for i in 1...12 {
      mac.nodes["level\(i)"] = NodeInfo(role: "AXGroup", frame: mac.nodes["section"]!.frame)
      mac.parents["level\(i)"] = above
      above = "level\(i)"
    }
    mac.parents["time"] = above
    mac.candidates = [("time", mac.nodes["time"]!, false, false, 7)]
    let r = try click("section")
    XCTAssertEqual(mouseDowns, 1)
    XCTAssertEqual(r["method_used"] as? String, "event")
  }

  // MARK: something over the ref, the real pointer and a ladder that ran out

  /// A link stretched over the port picker: the picker is not in the link, and the link is what a click there reaches.
  private func coverThePort() {
    let more = NodeInfo(role: "AXLink", label: "Island route", actions: ["AXPress"], frame: CGRect(x: 150, y: 270, width: 300, height: 60))
    mac.nodes["more"] = more
    mac.parents["more"] = "page"
    mac.candidates = [("more", more, false, false, 7)]
  }
  /// The hold a click with the real pointer needs.
  private func holdTheForeground() {
    try! leases.set(Lease(id: "F", agent: Agent(name: "clara", colour: "#0a0"), window: nil, expires: t0.addingTimeInterval(60)))
  }
  private var realPointerEvents: Int { mac.log.filter { $0 == "fg-event" }.count }

  func testTheRealPointerNeverClicksWhatIsOverARef() throws {
    coverThePort()
    holdTheForeground()
    let e = error { try self.click("port") { $0.method = .foreground } }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.extra["reason"] as? String, "covered")
    XCTAssertEqual(e?.retryable, false, "nothing was sent, and the same call would be refused again")
    let cover = e?.extra["cover"] as? JSON
    XCTAssertEqual(cover?["role"] as? String, "link")
    XCTAssertEqual(cover?["label"] as? String, "Island route")
    let ref = try XCTUnwrap(cover?["ref"] as? String)
    XCTAssertEqual(try runner.refs.resolve(ref, window: 7), "more", "a ref to click it on purpose")
    let said = e?.detail ?? ""
    XCTAssertTrue(said.hasPrefix("link \"Island route\" (\(ref)) is over the middle of comboBox \"Port\""), said)
    XCTAssertTrue(said.contains("nothing was clicked"), said)
    XCTAssertEqual(realPointerEvents, 0)
    XCTAssertTrue(mac.posted.isEmpty)
    // Looked at before the window is brought forward: a click that is refused moves nothing.
    XCTAssertEqual(mac.front, 100)
    XCTAssertFalse(mac.log.contains("activate 200"), "\(mac.log)")
    XCTAssertFalse(mac.log.contains("raise 7"), "\(mac.log)")
  }

  func testTheRealPointerStillClicksARefThatNothingIsOver() throws {
    holdTheForeground()
    // The ref itself is what is under its middle.
    mac.candidates = [("port", mac.nodes["port"]!, false, false, 7)]
    let own = try click("port") { $0.method = .foreground }
    XCTAssertEqual(own["method_used"] as? String, "foreground")
    XCTAssertEqual(mouseDowns, 1)
    XCTAssertEqual(realPointerEvents, mac.posted.count, "every event went with the real pointer")
    // Accessibility has nothing to name there.
    mac.candidates = []
    mac.posted = []
    _ = try click("port") { $0.method = .foreground }
    XCTAssertEqual(mouseDowns, 1)
    // The link around a text is the text's own control, not something over it.
    mac.candidates = [("link", mac.nodes["link"]!, false, false, 7)]
    mac.posted = []
    _ = try click("text") { $0.method = .foreground }
    XCTAssertEqual(mouseDowns, 1)
  }

  func testOnlyAClickOnARefInsideAPageIsLookedAt() throws {
    coverThePort()
    holdTheForeground()
    // A drag from the picker is not a click: it goes whatever is over the picker's middle.
    _ = try click("port") { $0.op = .drag; $0.method = .foreground; $0.to = .point(CGPoint(x: 300, y: 250)) }
    XCTAssertEqual(mouseDowns, 1)
    // Outside web content a click in front goes as it always has.
    mac.webArea = []
    mac.posted = []
    _ = try click("port") { $0.method = .foreground }
    XCTAssertEqual(mouseDowns, 1)
    // A ref whose middle is off the window is refused for that, as before.
    mac.webArea = ["port"]
    mac.posted = []
    mac.nodes["port"]!.frame = CGRect(x: 900, y: 900, width: 200, height: 24)
    let off = error { try self.click("port") { $0.method = .foreground } }
    XCTAssertEqual(off?.code, .badRequest)
    XCTAssertNil(off?.extra["cover"])
    XCTAssertTrue(mac.posted.isEmpty)
  }

  func testARefCoveredOnlyAfterActivationGetsNoPointerClick() {
    mac.candidates = [("port", mac.nodes["port"]!, false, false, 7)]
    mac.onPause = { [unowned self] in
      if mac.log.contains("raise 7") { coverThePort() }
    }
    holdTheForeground()
    let e = error { try self.click("port") { $0.method = .foreground } }
    XCTAssertTrue(mac.log.contains("raise 7"))
    XCTAssertEqual(e?.extra["reason"] as? String, "covered")
    XCTAssertEqual(realPointerEvents, 0)
    XCTAssertTrue(mac.posted.isEmpty)
  }

  func testWhatAnotherWindowOfTheAppHidIsLookedAtOnceTheWindowIsForward() {
    // Another window of the browser is over the picker, so before the raise accessibility answers for that window.
    // Once this one is forward, a link in it turns out to be over the picker.
    let other = NodeInfo(role: "AXGroup", label: "Timetable", frame: CGRect(x: 120, y: 260, width: 300, height: 120))
    let more = NodeInfo(role: "AXLink", label: "Island route", actions: ["AXPress"], frame: CGRect(x: 150, y: 270, width: 300, height: 60))
    mac.nodes["more"] = more
    mac.parents["more"] = "page"
    mac.candidates = [("other", other, false, false, 9)]
    mac.onPause = { [unowned self] in
      if mac.log.contains("raise 7") { mac.candidates = [("more", more, false, false, 7)] }
    }
    holdTheForeground()
    let e = error { try self.click("port") { $0.method = .foreground } }
    XCTAssertEqual(e?.extra["reason"] as? String, "covered")
    XCTAssertEqual((e?.extra["cover"] as? JSON)?["label"] as? String, "Island route")
    XCTAssertEqual(e?.retryable, false)
    XCTAssertTrue(mac.log.contains("raise 7"), "the window came forward for the look")
    XCTAssertEqual(realPointerEvents, 0)
    XCTAssertTrue(mac.posted.isEmpty)
  }

  func testAPasswordFieldOverARefIsNotClickedAndNotNamed() throws {
    let pw = NodeInfo(role: "AXTextField", subrole: "AXSecureTextField", label: "Passphrase", frame: CGRect(x: 150, y: 270, width: 300, height: 60))
    mac.nodes["pw"] = pw
    mac.parents["pw"] = "page"
    mac.webArea.insert("pw")
    mac.candidates = [("pw", pw, false, true, 7)]
    holdTheForeground()
    let e = error { try self.click("port") { $0.method = .foreground } }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.extra["reason"] as? String, "secure_field")
    XCTAssertEqual(e?.retryable, false)
    XCTAssertNil(e?.extra["cover"], "and nothing about it is named")
    XCTAssertTrue(e?.detail.hasPrefix("a password field is over the middle of comboBox \"Port\"") == true, e?.detail ?? "")
    XCTAssertFalse(e?.detail.contains("Passphrase") == true, e?.detail ?? "")
    XCTAssertEqual(realPointerEvents, 0)
    // Named by its own ref, the field is clicked as before.
    _ = try click("pw") { $0.method = .foreground }
    XCTAssertEqual(mouseDowns, 1)
  }

  // MARK: the clicks the ladder does not take

  /// The clicks on a ref that go to its middle as pointer events with no way before them: a right, a double and a
  /// modified click, under auto and under event, and a press that is sent as events.
  private var pointerOnly: [(kind: String, downs: Int, edit: (inout ActRequest) -> Void)] {
    [("right, auto", 1, { $0.button = .right }), ("right, event", 1, { $0.button = .right; $0.method = .event }),
     ("double, auto", 2, { $0.count = 2 }), ("double, event", 2, { $0.count = 2; $0.method = .event }),
     ("shift, auto", 1, { $0.mods = [.shift] }), ("cmd, event", 1, { $0.mods = [.cmd]; $0.method = .event }),
     ("a double press, event", 2, { $0.op = .press; $0.count = 2; $0.method = .event })]
  }

  func testARightDoubleOrModifiedClickOnARefIsLookedAtBeforeItsPointerEvents() throws {
    for (kind, downs, edit) in pointerOnly {
      // A link stretched over the picker: the events would go to the link.
      setUp(); coverThePort()
      let e = error { try self.click("port", edit) }
      XCTAssertEqual(e?.code, .failed, kind)
      XCTAssertEqual(e?.extra["reason"] as? String, "covered", kind)
      XCTAssertEqual(e?.retryable, false, "\(kind): nothing was sent, and the same call would be refused again")
      XCTAssertEqual(e?.extra["input_sent"] as? Bool, false, kind)
      let cover = e?.extra["cover"] as? JSON
      XCTAssertEqual(cover?["role"] as? String, "link", kind)
      XCTAssertEqual(cover?["label"] as? String, "Island route", kind)
      let ref = try XCTUnwrap(cover?["ref"] as? String, kind)
      XCTAssertEqual(try runner.refs.resolve(ref, window: 7), "more", "\(kind): a ref to click it on purpose")
      let said = e?.detail ?? ""
      XCTAssertTrue(said.hasPrefix("link \"Island route\" (\(ref)) is over the middle of comboBox \"Port\""), "\(kind): \(said)")
      XCTAssertTrue(said.contains("nothing was clicked"), "\(kind): \(said)")
      XCTAssertTrue(mac.posted.isEmpty, "\(kind): \(mac.posted)")
      XCTAssertEqual(mac.front, 100, "\(kind): nothing came forward")

      // With the picker itself under its middle, or a part of it, the events go as they did.
      for own in ["port", "arrow"] {
        setUp()
        mac.nodes["arrow"] = NodeInfo(role: "AXButton", label: "Show ports", frame: CGRect(x: 330, y: 280, width: 20, height: 24))
        mac.parents["arrow"] = "port"
        mac.candidates = [(own, mac.nodes[own]!, false, false, 7)]
        let r = try click("port", edit)
        XCTAssertEqual(r["method_used"] as? String, "event", "\(kind), \(own)")
        XCTAssertEqual(mouseDowns, downs, "\(kind), \(own)")
      }
    }
    // A right click under method ax is a pointer event in a page as well, where AXShowMenu would open the browser's
    // own menu: it is looked at like the others.
    setUp(); coverThePort()
    mac.nodes["port"] = NodeInfo(role: "AXComboBox", label: "Port", actions: ["AXPress", "AXShowMenu"], frame: CGRect(x: 150, y: 280, width: 200, height: 24))
    let menu = error { try self.click("port") { $0.button = .right; $0.method = .ax } }
    XCTAssertEqual(menu?.extra["reason"] as? String, "covered")
    XCTAssertTrue(mac.posted.isEmpty)
    // Outside web content a ref is not looked at this way: the click goes to it as it did.
    setUp(); coverThePort()
    mac.webArea.remove("port")
    _ = try click("port") { $0.button = .right }
    XCTAssertEqual(mouseDowns, 1)
  }

  func testARightDoubleOrModifiedClickOnARefNeverLandsOnAPasswordField() throws {
    let pw = NodeInfo(role: "AXTextField", subrole: "AXSecureTextField", label: "Passphrase", frame: CGRect(x: 150, y: 270, width: 300, height: 60))
    let box = NodeInfo(role: "AXGroup", label: "Sign in", frame: CGRect(x: 140, y: 260, width: 320, height: 80))
    // The field is what is under the middle of the picker: alone, or behind the group it stands in.
    let found: [(what: String, under: [(element: String, info: NodeInfo, selectable: Bool, focusable: Bool, window: UInt32?)])] = [
      ("the field", [("pw", pw, false, true, 7)]),
      ("the field behind its group", [("box", box, false, false, 7), ("pw", pw, false, true, 7)]),
    ]
    for (kind, _, edit) in pointerOnly {
      for (what, under) in found {
        setUp()
        mac.nodes["pw"] = pw; mac.nodes["box"] = box
        mac.parents["pw"] = "box"; mac.parents["box"] = "page"
        mac.webArea.formUnion(["pw", "box"])
        mac.candidates = under
        let e = error { try self.click("port", edit) }
        XCTAssertEqual(e?.code, .failed, "\(kind), \(what)")
        XCTAssertEqual(e?.extra["reason"] as? String, "secure_field", "\(kind), \(what)")
        XCTAssertEqual(e?.retryable, false, "\(kind), \(what)")
        XCTAssertEqual(e?.extra["input_sent"] as? Bool, false, "\(kind), \(what)")
        XCTAssertNil(e?.extra["cover"], "\(kind), \(what): nothing about it is named")
        XCTAssertFalse(e?.detail.contains("Passphrase") == true, "\(kind), \(what): \(e?.detail ?? "")")
        XCTAssertTrue(e?.detail.contains("nothing was clicked") == true, "\(kind), \(what): \(e?.detail ?? "")")
        XCTAssertTrue(mac.posted.isEmpty, "\(kind), \(what): \(mac.posted)")
      }
      // The field named by its own ref gets none of these either, as it gets no pointer event from a plain click: in
      // a page no pointer event goes into a password field. Focus, text and a value written by its ref are the ways.
      setUp()
      mac.nodes["pw"] = pw
      mac.parents["pw"] = "page"
      mac.webArea.insert("pw")
      mac.candidates = [("pw", pw, false, true, 7)]
      let own = error { try self.click("pw", edit) }
      XCTAssertEqual(own?.extra["reason"] as? String, "secure_field", "\(kind), the field by its own ref")
      XCTAssertEqual(own?.extra["input_sent"] as? Bool, false, "\(kind), the field by its own ref")
      XCTAssertTrue(mac.posted.isEmpty, "\(kind), the field by its own ref: \(mac.posted)")
    }
  }

  func testARunOutWithSomethingOverTheRefNamesItAndNotTheForeground() throws {
    // In the background the press changes nothing and no key is sent. The pointer event is not sent either: a link
    // is over the picker's middle, and the real pointer would click that link too.
    coverThePort()
    let e = error { try self.click("port") }
    XCTAssertEqual(e?.code, .failed, "not needs_foreground")
    XCTAssertEqual(e?.extra["reason"] as? String, "covered")
    XCTAssertEqual(e?.retryable, false)
    XCTAssertEqual(tried(e?.extra), ["ax no_change", "ax_focus_key not_in_front", "event covered"])
    XCTAssertEqual(delivered(e?.extra), [true, false, false], "and it still says that a press went out")
    let cover = e?.extra["cover"] as? JSON
    XCTAssertEqual(cover?["label"] as? String, "Island route")
    let ref = try XCTUnwrap(cover?["ref"] as? String)
    XCTAssertEqual(try runner.refs.resolve(ref, window: 7), "more")
    let said = e?.detail ?? ""
    XCTAssertTrue(said.hasPrefix("a press was delivered to comboBox \"Port\" and nothing in the window changed: it still reads closed. link \"Island route\" (\(ref)) is over the middle of comboBox \"Port\""), said)
    XCTAssertTrue(said.contains("none was sent"), said)
    XCTAssertFalse(said.contains("foreground"), said)
    XCTAssertEqual(e?.extra["took_focus"] as? Bool, false)
    XCTAssertEqual(presses.count, 1)
    XCTAssertEqual(mouseDowns, 0)

    // Method ax asked for no pointer click, so it does not look where one would land, and names none: the key is
    // the way it has left.
    mac.log = []
    let ax = error { try self.click("port") { $0.method = .ax } }
    XCTAssertEqual(ax?.code, .needsForeground)
    XCTAssertEqual(ax?.extra["reason"] as? String, "still_closed")
    XCTAssertNil(ax?.extra["cover"])
    XCTAssertTrue(ax?.detail.hasSuffix("; the way not tried is focus plus its key, which was left out because Browser was not in front") == true, ax?.detail ?? "")
    XCTAssertFalse(ax?.detail.contains("foreground") == true, ax?.detail ?? "")

    // Allowed by the caller, the key goes although the link is over the picker, and no pointer event does.
    setUp()
    try holdFront()
    coverThePort()
    mac.onFocus = { [unowned self] e in mac.focused = e }
    openPort(onKey: 125)
    let r = try click("port") { $0.borrowFocus = true }
    XCTAssertEqual(r["method_used"] as? String, "ax_focus_key")
    XCTAssertEqual(tried(r), ["ax no_change"])
    XCTAssertEqual(keysDown, [125])
    XCTAssertEqual(mouseDowns, 0)
  }

  func testARunOutAfterTwoDeliveriesLooksUnderTheRefBeforeItNamesTheForeground() {
    // In front the press and the key are both delivered and change nothing, so the pointer event is never reached
    // and nothing has looked at what is over the picker.
    inFront(focus: "port")
    coverThePort()
    let e = error { try self.click("port") }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.extra["reason"] as? String, "covered")
    XCTAssertEqual(e?.retryable, false)
    XCTAssertEqual(tried(e?.extra), ["ax no_change", "ax_focus_key no_change"])
    XCTAssertEqual(delivered(e?.extra), [true, true])
    XCTAssertEqual((e?.extra["cover"] as? JSON)?["label"] as? String, "Island route")
    let said = e?.detail ?? ""
    XCTAssertTrue(said.hasPrefix("a press and focus plus its key were delivered to comboBox \"Port\" and nothing in the window changed"), said)
    XCTAssertTrue(said.contains("is over the middle of comboBox \"Port\""), said)
    XCTAssertFalse(said.contains("foreground"), said)
    XCTAssertEqual(mouseDowns, 0)

    // With nothing over it, the foreground is still the way not tried.
    mac.candidates = []
    mac.log = []
    let clear = error { try self.click("port") }
    XCTAssertEqual(clear?.code, .needsForeground)
    XCTAssertEqual(clear?.extra["reason"] as? String, "still_closed")
    XCTAssertNil(clear?.extra["cover"])
    XCTAssertTrue(clear?.detail.hasSuffix("a click with method foreground is the way not tried") == true, clear?.detail ?? "")

    // A ref whose middle is off the window has no place a pointer click could go to: nothing is looked at there.
    coverThePort()
    mac.nodes["port"]!.frame = CGRect(x: 900, y: 900, width: 200, height: 24)
    let off = error { try self.click("port") }
    XCTAssertEqual(off?.extra["reason"] as? String, "still_closed")
    XCTAssertNil(off?.extra["cover"])
  }

  func testAPlainTextIsStillClickedByAPointerEvent() throws {
    mac.candidates = [("note", mac.nodes["note"]!, false, false, 7)]
    let r = try click("note")
    XCTAssertEqual(mouseDowns, 1)
    XCTAssertTrue(presses.isEmpty)
    XCTAssertEqual(r["method_used"] as? String, "event")
    // A text does not say whether it is open, so the ladder does not watch it: it is judged as any pointer click
    // is, by the picture before and after.
    XCTAssertEqual(r["effect"] as? String, "no_effect")
    XCTAssertEqual(r["basis"] as? [String], ["pixels"])
    XCTAssertNil(r["still_closed"])
    XCTAssertNil(r["tried"])
    XCTAssertNil(r["fallback"], "it was the first rung, not a fallback")
  }

  func testNothingAccessibilityCanDoIsACertainRefusalThatNamesTheWayThatWorks() {
    let e = error { try self.click("note") { $0.method = .ax } }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.extra["reason"] as? String, "unsupported_action")
    XCTAssertEqual(e?.retryable, false, "the same call would be refused again")
    XCTAssertTrue(e?.detail.contains("method auto or event sends a pointer event") == true, e?.detail ?? "")
    XCTAssertTrue(mac.posted.isEmpty)

    // A press the app refused outright, with no key to fall back on under method ax.
    mac.nodes["text"]!.actions = ["AXPress"]
    mac.performResults["AXPress"] = .unsupported("AXError -25206")
    let refused = error { try self.click("text") { $0.method = .ax } }
    XCTAssertEqual(refused?.code, .failed)
    XCTAssertEqual(refused?.extra["reason"] as? String, "unsupported_action")
    XCTAssertEqual(refused?.retryable, false)
    XCTAssertTrue(refused?.detail.contains("not supported here") == true, refused?.detail ?? "")
    XCTAssertTrue(mac.posted.isEmpty)

    // The same on a control with a key, in the background: the key was never sent, and all it lacked is the front.
    // That is no certain refusal: in front the same click sends the key.
    let keyless = error { try self.click("port") { $0.method = .ax } }
    XCTAssertEqual(keyless?.code, .needsForeground)
    XCTAssertEqual(keyless?.extra["reason"] as? String, "not_in_front")
    XCTAssertEqual(keyless?.retryable, true)
    XCTAssertEqual(tried(keyless?.extra), ["ax refused", "ax_focus_key not_in_front"])
    XCTAssertTrue(keyless?.detail.hasPrefix("nothing pressed comboBox \"Port\" through accessibility (ax refused, ax_focus_key not_in_front)") == true, keyless?.detail ?? "")
    XCTAssertTrue(mac.posted.isEmpty)
  }

  func testAKeyThatWouldGoIntoAPasswordFieldIsACertainRefusal() {
    // In front, the press refused outright, and the keyboard in a password field: no key, and under method ax
    // there is no other way.
    inFront(focus: "port")
    mac.performResults["AXPress"] = .unsupported("AXError -25206")
    mac.focusedSecure = { true }
    let secure = error { try self.click("port") { $0.method = .ax } }
    XCTAssertEqual(secure?.code, .failed)
    XCTAssertEqual(secure?.extra["reason"] as? String, "secure_field")
    XCTAssertEqual(secure?.retryable, false)
    XCTAssertEqual(tried(secure?.extra), ["ax refused", "ax_focus_key secure_focus"])
    XCTAssertTrue(secure?.detail.contains("no key was sent") == true, secure?.detail ?? "")
    XCTAssertEqual(secure?.extra["took_focus"] as? Bool, false)
    XCTAssertTrue(mac.posted.isEmpty)
  }

  func testARefOffTheWindowOrWithNoPlaceInItIsRefusedForThePointer() {
    mac.nodes["note"]!.frame = CGRect(x: 900, y: 900, width: 40, height: 20)
    let off = error { try self.click("note") { $0.method = .event } }
    XCTAssertEqual(off?.code, .badRequest)
    XCTAssertEqual(off?.extra["reason"] as? String, "outside_window", "a refusal that sent nothing says why")
    XCTAssertEqual(off?.retryable, false)
    XCTAssertTrue(mac.posted.isEmpty)

    mac.nodes["note"]!.frame = nil
    let nowhere = error { try self.click("note") }
    XCTAssertEqual(nowhere?.code, .badRequest)
    XCTAssertEqual(nowhere?.extra["reason"] as? String, "no_position")
    XCTAssertEqual(nowhere?.retryable, false)
    XCTAssertTrue(mac.posted.isEmpty)
  }

  func testAColumnHeaderInAPageIsStillJudgedByItsSort() throws {
    mac.nodes["departs"] = NodeInfo(role: "AXButton", label: "Departs", actions: ["AXPress"], frame: CGRect(x: 400, y: 200, width: 80, height: 20))
    mac.parents["departs"] = "page"
    mac.webArea.insert("departs")
    mac.headers["departs"] = ColumnHeaderState(rows: ["row0", "row1"], rowText: [["07:40"], ["09:10"]])
    mac.onPress = { [unowned self] e in mac.headers[e] = ColumnHeaderState(rows: ["row0", "row1"], rowText: [["09:10"], ["07:40"]]) }
    let r = try click("departs")
    XCTAssertEqual(r["column_header"] as? Bool, true)
    XCTAssertEqual(r["effect"] as? String, "changed", "the rows changed places")
    XCTAssertEqual(presses, ["perform departs AXPress"])
  }

  // MARK: a click by point on a canvas

  /// A seating plan drawn on a canvas, and a click at one seat on it.
  private func seat(_ edit: (inout ActRequest) -> Void = { _ in }) -> ActRequest {
    let plan = NodeInfo(role: "AXImage", label: "Seating plan", actions: ["AXPress"], frame: CGRect(x: 380, y: 200, width: 300, height: 180))
    mac.nodes["plan"] = plan
    mac.parents["plan"] = "page"
    mac.webArea.insert("plan")
    mac.listed["plan"] = ["ChromeAXNodeId"]
    mac.candidates = [("plan", plan, false, false, 7), ("page", mac.nodes["page"]!, false, false, 7)]
    var a = ActRequest(op: .click, window: 7); a.lease = "L"
    a.target = .point(CGPoint(x: 400, y: 200))
    edit(&a)
    return a
  }

  func testAPointOnACanvasGoesAsAPointerEventAtThatPoint() throws {
    let r = try runner.act(seat())
    XCTAssertTrue(presses.isEmpty, "a press would land in the middle of the plan, whichever seat was meant")
    let downs: [CGPoint] = mac.posted.compactMap { if case .mouse(.down, _, let global, _, _, _) = $0 { return global }; return nil }
    XCTAssertEqual(downs, [CGPoint(x: 500, y: 300)])
    XCTAssertEqual(r["method_used"] as? String, "event")
    XCTAssertNil(r["picked"])
  }

  func testAPictureOfAPageThatNamesItsSourceKeepsItsPress() throws {
    // An img with a click handler: it lists AXURL, which a canvas does not.
    let a = seat()
    mac.listed["plan"] = ["AXURL", "ChromeAXNodeId"]
    let r = try runner.act(a)
    XCTAssertEqual(presses, ["perform plan AXPress"])
    XCTAssertTrue(mac.posted.isEmpty, "a pointer event is what a page in the background drops")
    XCTAssertEqual(r["method_used"] as? String, "ax")
    XCTAssertEqual(r["picked"] as? String, "image \"Seating plan\"")
  }

  func testMethodAxRefusesAPointOnACanvasInsteadOfPressingIt() {
    let e = error { try self.runner.act(self.seat { $0.method = .ax }) }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertTrue(e?.detail.contains("nothing actionable under that point") == true, e?.detail ?? "")
    XCTAssertTrue(presses.isEmpty)
    XCTAssertTrue(mac.posted.isEmpty)
  }

  func testAnAppsOwnImageIsStillPressedByPoint() throws {
    let a = seat()
    mac.webArea.remove("plan")
    let r = try runner.act(a)
    XCTAssertEqual(presses, ["perform plan AXPress"])
    XCTAssertTrue(mac.posted.isEmpty)
    XCTAssertEqual(r["method_used"] as? String, "ax")
    XCTAssertEqual(r["picked"] as? String, "image \"Seating plan\"")
  }

  // MARK: a click by point on several controls combined into one element

  /// A chat message whose buttons SwiftUI combined into one element in a list row, and a click at one of them.
  private func message(role: String = "AXStaticText", named: [String] = ["Name:Profile", "Name:0:03", "Name:Open Thread"],
                       _ edit: (inout ActRequest) -> Void = { _ in }) -> ActRequest {
    let info = NodeInfo(role: role, label: "Robin, a message", actions: ["AXPress"] + named, frame: CGRect(x: 380, y: 200, width: 300, height: 180))
    let row = NodeInfo(role: "AXRow", frame: CGRect(x: 380, y: 200, width: 300, height: 180))
    mac.nodes["message"] = info
    mac.nodes["row"] = row
    mac.parents["message"] = "row"
    mac.candidates = [("message", info, false, false, 7), ("row", row, true, false, 7)]
    var a = ActRequest(op: .click, window: 7); a.lease = "L"
    a.target = .point(CGPoint(x: 400, y: 200))
    edit(&a)
    return a
  }
  private var downs: [CGPoint] { mac.posted.compactMap { if case .mouse(.down, _, let global, _, _, _) = $0 { return global }; return nil } }

  func testAPointOnCombinedControlsGoesAsAPointerEventAtThatPoint() throws {
    for role in ["AXStaticText", "AXHeading", "AXButton"] {
      mac.posted = []
      let r = try runner.act(message(role: role))
      XCTAssertTrue(presses.isEmpty, "a press is the first control, whichever was meant")
      XCTAssertEqual(downs, [CGPoint(x: 500, y: 300)], role)
      XCTAssertEqual(r["method_used"] as? String, "event")
      XCTAssertNil(r["picked"], "nor is the row around it selected")
    }
  }

  func testMethodAxRefusesAPointOnCombinedControls() {
    let e = error { try self.runner.act(self.message { $0.method = .ax }) }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.extra["reason"] as? String, "unsupported_action")
    XCTAssertTrue(presses.isEmpty)
    XCTAssertTrue(mac.posted.isEmpty)
  }

  func testAPointOnAnOrdinaryControlIsStillPressed() throws {
    // No named action, a role that is one control, a toolbar button with the actions AppKit gives it, and a page.
    let toolbar = message(role: "AXButton", named: ["Name:Move next", "Name:Remove from Toolbar"])
    mac.nodes["bar"] = NodeInfo(role: "AXToolbar")
    mac.parents["message"] = "bar"
    _ = try runner.act(toolbar)
    _ = try runner.act(message(named: []))
    _ = try runner.act(message(role: "AXRadioButton", named: ["Name:close tab"]))
    let page = message()
    mac.webArea.insert("message")
    _ = try runner.act(page)
    XCTAssertEqual(presses, Array(repeating: "perform message AXPress", count: 4))
    XCTAssertTrue(mac.posted.isEmpty)
  }

  // MARK: WebKit first-mouse gating on the pointer rung

  func testAWebKitPageBehindSkipsThePointerRungAsFirstMouse() throws {
    // Strip ChromeAXNodeId so the fixture models a WebKit browser (Safari) that is not in front.
    for e in ["link", "text", "note", "port", "book", "trip"] { mac.listed[e]?.remove("ChromeAXNodeId") }

    // 1. A non-pressable ref (e.g. staticText inside a React delegated div): only the pointer rung exists,
    //    and under method auto it fails fast with needs_foreground (reason: first_mouse, retryable: true).
    let noteErr = error { try self.click("note") }
    XCTAssertEqual(noteErr?.code, .needsForeground)
    XCTAssertEqual(noteErr?.extra["reason"] as? String, "first_mouse")
    XCTAssertEqual(noteErr?.retryable, true)
    XCTAssertEqual(noteErr?.extra["input_sent"] as? Bool, false)
    XCTAssertEqual(mouseDowns, 0)

    // 2. A pressable ref whose AXPress succeeds still works in the background with zero focus steal.
    let ok = try click("book")
    XCTAssertEqual(ok["method_used"] as? String, "ax")
    XCTAssertEqual(presses, ["perform book AXPress"])
    XCTAssertEqual(mouseDowns, 0)

    // 3. A closed opening widget whose AXPress did nothing skips both focusKey (not_in_front) and pointer
    //    (first_mouse), ending as still_closed without posting a doomed background click.
    mac.log = []
    let closedErr = error { try self.click("port") }
    XCTAssertEqual(closedErr?.code, .needsForeground)
    XCTAssertEqual(closedErr?.extra["reason"] as? String, "still_closed")
    XCTAssertEqual(closedErr?.retryable, false, "a press was delivered")
    XCTAssertEqual(tried(closedErr?.extra), ["ax no_change", "ax_focus_key not_in_front", "event first_mouse"])
    XCTAssertEqual(delivered(closedErr?.extra), [true, false, false])
    XCTAssertEqual(mouseDowns, 0)

    // 4. Explicit method event still posts the pointer event (plumbing unchanged).
    let ev = try click("note") { $0.method = .event }
    XCTAssertEqual(ev["method_used"] as? String, "event")
    XCTAssertEqual(mouseDowns, 1)

    // 5. When the WebKit window is frontmost and key, method auto sends the pointer event normally.
    setUp()
    for e in ["link", "text", "note", "port", "book", "trip"] { mac.listed[e]?.remove("ChromeAXNodeId") }
    inFront()
    let front = try click("note")
    XCTAssertEqual(front["method_used"] as? String, "event")
    XCTAssertEqual(mouseDowns, 1)
  }
}
