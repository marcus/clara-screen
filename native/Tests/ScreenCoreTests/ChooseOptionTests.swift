import XCTest
@testable import ScreenCore

/// A dropdown made of plain values: what it shows, what it offers once open, what a filter leaves.
final class FakeDropdown: OptionDriver {
  var value: String
  var all: [String]
  var listsWhileClosed = false
  var searchable = false
  var freeText = false                  // a field: it shows whatever is typed, and lists nothing
  var opensAt = "ax_press"
  var needsFront = false                // its list is a menu: left closed, and the flow is told why
  var choosingSetsValue = true
  var staysListed = false               // a press leaves the list as it was
  var staysOpen = false                 // nothing closes it again
  var chosenRow: Int?                   // an option that reads as chosen though the control shows nothing
  var failChoosing: ScreenError?        // the option took nothing: thrown before anything is sent
  var failAfterSending: ScreenError?    // something went wrong once the step that may have chosen was out
  var putsBack = true                   // text typed into the field can be taken out again
  var disabled: Set<Int> = []           // entries that cannot be chosen: a disabled option, a group's title
  private(set) var chose: Int?          // the place in the list of the option that was sent
  var isOpen = false
  var filterText: String?
  var log: [String] = []
  private(set) var opened = ""
  private(set) var heldBack: ScreenError?
  private(set) var sent = false
  private var typedFrom: String?

  init(value: String = "", options: [String]) { self.value = value; all = options }

  func current() -> String { value }
  func options() -> [String] {
    guard isOpen || listsWhileClosed else { return [] }
    if searchable {
      guard let f = filterText else { return [] }          // a searchable list shows nothing until something is typed
      return all.filter { $0.lowercased().contains(f.lowercased()) }
    }
    return all
  }
  func isChosen(_ index: Int) -> Bool { chosenRow == index }
  func isDisabled(_ index: Int) -> Bool { disabled.contains(index) }
  func open() throws -> Bool {
    log.append("open")
    if needsFront {
      heldBack = ScreenError(.needsForeground, "the list opens as a menu.", extra: ["reason": "opens_menu"])
      return false
    }
    isOpen = true; opened = opensAt
    return true
  }
  func filter(_ text: String) throws -> String? {
    log.append("filter:\(text)")
    if freeText { typedFrom = value; value = text; return "typed" }
    guard searchable else { return nil }
    filterText = text
    return "typed"
  }
  func choose(_ index: Int) throws -> String {
    let label = options()[index]
    log.append("choose:\(label)")
    if let failChoosing { throw failChoosing }
    sent = true; chose = index
    if let failAfterSending { throw failAfterSending }
    if choosingSetsValue { value = label }
    if !staysListed { isOpen = false; listsWhileClosed = false }
    return "ax_press"
  }
  func dismiss(afterChoice: Bool) -> Bool {
    log.append(afterChoice ? "dismiss" : "close")
    if !afterChoice, let old = typedFrom, putsBack { value = old }
    typedFrom = nil
    if !staysOpen { isOpen = false }
    return !isOpen
  }
  func pause(_ ms: Int) {}
}

final class ChooseOptionTests: XCTestCase {
  func refusal(_ f: () throws -> Any) -> ScreenError? {
    do { _ = try f(); return nil } catch { return error as? ScreenError }
  }

  // MARK: the match rule

  func testTheOptionMeantIsTheEqualOneThenTheOnlyPrefixThenTheOnlyContaining() {
    let opts = ["Standard", "Standard Plus", "Night boat", "Day return only"]
    XCTAssertEqual(OptionMatch.pick("standard", among: opts), .one(0), "equal wins over the longer one")
    XCTAssertEqual(OptionMatch.pick("  STANDARD  plus ", among: opts), .one(1), "case and spacing aside")
    XCTAssertEqual(OptionMatch.pick("nig", among: opts), .one(2))
    XCTAssertEqual(OptionMatch.pick("only", among: opts), .one(3))
    XCTAssertEqual(OptionMatch.pick("stand", among: opts), .ambiguous([0, 1]))
    XCTAssertEqual(OptionMatch.pick("n", among: opts), .one(2), "only one starts with it, though others contain it")
    XCTAssertEqual(OptionMatch.pick("owner", among: opts), .none)
    XCTAssertEqual(OptionMatch.pick("", among: opts), .none)
    XCTAssertEqual(OptionMatch.pick("   ", among: opts), .none)
    XCTAssertEqual(OptionMatch.pick("x", among: []), .none)
  }

  func testAnExactNameWinsOverOneThatDiffersOnlyInCase() {
    let opts = ["harbor loop", "Harbor Loop", "Harbor Loop"]
    XCTAssertEqual(OptionMatch.pick("harbor loop", among: opts), .one(0), "the one written exactly so")
    XCTAssertEqual(OptionMatch.pick("Harbor Loop", among: opts), .ambiguous([1, 2]), "two options with one name are not a choice")
    XCTAssertEqual(OptionMatch.pick("HARBOR LOOP", among: opts), .ambiguous([0, 1, 2]))
  }

  func testTypographicPunctuationIsTypedPlain() {
    XCTAssertEqual(OptionMatch.pick("Captain's table", among: ["Captain\u{2019}s table", "Deck"]), .one(0))
    XCTAssertEqual(OptionMatch.pick("Wi-Fi lounge", among: ["Wi\u{2011}Fi\u{00A0}lounge"]), .one(0))
    XCTAssertTrue(OptionMatch.isCurrent(" night  crossing ", "Night Crossing"))
    XCTAssertFalse(OptionMatch.isCurrent("", ""), "a control that shows nothing is on no option")
  }

  func testNamedInFullLeavesOutThePartialRanks() {
    let opts = ["Delete account", "Keep account"]
    XCTAssertEqual(OptionMatch.pick("Del", among: opts), .one(0))
    XCTAssertEqual(OptionMatch.pick("Del", among: opts, exact: true), .none)
    XCTAssertEqual(OptionMatch.pick("account", among: opts, exact: true), .none)
    XCTAssertEqual(OptionMatch.pick("delete  ACCOUNT", among: opts, exact: true), .one(0))
  }

  // MARK: the flow

  func testAlreadyChosenSendsNothing() throws {
    let d = FakeDropdown(value: "Standard", options: ["Standard", "Night boat"])
    let out = try OptionFlow.run(d, want: "standard")
    XCTAssertEqual(out.effect, .noEffect)
    XCTAssertEqual(out.delivery, "none")
    XCTAssertTrue(out.already)
    XCTAssertTrue(out.verified)
    XCTAssertTrue(d.log.isEmpty, "nothing was opened, typed or pressed")
    XCTAssertEqual(out.json["already"] as? Bool, true)
    XCTAssertEqual(out.json["value_after"] as? String, "Standard")
  }

  func testAPopUpThatListsItsItemsIsChosenWithoutOpening() throws {
    let d = FakeDropdown(value: "Night boat", options: ["Standard", "Night boat"]); d.listsWhileClosed = true
    let out = try OptionFlow.run(d, want: "Standard")
    XCTAssertEqual(d.log, ["choose:Standard", "dismiss"])
    XCTAssertEqual(out.effect, .changed)
    XCTAssertTrue(out.verified)
    XCTAssertTrue(out.opened.isEmpty)
    XCTAssertEqual(out.valueAfter, "Standard")
    XCTAssertNil(out.json["opened"])
    XCTAssertNil(out.json["closed"], "said only when something is still open")
  }

  func testAListIsOpenedAndTheOptionChosen() throws {
    let d = FakeDropdown(value: "No berth", options: ["Standard", "Outside cabin"]); d.opensAt = "ax_show_menu"
    let out = try OptionFlow.run(d, want: "Outside cabin")
    XCTAssertEqual(d.log, ["open", "choose:Outside cabin", "dismiss"])
    XCTAssertEqual(out.opened, "ax_show_menu")
    XCTAssertEqual(out.delivery, "ax_press")
    XCTAssertEqual(out.chosen, "Outside cabin")
    XCTAssertFalse(out.filtered)
    XCTAssertEqual(out.effect, .changed)
    XCTAssertTrue(out.closed)
  }

  func testASearchableComboBoxIsFiltered() throws {
    // Nothing is listed until something is typed.
    let d = FakeDropdown(options: ["Pier 4 - Standard", "Pier 4 - Night boat", "Other"]); d.searchable = true
    let out = try OptionFlow.run(d, want: "Pier 4 - Standard")
    XCTAssertEqual(d.log, ["open", "filter:Pier 4 - Standard", "choose:Pier 4 - Standard", "dismiss"])
    XCTAssertTrue(out.filtered)
    XCTAssertTrue(out.verified)
    XCTAssertEqual(out.json["filtered"] as? Bool, true)
  }

  func testTextThatAFieldShowsBecauseItWasTypedIsNotAChoice() {
    // A field takes any text. Typing "Standard" into one that lists nothing chose no option: set_field does that.
    let d = FakeDropdown(value: "", options: []); d.freeText = true
    let e = refusal { try OptionFlow.run(d, want: "Standard", waitMs: 200) }
    XCTAssertEqual(e?.extra["reason"] as? String, "option_not_found")
    XCTAssertEqual(e?.extra["options"] as? [String], [])
    XCTAssertTrue(e?.detail.contains("the control listed no options") == true, e?.detail ?? "")
    XCTAssertEqual(d.value, "", "the text is taken out again")
    XCTAssertEqual(d.log, ["open", "filter:Standard", "close"])
  }

  func testAListThatOnlyOpensAsAMenuIsLeftClosedAndNothingIsSent() {
    // Its options cannot be read while it is closed, and opening it takes the keyboard: that is the answer. No key
    // goes into the closed list to try its options one by one.
    let d = FakeDropdown(value: "One way", options: ["One way", "Seaside return", "Season"]); d.needsFront = true
    let e = refusal { try OptionFlow.run(d, want: "Season", waitMs: 100) }
    XCTAssertEqual(e?.code, .needsForeground)
    XCTAssertEqual(e?.extra["reason"] as? String, "opens_menu")
    XCTAssertEqual(d.value, "One way")
    XCTAssertFalse(d.sent)
    XCTAssertFalse(d.log.contains { $0.hasPrefix("choose") }, "\(d.log)")
    XCTAssertNil(e?.retryable, "left to the runner, which knows that nothing left the helper")
    XCTAssertTrue(e?.detail.hasSuffix("Nothing was chosen.") == true, e?.detail ?? "")
  }

  func testARefusalSaysWhatTheControlShowsWhenTheTypedTextCouldNotBeTakenOut() {
    let d = FakeDropdown(value: "", options: []); d.freeText = true; d.putsBack = false
    let e = refusal { try OptionFlow.run(d, want: "Standard", waitMs: 100) }
    XCTAssertEqual(e?.extra["value_after"] as? String, "Standard")
    XCTAssertTrue(e?.detail.contains("now shows \"Standard\"") == true, e?.detail ?? "")
    XCTAssertFalse(e?.detail.contains("Nothing was chosen") == true)
  }

  func testAnOptionIsSentOnceWhateverTheControlShowsAfterwards() throws {
    // The press was taken and the control shows what it showed: it may have run as a command. It is not sent again.
    let d = FakeDropdown(value: "Actions", options: ["Actions", "Refund ticket"]); d.listsWhileClosed = true
    d.choosingSetsValue = false; d.staysListed = true
    let out = try OptionFlow.run(d, want: "Refund ticket")
    XCTAssertEqual(d.log.filter { $0.hasPrefix("choose") }, ["choose:Refund ticket"])
    XCTAssertFalse(out.verified)
    XCTAssertEqual(out.effect, .noEffect)
    XCTAssertEqual(out.valueAfter, "Actions")
    XCTAssertEqual(d.log.last, "dismiss", "and no key follows a step that may have chosen")
  }

  func testARefusalAfterAStepThatMayHaveChosenSaysSoAndInvitesNoOtherRoute() {
    // Whatever goes wrong once the step is out, the refusal is not one that another route may answer by sending
    // the option again: needs_foreground would bring the window forward and press it a second time.
    let d = FakeDropdown(value: "Actions", options: ["Actions", "Refund ticket"]); d.listsWhileClosed = true
    d.choosingSetsValue = false
    d.failAfterSending = ScreenError(.needsForeground, "its list opens as a menu.", extra: ["reason": "opens_menu"])
    let e = refusal { try OptionFlow.run(d, want: "Refund ticket") }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.extra["reason"] as? String, "delivery_unknown")
    XCTAssertEqual(e?.retryable, false)
    XCTAssertTrue(e?.detail.contains("may have been chosen") == true, e?.detail ?? "")
    XCTAssertFalse(e?.detail.contains("Nothing was chosen") == true, e?.detail ?? "")
    XCTAssertEqual(d.log, ["choose:Refund ticket", "dismiss"])

    // A refusal before anything went out keeps its own reason and stays open to another route.
    let before = FakeDropdown(value: "Actions", options: ["Actions", "Refund ticket"]); before.listsWhileClosed = true
    before.failChoosing = ScreenError(.needsForeground, "its list opens as a menu.", extra: ["reason": "opens_menu"])
    let early = refusal { try OptionFlow.run(before, want: "Refund ticket") }
    XCTAssertEqual(early?.code, .needsForeground)
    XCTAssertEqual(early?.extra["reason"] as? String, "opens_menu")
    XCTAssertNil(early?.retryable)
  }

  func testADisabledEntryIsNotOnOfferAndNeverCompetesWithAnOptionThatFitsAsWell() throws {
    // An open menu lists the title of a group of options as a disabled item among them.
    func menu(_ options: [String], off: Set<Int>, shows: String = "Harbor Loop") -> FakeDropdown {
      let d = FakeDropdown(value: shows, options: options); d.listsWhileClosed = true; d.disabled = off
      return d
    }
    let grouped = ["Harbor Loop", "Islands", "Island Express", "Island Local", "Night Crossing"]
    // The title starts with the words too. It is not an option: two are, and they are the candidates.
    let two = refusal { try OptionFlow.run(menu(grouped, off: [1, 4]), want: "Island", waitMs: 0) }
    XCTAssertEqual(two?.extra["reason"] as? String, "option_ambiguous")
    XCTAssertEqual(two?.extra["options"] as? [String], ["Island Express", "Island Local"])
    // With one option left beside the title, that option is what the words mean.
    let one = menu(["Harbor Loop", "Islands", "Island Express"], off: [1])
    XCTAssertEqual(try OptionFlow.run(one, want: "island").chosen, "Island Express")
    XCTAssertEqual(one.chose, 2)
    // Two entries of one name, one of them disabled: the one that can be chosen.
    let twins = menu(["Standard", "Standard", "Night boat"], off: [0], shows: "Night boat")
    XCTAssertEqual(try OptionFlow.run(twins, want: "Standard").chosen, "Standard")
    XCTAssertEqual(twins.chose, 1)

    // A text that names a disabled option is not moved on to another option that only starts with it.
    let off = menu(["Standard", "Standard Plus"], off: [0], shows: "")
    let e = refusal { try OptionFlow.run(off, want: "Standard", waitMs: 0) }
    XCTAssertEqual(e?.extra["reason"] as? String, "disabled")
    XCTAssertEqual(e?.retryable, false)
    XCTAssertEqual(e?.detail, "option \"Standard\" is disabled. Nothing was chosen.")
    XCTAssertNil(off.chose, "a disabled option is never sent")
    XCTAssertFalse(off.log.contains { $0.hasPrefix("choose") }, "\(off.log)")
    // Asked for by its own name, a group's title is refused the same way.
    let title = menu(grouped, off: [1, 4])
    XCTAssertEqual(refusal { try OptionFlow.run(title, want: "Islands", waitMs: 0) }?.extra["reason"] as? String, "disabled")
    XCTAssertNil(title.chose)

    // What a miss offers is what can be chosen.
    let miss = refusal { try OptionFlow.run(menu(grouped, off: [1, 4]), want: "Hammock", waitMs: 0) }
    XCTAssertEqual(miss?.extra["options"] as? [String], ["Harbor Loop", "Island Express", "Island Local"])
    XCTAssertTrue(miss?.detail.contains("it offers Harbor Loop, Island Express, Island Local.") == true, miss?.detail ?? "")

    // A disabled option that the control is on already is still "already": nothing is to be sent.
    let placeholder = menu(["Choose a route", "Harbor Loop"], off: [0], shows: "Choose a route")
    XCTAssertTrue(try OptionFlow.run(placeholder, want: "Choose a route").already)
  }

  func testAnOptionThatIsNotThereClosesTheListAndSaysWhatIsOffered() {
    let d = FakeDropdown(options: ["Standard", "Night boat"])
    let e = refusal { try OptionFlow.run(d, want: "Owner", waitMs: 100) }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.retryable, false)
    XCTAssertEqual(e?.extra["reason"] as? String, "option_not_found")
    XCTAssertEqual(e?.extra["options"] as? [String], ["Standard", "Night boat"])
    XCTAssertEqual(e?.extra["opened"] as? String, "ax_press")
    XCTAssertNil(e?.extra["closed"])
    XCTAssertTrue(e?.detail.contains("it offers Standard, Night boat.") == true, e?.detail ?? "")
    XCTAssertTrue(e?.detail.contains("The list was closed again.") == true, e?.detail ?? "")
    XCTAssertEqual(d.log, ["open", "filter:Owner", "close"])
    XCTAssertFalse(d.isOpen)
  }

  func testAControlThatListsItsOptionsClosedIsNotOpenedToLookAgain() {
    // Its menu would take the keyboard, and it has already said all it offers.
    let d = FakeDropdown(value: "Standard", options: ["Standard", "Night boat"]); d.listsWhileClosed = true; d.needsFront = true
    let e = refusal { try OptionFlow.run(d, want: "Owner", waitMs: 0) }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.extra["reason"] as? String, "option_not_found")
    XCTAssertFalse(d.log.contains("open"))
    XCTAssertNil(e?.extra["opened"])
    XCTAssertTrue(e?.detail.hasSuffix("it offers Standard, Night boat. Nothing was chosen.") == true, e?.detail ?? "")
  }

  func testARefusalListsAtMostTwentyOptionsAndClipsLongOnes() {
    let long = String(repeating: "x", count: 90)
    let berths: [String] = (1...29).map { "Berth \($0)" }
    let d = FakeDropdown(options: [long] + berths); d.listsWhileClosed = true
    let e = refusal { try OptionFlow.run(d, want: "Owner", waitMs: 0) }
    let offered = e?.extra["options"] as? [String] ?? []
    XCTAssertEqual(offered.count, 20)
    XCTAssertEqual(offered.first?.count, 61, "60 characters and an ellipsis")
    XCTAssertTrue(e?.detail.contains("and 10 more") == true, e?.detail ?? "")
  }

  func testAListThatStaysOpenIsSaidSo() {
    let d = FakeDropdown(options: ["Standard"]); d.staysOpen = true
    let e = refusal { try OptionFlow.run(d, want: "Owner", waitMs: 100) }
    XCTAssertEqual(e?.extra["closed"] as? Bool, false)
    XCTAssertTrue(e?.detail.contains("still open") == true, e?.detail ?? "")
  }

  func testTwoCandidatesAreNotAChoice() {
    let d = FakeDropdown(options: ["Standard", "Standard Plus", "Night boat"])
    let e = refusal { try OptionFlow.run(d, want: "Stand", waitMs: 100) }
    XCTAssertEqual(e?.extra["reason"] as? String, "option_ambiguous")
    XCTAssertEqual(e?.extra["options"] as? [String], ["Standard", "Standard Plus"], "the candidates, not the whole list")
    XCTAssertEqual(d.log.last, "close")
    XCTAssertFalse(d.log.contains { $0.hasPrefix("choose") })
  }

  func testAnApprovedTextChoosesOnlyTheOptionNamedInFull() throws {
    // A host approved the words "Del": they must not turn into "Delete account" after it looked.
    let d = FakeDropdown(value: "Keep account", options: ["Delete account", "Keep account"]); d.listsWhileClosed = true
    let e = refusal { try OptionFlow.run(d, want: "Del", exact: true, waitMs: 0) }
    XCTAssertEqual(e?.extra["reason"] as? String, "option_not_found")
    XCTAssertTrue(e?.detail.contains("named in full") == true, e?.detail ?? "")
    XCTAssertEqual(e?.extra["options"] as? [String], ["Delete account", "Keep account"])
    XCTAssertFalse(d.log.contains { $0.hasPrefix("choose") })
    let out = try OptionFlow.run(d, want: "delete account", exact: true)
    XCTAssertEqual(out.chosen, "Delete account")
    XCTAssertTrue(out.verified)
  }

  func testAPartialTextThatMeansTheOptionAlreadyChosenPressesNothing() throws {
    let d = FakeDropdown(value: "Night boat", options: ["Standard", "Night boat"]); d.listsWhileClosed = true
    let out = try OptionFlow.run(d, want: "night")
    XCTAssertTrue(out.already)
    XCTAssertEqual(out.effect, .noEffect)
    XCTAssertEqual(out.chosen, "Night boat")
    XCTAssertEqual(d.log, ["close"])
  }

  func testAnOptionThatReadsAsChosenIsNotPressedAgain() throws {
    // A row that toggles: a second press would take the choice away.
    let d = FakeDropdown(options: ["Bicycle", "Pet"]); d.listsWhileClosed = true; d.chosenRow = 1
    let out = try OptionFlow.run(d, want: "Pet")
    XCTAssertTrue(out.already)
    XCTAssertFalse(d.log.contains { $0.hasPrefix("choose") })
  }

  func testAChoiceThatDoesNotReadBackIsSaidSo() throws {
    let gone = FakeDropdown(value: "", options: ["Standard"]); gone.choosingSetsValue = false
    var out = try OptionFlow.run(gone, want: "Standard", waitMs: 100)
    XCTAssertFalse(out.verified)
    XCTAssertEqual(out.effect, .changed, "the list closed on the press")
    XCTAssertEqual(out.json["verified"] as? Bool, false)

    let mute = FakeDropdown(value: "", options: ["Standard"]); mute.choosingSetsValue = false; mute.listsWhileClosed = true; mute.staysListed = true
    out = try OptionFlow.run(mute, want: "Standard", waitMs: 100)
    XCTAssertFalse(out.verified)
    XCTAssertEqual(out.effect, .unknown, "pressed, and the control shows nothing to judge by")

    let still = FakeDropdown(value: "Night boat", options: ["Standard", "Night boat"]); still.choosingSetsValue = false; still.listsWhileClosed = true; still.staysListed = true
    out = try OptionFlow.run(still, want: "Standard", waitMs: 100)
    XCTAssertFalse(out.verified)
    XCTAssertEqual(out.effect, .noEffect, "pressed, and what it shows did not move")
    XCTAssertEqual(out.valueAfter, "Night boat")
  }

  func testAValueThatOnlyHoldsTheOptionCountsOnceItChanged() throws {
    // A button that shows "Sort: Newest" was read back; one that always said "Newest and oldest" proves nothing.
    final class Labelled: OptionDriver {
      var shown: String, after: String
      init(_ shown: String, after: String) { self.shown = shown; self.after = after }
      let opened = ""; let heldBack: ScreenError? = nil
      var sent = false
      func current() -> String { shown }
      func options() -> [String] { ["Newest", "Oldest"] }
      func isChosen(_ index: Int) -> Bool { false }
      func open() throws -> Bool { false }
      func filter(_ text: String) throws -> String? { nil }
      func choose(_ index: Int) throws -> String { sent = true; shown = after; return "ax_press" }
      func dismiss(afterChoice: Bool) -> Bool { true }
      func pause(_ ms: Int) {}
    }
    XCTAssertTrue(try OptionFlow.run(Labelled("Sort: Oldest", after: "Sort: Newest"), want: "Newest", waitMs: 0).verified)
    XCTAssertFalse(try OptionFlow.run(Labelled("Newest and oldest", after: "Newest and oldest"), want: "Newest", waitMs: 0).verified)
  }

  func testAStepThatFailsLeavesNothingOpen() {
    let d = FakeDropdown(options: ["Standard"])
    d.failChoosing = ScreenError(.failed, "the option went away before it was pressed.")
    let e = refusal { try OptionFlow.run(d, want: "Standard", waitMs: 100) }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(d.log, ["open", "choose:Standard", "close"])
    XCTAssertEqual(e?.extra["opened"] as? String, "ax_press")
    XCTAssertTrue(e?.detail.contains("The list was closed again.") == true, e?.detail ?? "")
  }

  func testARequestNeedsOneLineOfText() throws {
    XCTAssertEqual(try OptionFlow.wanted("Standard"), "Standard")
    XCTAssertEqual(refusal { try OptionFlow.wanted(nil) }?.code, .badRequest)
    XCTAssertEqual(refusal { try OptionFlow.wanted("  ") }?.code, .badRequest)
    XCTAssertEqual(refusal { try OptionFlow.wanted("a\nb") }?.code, .badRequest)
    XCTAssertEqual(refusal { try OptionFlow.wanted("a\tb") }?.code, .badRequest, "a Tab would leave the control")
    XCTAssertEqual(refusal { try OptionFlow.wanted(String(repeating: "x", count: 201)) }?.code, .badRequest)
    XCTAssertNoThrow(try OptionFlow.wanted(String(repeating: "x", count: 200)))
  }

  func testTheVerbIsRefusedAtTheDoorWithoutItsText() throws {
    XCTAssertEqual(Semantic.parse("Choose"), .choose)
    func parse(_ fields: JSON) throws -> ActRequest {
      var all: JSON = ["act": "action", "window": 7, "target": ["ref": "e1"], "name": "choose"]
      for (k, v) in fields { all[k] = v }
      return try ActRequest.parse(Request(all))
    }
    XCTAssertEqual(try parse(["text": "Standard"]).text, "Standard")
    XCTAssertEqual(refusal { try parse([:]) }?.code, .badRequest)
    XCTAssertEqual(refusal { try parse(["text": "a\nb"]) }?.code, .badRequest)
    XCTAssertNoThrow(try parse(["name": "expand"]), "other verbs take no text")
  }
}
