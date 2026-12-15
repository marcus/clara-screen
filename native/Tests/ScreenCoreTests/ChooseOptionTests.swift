import XCTest
@testable import ScreenCore

/// A dropdown made of plain values: what it shows, what it offers once open, what a filter leaves.
final class FakeDropdown: OptionDriver {
  var value: String
  var all: [String]
  var listsWhileClosed = false
  var searchable = false
  var freeText = false                  // a field: it shows whatever is typed, and lists nothing
  var field = false                     // a combo box: what its field holds is text, not an option it reads as chosen
  var writes: String?                   // what the control writes into its field when an option is chosen
  var selectsRow = false                // the chosen option's row reads selected afterwards
  var cannotOpen = false                // nothing opens it, and nothing is sent to try
  var cutAt: Int?                       // only this many of its options can be read
  var opensAt = "ax_press"
  var needsFront = false                // its list is a menu: left closed, and the flow is told why
  var holdsBack: ScreenError?           // a way of opening it was left out, and the flow is told why; the others go on
  var unlisted: ScreenError?            // why nothing was listed for the text: the field held it already
  var listedNothing: ScreenError?       // the text went into the field in this call, and nothing was listed for it
  var choosingSetsValue = true
  var staysListed = false               // a press leaves the list as it was
  var staysOpen = false                 // nothing closes it again
  var chosenRow: Int?                   // an option that reads as chosen though the control shows nothing
  var failChoosing: ScreenError?        // the option took nothing: thrown before anything is sent
  var failAfterSending: ScreenError?    // something went wrong once the step that may have chosen was out
  var putsBack = true                   // text typed into the field can be taken out again
  var disabled: Set<Int> = []           // entries that cannot be chosen: a disabled option, a group's title
  var leaves = false                    // the control goes away with the choice, as a select does that leaves its page
  var spent = false                     // once pressed, the option's row can say nothing more: a menu item, or a row whose list is gone
  /// The lists the page draws after the press, each with the number of the flow's waits after the press at which it
  /// comes up, in that order. Each takes the place of the one before it and is a new list: a row says nothing more
  /// once the list it was read from has made way. One with no options is no list.
  var redraws: [(at: Int, options: [String])] = []
  var selectsLater: (row: Int, from: Int)?   // a row of a list drawn after the press that reads chosen from that wait on
  private var readFrom: Int?            // which of those lists the options were last read from
  private var drawn: Int? { redraws.lastIndex { $0.at <= waitsAfterChoice } }
  private(set) var readsAfterChoice = 0 // how often the options were read once the option was sent
  private var pauses = 0, pausesAtChoice: Int?
  /// How often the flow waited after the option was sent.
  var waitsAfterChoice: Int { pausesAtChoice.map { pauses - $0 } ?? 0 }
  private(set) var chose: Int?          // the place in the list of the option that was sent
  var isOpen = false
  var filterText: String?
  var log: [String] = []
  private(set) var opened = ""
  private(set) var heldBack: ScreenError?
  private(set) var sent = false
  private(set) var touched = false
  private var typedFrom: String?

  init(value: String = "", options: [String]) { self.value = value; all = options }

  func current() -> String { field || freeText ? "" : value }
  func shown() -> String { value }
  var complete: Bool { cutAt == nil }
  func options() -> [String] {
    if sent {
      readsAfterChoice += 1
      if !redraws.isEmpty { readFrom = drawn; return drawn.map { redraws[$0].options } ?? [] }
    }
    guard isOpen || listsWhileClosed else { return [] }
    if searchable {
      guard let f = filterText else { return [] }          // a searchable list shows nothing until something is typed
      return all.filter { $0.lowercased().contains(f.lowercased()) }
    }
    return cutAt.map { Array(all.prefix($0)) } ?? all
  }
  func isChosen(_ index: Int) -> Bool {
    if let later = selectsLater, sent { return readFrom != nil && readFrom == drawn && later.row == index && waitsAfterChoice >= later.from }
    return chosenRow == index
  }
  func isSpent(_ index: Int) -> Bool {
    guard sent else { return false }
    if spent { return true }
    // A row of the list that was pressed went with it. One of a list drawn after it stands while that list does.
    return !redraws.isEmpty && (readFrom == nil || readFrom != drawn || redraws[drawn!].options.isEmpty)
  }
  var gone: Bool { leaves && sent }
  func isDisabled(_ index: Int) -> Bool { disabled.contains(index) }
  func open() throws -> Bool {
    log.append("open")
    if needsFront {
      heldBack = ScreenError(.needsForeground, "the list opens as a menu.", extra: ["reason": "opens_menu"])
      return false
    }
    if let holdsBack { heldBack = holdsBack }
    if cannotOpen { return false }
    isOpen = true; opened = opensAt; touched = true
    return true
  }
  func filter(_ text: String) throws -> String? {
    log.append("filter:\(text)")
    if freeText { typedFrom = value; value = text; touched = true; return "typed" }
    guard searchable else { return nil }
    filterText = text; touched = true
    if field { typedFrom = value; value = text }
    return "typed"
  }
  func choose(_ index: Int) throws -> String {
    let label = options()[index]
    log.append("choose:\(label)")
    if let failChoosing { throw failChoosing }
    sent = true; touched = true; chose = index
    pausesAtChoice = pauses
    if let failAfterSending { throw failAfterSending }
    if choosingSetsValue { value = writes ?? label }
    if leaves { value = "" }
    if selectsRow { chosenRow = index }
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
  func pause(_ ms: Int) { pauses += 1 }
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
    XCTAssertEqual(e?.extra["reason"] as? String, "options_unread", "nothing was read: that is not \"no such option\"")
    XCTAssertEqual(e?.extra["options"] as? [String], [])
    XCTAssertEqual(e?.extra["read"] as? Int, 0)
    XCTAssertEqual(e?.retryable, false, "text was typed and taken out: not a call to send again as it is")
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
    XCTAssertEqual(e?.retryable, true, "nothing was sent, and the same act works with the window in front")
    XCTAssertTrue(e?.detail.hasSuffix("Nothing was sent.") == true, e?.detail ?? "")
  }

  func testWhatWasHeldBackIsTheAnswerOnlyWhereNothingWasListed() {
    // One way of opening was left for a call with the window in front, and another still brought the list up. It
    // was read to its end, so the answer is what it offers and not that the window has to come forward.
    let read = FakeDropdown(options: ["Standard", "Night boat"])
    read.holdsBack = ScreenError(.needsForeground, "the focus was not written.", extra: ["reason": "takes_front"])
    let miss = refusal { try OptionFlow.run(read, want: "Owner", waitMs: 0) }
    XCTAssertEqual(miss?.code, .failed)
    XCTAssertEqual(miss?.extra["reason"] as? String, "option_not_found")
    XCTAssertEqual(miss?.extra["options"] as? [String], ["Standard", "Night boat"])

    // Nothing came up: what was held back is the answer. Something had gone out by then (a press that opened
    // nothing), so it is not a refusal that sent nothing.
    let shut = FakeDropdown(options: ["Standard", "Night boat"]); shut.searchable = true
    shut.holdsBack = ScreenError(.needsForeground, "the focus was not written.", extra: ["reason": "takes_front"])
    let held = refusal { try OptionFlow.run(shut, want: "Owner", waitMs: 0) }
    XCTAssertEqual(held?.code, .needsForeground)
    XCTAssertEqual(held?.extra["reason"] as? String, "takes_front")
    XCTAssertEqual(held?.retryable, false)
    XCTAssertTrue(held?.detail.hasSuffix("Nothing was chosen.") == true, held?.detail ?? "")
  }

  func testTextThatWentIntoTheFieldAndListedNothingIsTheAnswerBeforeWhatWasHeldBack() {
    // The driver says that the text went into the control's field and that nothing was listed for it. That ends
    // the choice, also where a way of opening was left for a call with the window in front: there the same text
    // would go into the same field.
    let why = ScreenError(.failed, "the text went into the field, and the control listed nothing for it", retryable: false, extra: ["reason": "nothing_listed"])
    let front = ScreenError(.needsForeground, "the focus was not written.", extra: ["reason": "takes_front"])
    let shut = FakeDropdown(options: ["Standard", "Night boat"]); shut.searchable = true
    shut.holdsBack = front; shut.listedNothing = why
    let e = refusal { try OptionFlow.run(shut, want: "Owner", waitMs: 0) }
    XCTAssertEqual(e?.code, .failed)
    XCTAssertEqual(e?.extra["reason"] as? String, "nothing_listed")
    XCTAssertEqual(e?.retryable, false)
    XCTAssertEqual(shut.log, ["open", "filter:Owner", "close"])

    // Nothing was typed into a control that takes no text: what was held back is the answer, as before.
    let button = FakeDropdown(options: ["Standard", "Night boat"]); button.cannotOpen = true
    button.holdsBack = front; button.listedNothing = why
    XCTAssertEqual(refusal { try OptionFlow.run(button, want: "Owner", waitMs: 0) }?.extra["reason"] as? String, "takes_front")

    // A list that was read is the answer whatever the driver says of the text.
    let listed = FakeDropdown(options: ["Standard", "Night boat"]); listed.listedNothing = why
    XCTAssertEqual(refusal { try OptionFlow.run(listed, want: "Owner", waitMs: 0) }?.extra["reason"] as? String, "option_not_found")
  }

  func testAFieldThatHeldTheTextAlreadyIsRefusedAsThatWhereNothingWasListed() {
    // The driver says that the field held the text before the call wrote it there. Where nothing was listed, that
    // is the refusal, with its own way on; where something was, it is not.
    let why = ScreenError(.failed, "the field already held the text. Empty the field first, then choose again", retryable: false, extra: ["reason": "unsupported_action"])
    let field = FakeDropdown(value: "Suite", options: []); field.freeText = true; field.cannotOpen = true; field.unlisted = why
    let e = refusal { try OptionFlow.run(field, want: "Suite", waitMs: 0) }
    XCTAssertEqual(e?.extra["reason"] as? String, "unsupported_action")
    XCTAssertEqual(e?.retryable, false)
    XCTAssertNil(e?.extra["options"])
    XCTAssertEqual(e?.detail, "the field already held the text. Empty the field first, then choose again. Nothing was chosen.")

    let listed = FakeDropdown(value: "", options: ["Standard", "Night boat"]); listed.unlisted = why
    XCTAssertEqual(refusal { try OptionFlow.run(listed, want: "Suite", waitMs: 0) }?.extra["reason"] as? String, "option_not_found")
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
    XCTAssertEqual(early?.retryable, true, "nothing was sent, and the same act works with the window in front")
    XCTAssertTrue(early?.detail.hasSuffix("Nothing was sent.") == true, early?.detail ?? "")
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
    XCTAssertEqual(two?.extra["candidates"] as? [String], ["Island Express", "Island Local"])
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
    XCTAssertEqual(e?.detail, "option \"Standard\" is disabled: it cannot be chosen until the control enables it. Nothing was sent.")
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

  // MARK: already and verified

  func testAlreadyIsSaidOnlyWhereNothingWasSent() throws {
    // The row reads as chosen once the list is open. It is not pressed, but a press opened the list and something
    // closed it again: the reply says that, and does not say "already".
    let d = FakeDropdown(options: ["None", "Full board"]); d.chosenRow = 1
    let out = try OptionFlow.run(d, want: "Full board")
    XCTAssertFalse(out.already, "something was sent")
    XCTAssertEqual(out.delivery, "none", "nothing was sent to choose it")
    XCTAssertTrue(out.verified)
    XCTAssertEqual(out.effect, .noEffect)
    XCTAssertEqual(out.opened, "ax_press")
    XCTAssertEqual(d.log, ["open", "close"])
    XCTAssertNil(out.json["already"])
    XCTAssertEqual(out.json["opened"] as? String, "ax_press")

    // Read while closed, the same row is "already": nothing went out.
    let closed = FakeDropdown(options: ["None", "Full board"]); closed.listsWhileClosed = true; closed.chosenRow = 1
    let quiet = try OptionFlow.run(closed, want: "Full board")
    XCTAssertTrue(quiet.already)
    XCTAssertFalse(closed.touched)
  }

  func testTheTextInAFieldIsNotAnOptionItIsOn() throws {
    // The field holds the words, typed some time ago and never chosen. That is not "already": the list is opened
    // and the option is pressed.
    let d = FakeDropdown(value: "Suite", options: ["Inside cabin", "Suite"]); d.field = true; d.selectsRow = true
    let out = try OptionFlow.run(d, want: "Suite")
    XCTAssertFalse(out.already)
    XCTAssertEqual(d.log, ["open", "choose:Suite", "dismiss"])
    XCTAssertEqual(out.delivery, "ax_press")
    XCTAssertTrue(out.verified, "the row reads selected afterwards")
  }

  func testVerifiedIsReadFromTheControlAndNotFromWhatThisCallTyped() throws {
    func combo(_ shows: String = "") -> FakeDropdown {
      let d = FakeDropdown(value: shows, options: ["Inside cabin", "Suite"]); d.field = true; d.searchable = true
      return d
    }
    // The option's text was typed as a filter and the press committed nothing: the field holds the words because
    // this call put them there.
    let typed = combo(); typed.choosingSetsValue = false
    var out = try OptionFlow.run(typed, want: "Suite", waitMs: 100)
    XCTAssertTrue(out.filtered)
    XCTAssertFalse(out.verified, "the field shows what was typed, whatever was chosen")
    XCTAssertEqual(out.valueAfter, "Suite")
    XCTAssertEqual(out.json["verified"] as? Bool, false)

    // The same, and the control writes the same words itself: still nothing to tell the two apart.
    let same = combo()
    XCTAssertFalse(try OptionFlow.run(same, want: "Suite", waitMs: 100).verified)

    // A row that reads selected after the press is the control's own word.
    let row = combo(); row.selectsRow = true
    XCTAssertTrue(try OptionFlow.run(row, want: "Suite", waitMs: 100).verified)

    // Part of the name was typed, and the field reads the whole option afterwards: the control wrote that.
    let part = combo()
    out = try OptionFlow.run(part, want: "sui", waitMs: 100)
    XCTAssertTrue(out.verified)
    XCTAssertEqual(out.valueAfter, "Suite")

    // Nothing was typed: the list opened with the option in it. A field that changes to the option reads it.
    let listed = FakeDropdown(value: "", options: ["Inside cabin", "Suite"]); listed.field = true
    out = try OptionFlow.run(listed, want: "Suite", waitMs: 100)
    XCTAssertFalse(out.filtered)
    XCTAssertTrue(out.verified)
    // One that held the words before, and holds them after, says nothing new.
    let held = FakeDropdown(value: "Suite", options: ["Inside cabin", "Suite"]); held.field = true
    out = try OptionFlow.run(held, want: "Suite", waitMs: 100)
    XCTAssertFalse(out.verified)
    XCTAssertEqual(out.effect, .changed, "the list closed on the press")
  }

  // MARK: a miss

  func testNoSuchOptionIsSaidOnlyOfAListThatWasReadToItsEnd() {
    // Nothing could be read, and nothing was sent: the same call may be sent again.
    let shut = FakeDropdown(value: "One way", options: ["One way", "Season"]); shut.cannotOpen = true
    let unread = refusal { try OptionFlow.run(shut, want: "Season", waitMs: 0) }
    XCTAssertEqual(unread?.extra["reason"] as? String, "options_unread")
    XCTAssertEqual(unread?.extra["read"] as? Int, 0)
    XCTAssertEqual(unread?.retryable, true)
    XCTAssertEqual(unread?.detail, "no option matches \"Season\": the control listed no options, so what it offers could not be read. "
                     + "Open the control with a press or a click, read the window, and press the option by its ref. Nothing was sent.")

    // The list was cut where reading stops. The option may be further down: what was read comes back, and the
    // refusal does not say that the option is not there.
    let berths = (1...1200).map { "Berth \($0)" }
    let long = FakeDropdown(value: "Berth 1", options: berths); long.listsWhileClosed = true; long.cutAt = 1000
    let partly = refusal { try OptionFlow.run(long, want: "Berth 1100", waitMs: 0) }
    XCTAssertEqual(partly?.extra["reason"] as? String, "options_unread")
    XCTAssertEqual(partly?.extra["read"] as? Int, 1000)
    XCTAssertEqual((partly?.extra["options"] as? [String])?.count, 20)
    XCTAssertEqual(partly?.retryable, false, "the same call would read the same part")
    XCTAssertTrue(partly?.detail.hasPrefix("no option matches \"Berth 1100\" among the 1000 entries that could be read, and the list was not read in full") == true, partly?.detail ?? "")
    XCTAssertTrue(partly?.detail.contains("and 980 more. Read the control and press the option by its ref.") == true, partly?.detail ?? "")

    // Read to its end, the same miss is "no such option".
    long.cutAt = nil
    let whole = refusal { try OptionFlow.run(long, want: "Berth 1300", waitMs: 0) }
    XCTAssertEqual(whole?.extra["reason"] as? String, "option_not_found")
    XCTAssertEqual(whole?.retryable, false)
    XCTAssertNil(whole?.extra["read"])
  }

  func testFromAListReadInPartOnlyAnOptionNamedInFullIsTaken() throws {
    // "Cabin 12" fits "Cabin 120" alone among the entries that were read, and "Cabin 12" itself is further down:
    // taking the only one that was seen would choose another option than the one that was named.
    let seats = (1...1000).map { "Seat \($0)" }
    let long = FakeDropdown(value: "", options: ["Cabin 120"] + seats + ["Cabin 12"]); long.listsWhileClosed = true; long.cutAt = 1000
    let e = refusal { try OptionFlow.run(long, want: "Cabin 12", waitMs: 0) }
    XCTAssertEqual(e?.extra["reason"] as? String, "option_inexact")
    XCTAssertEqual(e?.extra["candidates"] as? [String], ["Cabin 120"])
    XCTAssertEqual(e?.extra["read"] as? Int, 1000)
    XCTAssertEqual(e?.retryable, false)
    XCTAssertEqual(e?.detail, "\"Cabin 12\" is only part of Cabin 120, and the list was not read to its end (1000 entries were read), "
      + "so the text may fit another option as well or better. Name the option in full. Nothing was sent.")
    XCTAssertNil(long.chose)

    // Named in full, the option that was read is taken; and a list read to its end is searched as ever.
    XCTAssertEqual(try OptionFlow.run(long, want: "cabin 120", waitMs: 0).chosen, "Cabin 120")
    let whole = FakeDropdown(value: "", options: ["Cabin 120"] + seats + ["Cabin 12"]); whole.listsWhileClosed = true
    XCTAssertEqual(try OptionFlow.run(whole, want: "Cabin 12", waitMs: 0).chosen, "Cabin 12")
    XCTAssertEqual(whole.chose, 1001)
    let near = FakeDropdown(value: "", options: ["Cabin 120"] + seats); near.listsWhileClosed = true
    XCTAssertEqual(try OptionFlow.run(near, want: "Cabin 12", waitMs: 0).chosen, "Cabin 120", "the only one that starts so, in a list read to its end")
  }

  func testARefusalIsBoundedInBytesWhateverTheOptionsAreMadeOf() throws {
    // Sixty characters, each a letter under two hundred combining marks: 24 KB an option.
    let fat = String(repeating: "e" + String(repeating: "\u{0301}", count: 200), count: 60)
    XCTAssertEqual(fat.count, 60)
    let d = FakeDropdown(options: (1...25).map { "\($0)" + fat }); d.listsWhileClosed = true
    let e = refusal { try OptionFlow.run(d, want: "Owner", waitMs: 0) }
    let offered = e?.extra["options"] as? [String] ?? []
    XCTAssertFalse(offered.isEmpty)
    XCTAssertTrue(offered.allSatisfy { $0.utf8.count <= 120 }, "\(offered.map { $0.utf8.count })")
    XCTAssertLessThanOrEqual(offered.map { $0.utf8.count }.reduce(0, +), 1200)
    XCTAssertLessThanOrEqual(e?.detail.utf8.count ?? .max, 1600, "the sentence lists them once more, and no longer")
    XCTAssertTrue(e?.detail.contains("more") == true, "what was left out is counted")

    // The candidates of a text that fits several, and the option a reply names, are held to bytes the same way.
    let many = FakeDropdown(options: (1...25).map { "Berth \($0) " + fat }); many.listsWhileClosed = true
    let amb = refusal { try OptionFlow.run(many, want: "Berth", waitMs: 0) }
    XCTAssertEqual(amb?.extra["matches"] as? Int, 25)
    XCTAssertLessThanOrEqual((amb?.extra["candidates"] as? [String] ?? []).map { $0.utf8.count }.reduce(0, +), 8 * 120)
    XCTAssertLessThanOrEqual(amb?.detail.utf8.count ?? .max, 1300)
    let one = FakeDropdown(value: "", options: ["Suite " + fat]); one.listsWhileClosed = true
    let out = try OptionFlow.run(one, want: "Suite")
    XCTAssertLessThanOrEqual((out.json["chosen"] as? String ?? "").utf8.count, 800)
    XCTAssertLessThanOrEqual((out.json["value_after"] as? String ?? "").utf8.count, 800)
    XCTAssertEqual(refusal { try OptionFlow.wanted("Suite " + fat) }?.code, .badRequest, "sixty characters, and far too many bytes")

    // An option keeps its own characters: what a caller reads in the list is what it can send back.
    XCTAssertEqual(OptionFlow.cut("Captain \"Hook\"'s table"), "Captain \"Hook\"'s table")
    XCTAssertEqual(OptionFlow.cut(String(repeating: "x", count: 61)).count, 61)
    XCTAssertTrue(OptionFlow.cut(String(repeating: "\u{1F6A2}", count: 40)).utf8.count <= 120)
  }

  func testOptionsThatReadTheSameAreNotToldToBeNamedInFull() {
    let d = FakeDropdown(value: "Night boat", options: ["Standard", "Night boat", "Standard", "Standard Plus"]); d.listsWhileClosed = true
    let e = refusal { try OptionFlow.run(d, want: "Standard", waitMs: 0) }
    XCTAssertEqual(e?.extra["reason"] as? String, "option_ambiguous")
    XCTAssertEqual(e?.extra["matches"] as? Int, 2)
    XCTAssertEqual(e?.extra["candidates"] as? [String], ["Standard", "Standard"])
    XCTAssertEqual(e?.extra["positions"] as? [Int], [1, 3], "where they are in the list, counted from one")
    XCTAssertEqual(e?.retryable, false)
    XCTAssertEqual(e?.detail, "2 options read \"Standard\" and cannot be told apart by their text: they are number 1 and 3 of the 4 that were read. "
      + "choose takes no position. Read the control and press the one that is meant by its ref. Nothing was sent.")
    XCTAssertFalse(e?.detail.contains("Name one in full") == true)
    XCTAssertNil(d.chose)

    // Three that fit a part of their name can still be named: the sentence stays as it was.
    let part = refusal { try OptionFlow.run(d, want: "Stand", waitMs: 0) }
    XCTAssertEqual(part?.extra["matches"] as? Int, 3)
    XCTAssertNil(part?.extra["positions"])
    XCTAssertTrue(part?.detail.contains("Name one in full") == true, part?.detail ?? "")
  }

  // MARK: what a refusal promises

  func testARefusalSaysSendItAgainOnlyWhereNothingWasSentAndItMayWork() {
    // The person took the window before anything went out: the same call may work in a moment.
    let busy = FakeDropdown(value: "Actions", options: ["Actions", "Refund ticket"]); busy.listsWhileClosed = true
    busy.failChoosing = ScreenError(.userActive, "The user started using the window. Action cancelled. Check again in a few seconds")
    let early = refusal { try OptionFlow.run(busy, want: "Refund ticket") }
    XCTAssertEqual(early?.code, .userActive)
    XCTAssertEqual(early?.retryable, true)
    XCTAssertEqual(early?.extra["reason"] as? String, "user_active", "a refusal that sent nothing says why in a word")
    XCTAssertTrue(early?.detail.hasSuffix("Nothing was sent.") == true, early?.detail ?? "")

    // The same once a list was opened for the call: something went out, so it is not a call to send again unread.
    let opened = FakeDropdown(value: "Actions", options: ["Actions", "Refund ticket"])
    opened.failChoosing = ScreenError(.userActive, "The user started using the window. Action cancelled. Check again in a few seconds")
    let late = refusal { try OptionFlow.run(opened, want: "Refund ticket") }
    XCTAssertEqual(late?.retryable, false)
    XCTAssertEqual(late?.extra["reason"] as? String, "user_active")
    XCTAssertTrue(late?.detail.hasSuffix("The list was closed again. Nothing was chosen.") == true, late?.detail ?? "")

    // Keys that could not reach the window: no reason came with it, and it gets one. Nothing was sent, and the same
    // act works with the window in front: that is what its flag says.
    let keys = FakeDropdown(value: "Actions", options: ["Actions", "Refund ticket"]); keys.listsWhileClosed = true
    keys.failChoosing = ScreenError(.needsForeground, "Target's key window is another window, so keys would go there; retry with foreground: true")
    let reach = refusal { try OptionFlow.run(keys, want: "Refund ticket") }
    XCTAssertEqual([reach?.extra["reason"] as? String, reach?.retryable.map { "\($0)" }], ["key_window", "true"])
    XCTAssertTrue(reach?.detail.hasSuffix("Nothing was sent.") == true, reach?.detail ?? "")

    // Not once a list was opened on the way: part of the act went out.
    let late2 = FakeDropdown(value: "Actions", options: ["Actions", "Refund ticket"])
    late2.failChoosing = ScreenError(.needsForeground, "Target's key window is another window, so keys would go there; retry with foreground: true")
    let after = refusal { try OptionFlow.run(late2, want: "Refund ticket") }
    XCTAssertEqual([after?.extra["reason"] as? String, after?.retryable.map { "\($0)" }], ["key_window", "false"])
    XCTAssertTrue(after?.detail.hasSuffix("Nothing was chosen.") == true, after?.detail ?? "")

    // And not where a window in the way holds the keyboard: it holds it with this one in front as well.
    let modal = FakeDropdown(value: "Actions", options: ["Actions", "Refund ticket"]); modal.listsWhileClosed = true
    modal.failChoosing = ScreenError(.needsForeground, "a sheet is in front of window 7 and has its keyboard; act in window 9 instead", extra: ["blocked_by": ["window": 9]])
    let blocked = refusal { try OptionFlow.run(modal, want: "Refund ticket") }
    XCTAssertEqual(blocked?.code, .needsForeground)
    XCTAssertEqual(blocked?.retryable, false)

    // A refusal that is not this verb's own (a lease, a lock) keeps what it says of itself.
    let lock = FakeDropdown(value: "Actions", options: ["Actions", "Refund ticket"]); lock.listsWhileClosed = true
    lock.failChoosing = ScreenError(.locked, "the screen is locked or asleep")
    let locked = refusal { try OptionFlow.run(lock, want: "Refund ticket") }
    XCTAssertNil(locked?.retryable)
    XCTAssertNil(locked?.extra["reason"])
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
    XCTAssertTrue(e?.detail.hasSuffix("it offers Standard, Night boat. Nothing was sent.") == true, e?.detail ?? "")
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
    XCTAssertTrue(e?.detail.contains("A list this call opened may still be open: close it before going on.") == true, e?.detail ?? "")
  }

  func testTwoCandidatesAreNotAChoice() {
    let d = FakeDropdown(options: ["Standard", "Standard Plus", "Night boat"])
    let e = refusal { try OptionFlow.run(d, want: "Stand", waitMs: 100) }
    XCTAssertEqual(e?.extra["reason"] as? String, "option_ambiguous")
    XCTAssertEqual(e?.extra["candidates"] as? [String], ["Standard", "Standard Plus"], "the candidates, not the whole list")
    XCTAssertEqual(e?.extra["matches"] as? Int, 2)
    XCTAssertNil(e?.extra["positions"])
    XCTAssertEqual(e?.retryable, false)
    XCTAssertEqual(e?.detail, "\"Stand\" matches 2 options: Standard, Standard Plus. Name one in full. The list was closed again. Nothing was chosen.",
                   "it says that a list was opened for this and is closed again")
    XCTAssertEqual(e?.extra["opened"] as? String, "ax_press")
    XCTAssertEqual(d.log.last, "close")
    XCTAssertFalse(d.log.contains { $0.hasPrefix("choose") })
  }

  func testAnApprovedTextChoosesOnlyTheOptionNamedInFull() throws {
    // A host approved the words "Del": they must not turn into "Delete account" after it looked.
    let d = FakeDropdown(value: "Keep account", options: ["Delete account", "Keep account"]); d.listsWhileClosed = true
    let e = refusal { try OptionFlow.run(d, want: "Del", exact: true, waitMs: 0) }
    // Not a miss: the option that holds the words is the candidate, and the caller is told to name it in full.
    XCTAssertEqual(e?.extra["reason"] as? String, "option_inexact")
    XCTAssertEqual(e?.extra["candidates"] as? [String], ["Delete account"])
    XCTAssertEqual(e?.extra["matches"] as? Int, 1)
    XCTAssertEqual(e?.retryable, false)
    XCTAssertEqual(e?.detail, "no option is exactly \"Del\", and here an option is named in full. One holds the text: Delete account. Name it in full. Nothing was sent.")
    XCTAssertFalse(d.log.contains { $0.hasPrefix("choose") })
    // Two hold the words: both are named. A text that no option holds is a miss as before.
    let two = refusal { try OptionFlow.run(d, want: "account", exact: true, waitMs: 0) }
    XCTAssertEqual(two?.extra["candidates"] as? [String], ["Delete account", "Keep account"])
    XCTAssertTrue(two?.detail.contains("2 hold the text: Delete account, Keep account.") == true, two?.detail ?? "")
    XCTAssertEqual(refusal { try OptionFlow.run(d, want: "Owner", exact: true, waitMs: 0) }?.extra["reason"] as? String, "option_not_found")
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

  func testTheReadBackWaitsOnlyWhileSomethingCouldStillReadAsChosen() throws {
    let crossings = ["Day crossing", "Night crossing"]
    // A select that leaves its page with the choice: the control is gone, and a menu item has no chosen state of
    // its own. Nothing is left to wait for. The choice is not read back, and that is said at once.
    let left = FakeDropdown(value: "Day crossing", options: crossings); left.leaves = true; left.spent = true
    var out = try OptionFlow.run(left, want: "Night crossing", waitMs: 100)
    XCTAssertEqual(left.waitsAfterChoice, 0)
    XCTAssertFalse(out.verified)
    XCTAssertEqual(out.effect, .changed)
    XCTAssertEqual(out.valueAfter, "")
    XCTAssertEqual(left.readsAfterChoice, 0, "it shows something else than it did: its options are not asked for")

    // Gone, and the option was a row of a list that still stands: the row may yet read chosen, so it has its time.
    let row = FakeDropdown(value: "Day crossing", options: crossings); row.leaves = true
    out = try OptionFlow.run(row, want: "Night crossing", waitMs: 100)
    XCTAssertEqual(row.waitsAfterChoice, 8)
    XCTAssertFalse(out.verified)

    // A control that is still there and shows nothing new yet may be slow to say: it has its time too.
    let slow = FakeDropdown(value: "Day crossing", options: crossings); slow.choosingSetsValue = false; slow.spent = true
    out = try OptionFlow.run(slow, want: "Night crossing", waitMs: 100)
    XCTAssertEqual(slow.waitsAfterChoice, 8)
    XCTAssertFalse(out.verified)

    func combo(_ shows: String = "") -> FakeDropdown {
      let d = FakeDropdown(value: shows, options: ["Inside cabin", "Suite"]); d.field = true; d.searchable = true
      return d
    }
    // A combo box whose field shows the option's own name because this call typed it there, and whose list went
    // away with the press: neither the field nor the row can say more.
    let typed = combo(); typed.spent = true
    out = try OptionFlow.run(typed, want: "Suite", waitMs: 100)
    XCTAssertEqual(typed.waitsAfterChoice, 0)
    XCTAssertFalse(out.verified)
    XCTAssertEqual(out.effect, .changed, "the list closed on the press")
    XCTAssertEqual(out.valueAfter, "Suite")
    XCTAssertEqual(typed.readsAfterChoice, 1, "the options are read before the wait ends, and not again after it")

    // The same while the list still stands: its row may yet read chosen.
    let up = combo()
    out = try OptionFlow.run(up, want: "Suite", waitMs: 100)
    XCTAssertEqual(up.waitsAfterChoice, 8)
    XCTAssertFalse(out.verified)

    // Part of the name was typed and the control has not written the name: it may still do so.
    let part = combo(); part.spent = true; part.choosingSetsValue = false
    out = try OptionFlow.run(part, want: "sui", waitMs: 100)
    XCTAssertEqual(part.waitsAfterChoice, 8)
    XCTAssertFalse(out.verified)

    // A field that showed the name before the call, and shows it after: nothing new can come of that either.
    let held = FakeDropdown(value: "Suite", options: ["Inside cabin", "Suite"]); held.field = true; held.spent = true
    out = try OptionFlow.run(held, want: "Suite", waitMs: 100)
    XCTAssertEqual(held.waitsAfterChoice, 0)
    XCTAssertFalse(out.verified)
  }

  func testTheReadBackEndsEarlyOnlyOnceTheOptionIsNoLongerOffered() throws {
    let cabins = ["Inside cabin", "Suite"]
    /// A combo box whose field takes the option's whole name as its filter, and what its page draws after the press.
    func combo(_ redraws: [(at: Int, options: [String])]) -> FakeDropdown {
      let d = FakeDropdown(value: "", options: cabins); d.field = true; d.searchable = true; d.redraws = redraws
      return d
    }
    // The page takes its list away on the press and draws it again at once, as a new list. The row that was pressed
    // went with the first one, and the field shows the name this call typed: but the list is not closed. The wait
    // is kept while a list offers the option, and ends when none does, three waits later.
    let redrawn = combo([(0, ["Suite"]), (3, [])])
    var out = try OptionFlow.run(redrawn, want: "Suite", waitMs: 100)
    XCTAssertEqual(redrawn.waitsAfterChoice, 3)
    XCTAssertFalse(out.verified)
    XCTAssertEqual(out.effect, .changed, "the list went away")
    XCTAssertEqual(out.valueAfter, "Suite")
    XCTAssertEqual(redrawn.readsAfterChoice, 2, "as the first list went and as the second did, and not again after the wait")

    // The new list stands to the end of the wait: only then is it said that nothing was seen to change.
    let stands = combo([(0, ["Suite"])])
    out = try OptionFlow.run(stands, want: "Suite", waitMs: 100)
    XCTAssertEqual(stands.waitsAfterChoice, 8)
    XCTAssertFalse(out.verified)
    XCTAssertEqual(out.effect, .noEffect, "the field shows what it showed, and the option is still offered")

    // It is drawn again whole, with the option at another place: the wait goes on with the row that is the option
    // there, and that row comes to read chosen.
    let whole = combo([(0, cabins)]); whole.selectsLater = (row: 1, from: 2)
    out = try OptionFlow.run(whole, want: "Suite", waitMs: 100)
    XCTAssertTrue(out.verified)
    XCTAssertEqual(whole.waitsAfterChoice, 2)

    // A title that reads like the option stands before it, and cannot be chosen: the row that can be is the option,
    // as it was when the option was found.
    let titled = FakeDropdown(value: "Suite", options: ["Suite", "Suite"]); titled.field = true; titled.disabled = [0]
    titled.redraws = [(0, ["Suite", "Suite"])]; titled.selectsLater = (row: 1, from: 2)
    out = try OptionFlow.run(titled, want: "Suite", waitMs: 100)
    XCTAssertEqual(titled.chose, 1)
    XCTAssertTrue(out.verified)
    XCTAssertEqual(titled.waitsAfterChoice, 2)

    // Rows with no chosen state of their own, as a menu's items have none, in a list that is still up after the
    // press. One look does not make that "nothing happened": the wait is kept, and ends once the list is gone.
    let menu = combo([(0, ["Suite"])]); menu.spent = true
    out = try OptionFlow.run(menu, want: "Suite", waitMs: 100)
    XCTAssertEqual(menu.waitsAfterChoice, 8)
    XCTAssertEqual(out.effect, .noEffect)
    let closing = combo([(0, ["Suite"]), (2, [])]); closing.spent = true
    out = try OptionFlow.run(closing, want: "Suite", waitMs: 100)
    XCTAssertEqual(closing.waitsAfterChoice, 2)
    XCTAssertFalse(out.verified)
    XCTAssertEqual(out.effect, .changed)

    // What the page does after the look that ended the wait is not in the reply: a list that stands again three
    // waits later is not seen. `verified` is false, and that is what tells the caller to read the control.
    let back = combo([(3, ["Suite"])])
    out = try OptionFlow.run(back, want: "Suite", waitMs: 100)
    XCTAssertEqual(back.waitsAfterChoice, 0)
    XCTAssertFalse(out.verified)
    XCTAssertEqual(out.effect, .changed)
  }

  func testAValueThatOnlyHoldsTheOptionCountsOnceItChanged() throws {
    // A button that shows "Sort: Newest" was read back; one that always said "Newest and oldest" proves nothing.
    final class Labelled: OptionDriver {
      var shown: String, after: String
      init(_ shown: String, after: String) { self.shown = shown; self.after = after }
      let opened = ""; let heldBack: ScreenError? = nil
      var sent = false
      var touched: Bool { sent }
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
