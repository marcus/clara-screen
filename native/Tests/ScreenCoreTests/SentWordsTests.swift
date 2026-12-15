import CoreGraphics
import XCTest
@testable import ScreenCore

/// The table that the acts of the runner's tests are held to (SentWords, through sentChecked): what a refusal says
/// was not sent, against what the fake Mac took in. Each row is a refusal and the input of its act.
/// All strings are synthetic.
final class SentWordsTests: XCTestCase {
  /// A refusal that keeps its word breaks nothing, and each kind of input breaks the promise that names it.
  func testWhatARefusalSaysWasNotSentIsHeldToWhatWentIn() {
    func key(_ code: UInt16, command: Bool = false, text: String? = nil) -> FakeInput {
      .event(.key(KeyEventSpec(keyCode: code, down: true, flags: command ? .maskCommand : [], unicode: text)))
    }
    let click = FakeInput.event(.mouse(.down, .left, global: .zero, local: .zero, clickState: 1, flags: []))
    let selectAll = FakeInput.menu("Edit > Select All")
    let press = FakeInput.action("AXPress")
    let ignored = "textField \"Cabin note\" reads as it did before the write, and nothing else was sent"
    func broken(_ detail: String, _ extra: JSON = [:], _ inputs: [FakeInput]) -> [String] {
      SentWords.broken(by: ScreenError(.failed, detail, extra: extra), after: inputs)
    }

    let kept: [(String, JSON, [FakeInput])] = [
      ("the window did not come forward; nothing was sent", [:], []),
      ("the element is disabled; nothing was done", [:], []),
      (ignored, ["reason": "write_ignored"], [.write]),
      (ignored, ["reason": "write_ignored"], [.write, .write]),
      (ignored, ["reason": "write_ignored", "focus_press": true], [press, .write]),
      ("the field did not take the write, and it could not be typed instead", ["reason": "write_ignored"], [.write]),
      ("the text could not be selected, so nothing was typed", [:], [.write, selectAll, key(0, command: true)]),
      ("the field was not focused, so no key was sent", [:], [.write, click]),
      ("a password field has the keyboard; nothing was written", [:], [press]),
      ("the field refused focus; nothing was clicked", [:], [.write, key(36)]),
      ("nothing was submitted: the keys could not start", [:], [.write, selectAll, click]),
      ("the field kept its selection; none was pressed and nothing was typed", [:], [.write]),
      ("the window stayed behind; the rest of this act was not sent, and what it sent before that stays", ["input_sent": true], [.write]),
      ("keyboard focus left the window, so the remaining keys were not sent", ["typed_chars": 3], [key(1, text: "s")]),
    ]
    for (detail, extra, inputs) in kept {
      XCTAssertEqual(broken(detail, extra, inputs), [], "\(detail) after \(inputs)")
    }

    let lies: [(String, JSON, [FakeInput])] = [
      ("the window did not come forward; nothing was sent", [:], [.write]),
      ("Nothing was sent: try again", ["input_sent": true], []),
      ("the element is disabled; nothing was done", [:], [press]),
      ("the state could not be read, so check sent nothing", [:], [click]),
      (ignored, [:], [.write, selectAll]),
      (ignored, [:], [.write, key(0, command: true)]),
      (ignored, [:], [.write, click]),
      (ignored, [:], [.write, .selection]),
      (ignored, [:], [press, .write]),
      (ignored, ["combos_sent": 1], [.write]),
      (ignored, ["typed_chars": 2], [.write]),
      (ignored, ["focus_click": true], [.write]),
      (ignored, ["selection_written": true], [.write]),
      ("the field did not take the write, and it could not be typed instead", ["reason": "write_ignored"], [.write, selectAll]),
      ("the field did not take the write, and it could not be typed instead", ["reason": "write_ignored", "focus_click": true], [.write]),
      ("the text could not be selected, so nothing was typed", [:], [key(1, text: "s")]),
      ("the text could not be selected, so nothing was typed", [:], [.paste]),
      ("the field was not focused, so no key was sent", [:], [key(0, command: true)]),
      ("the field was not focused, so no key was sent", [:], [selectAll]),
      ("a password field has the keyboard; nothing was written", [:], [.write]),
      ("the field refused focus; nothing was clicked", [:], [click]),
      ("something is over the control: none was sent", [:], [click]),
      ("another app is in front of that point; nothing was pressed", [:], [press]),
      ("nothing was submitted: the keys could not start", [:], [.action("AXConfirm")]),
      ("nothing was submitted: the keys could not start", [:], [key(36)]),
      ("the field kept its selection; none was pressed and nothing was typed", [:], [selectAll]),
    ]
    for (detail, extra, inputs) in lies {
      XCTAssertFalse(broken(detail, extra, inputs).isEmpty, "\(detail) with \(extra) after \(inputs)")
    }

    // A submit refused after the keys that repair its write pressed Select All, as it was once answered: the reason
    // and the sentence both say that nothing else went, and each is named.
    let was = broken("the field did not accept the text; nothing was submitted: \(ignored)", ["reason": "write_ignored", "combos_sent": 1, "input_sent": true],
                     [.write, selectAll])
    XCTAssertEqual(was.count, 2, "\(was)")
    // The flag of the fake alone is enough for the first promise, whatever kind the input was.
    XCTAssertFalse(SentWords.broken(by: ScreenError(.failed, "nothing was sent"), after: [], seen: true).isEmpty)
  }

  /// The list that the table is held against is one Mac's alone. A test makes its own Mac, so the list starts empty
  /// in every test, also in one that sends its acts without `sentChecked`: what the Mac of the test before it took
  /// in on the same thread is not there.
  func testAMacStartsWithNoneOfTheInputsOfTheMacBeforeIt() {
    let first = FakeMac()
    defer { first.inputSeen = false }
    first.saw(.paste)
    first.saw(.selection)
    XCTAssertEqual(first.inputs, [.paste, .selection], "in the order they came")
    let second = FakeMac()
    XCTAssertEqual(second.inputs, [])
    second.saw(.attribute)
    XCTAssertEqual(second.inputs, [.attribute])
    // And a test clears it, as sentChecked does before each act.
    second.inputs = []
    XCTAssertEqual(second.inputs, [])
  }
}
