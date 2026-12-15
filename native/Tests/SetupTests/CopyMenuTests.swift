import AppKit
import XCTest
import ScreenCore
@testable import clara_screen

extension NSPasteboard {
  /// A board of this test process alone. `withUniqueName()` names a board after a clock, so two test processes that
  /// ask in the same moment get one name, and with it one board. This name holds the process id and a UUID.
  static func ofThisProcess() -> NSPasteboard {
    NSPasteboard(name: NSPasteboard.Name("clara-screen-tests.\(ProcessInfo.processInfo.processIdentifier).\(UUID().uuidString)"))
  }
}

/// What takes Copy in one of the app's windows, standing in for a text view. It copies to a board of its own,
/// never the general one, and has something to copy only while something is selected.
private final class Selection: NSResponder, NSUserInterfaceValidations {
  var selected = ""
  var copies = 0
  var asked = [Selector?]()
  let board = NSPasteboard.ofThisProcess()

  @objc func copy(_ sender: Any?) {
    copies += 1
    board.clearContents()
    board.setString(selected, forType: .string)
  }

  func validateUserInterfaceItem(_ item: NSValidatedUserInterfaceItem) -> Bool {
    asked.append(item.action)
    return !selected.isEmpty
  }
}

/// A responder that takes `copy:` and no question about it.
private final class Unasked: NSResponder {
  @objc func copy(_ sender: Any?) {}
}

/// Copy in the Edit menu of the app's own windows: the item as the controller installs it, its enabled state as
/// AppKit works it out, and its action as AppKit sends it. Nothing here opens a window or reaches the general
/// pasteboard.
final class CopyMenuTests: XCTestCase {
  @MainActor private func menu() -> (copy: NSMenuItem, edit: NSMenu, selection: Selection, controller: SetupController) {
    _ = NSApplication.shared
    let controller = SetupController(watch: GrantWatch { (false, false) }, checkAtLaunch: false, explicitSetup: false)
    let selection = Selection()
    controller.copyResponder = { _ in selection }
    let edit = NSMenu(title: "Edit")
    controller.addEditCommands(to: edit)
    return (edit.items[0], edit, selection, controller)
  }

  /// Holds the board on another thread until the returned closure is called, as an agent's operation does while
  /// it saves a board whose owner supplies its data late. Three seconds at most, so a test fails instead of hanging.
  private func holdBoard() -> () -> Void {
    let held = DispatchSemaphore(value: 0), release = DispatchSemaphore(value: 0), done = DispatchSemaphore(value: 0)
    Thread.detachNewThread {
      Clipboard.onBoard {
        held.signal()
        _ = release.wait(timeout: .now() + 3)
      }
      done.signal()
    }
    held.wait()
    return {
      release.signal()
      done.wait()
    }
  }

  // The item is aimed at the controller, so AppKit asks the controller whether it is enabled. It was enabled
  // whenever anything took copy:, also with nothing selected.
  @MainActor func testCopyIsEnabledOnlyWhileSomethingIsSelected() {
    let (copy, edit, selection, controller) = menu()
    defer { selection.board.releaseGlobally() }
    XCTAssertEqual(copy.title, "Copy")
    XCTAssertEqual(copy.keyEquivalent, "c")
    XCTAssertTrue(copy.target === controller)

    edit.update()
    XCTAssertFalse(copy.isEnabled, "nothing is selected")
    XCTAssertEqual(Set(selection.asked), [#selector(NSText.copy(_:))], "the responder is asked about copy:, as AppKit asks it")

    selection.selected = "clara-screen setup"
    edit.update()
    XCTAssertTrue(copy.isEnabled)

    controller.copyResponder = { _ in nil }
    edit.update()
    XCTAssertFalse(copy.isEnabled, "nothing takes copy:")
    controller.copyResponder = { _ in NSObject() }
    edit.update()
    XCTAssertFalse(copy.isEnabled, "what was found does not take copy:")
    controller.copyResponder = { _ in Unasked() }
    edit.update()
    XCTAssertTrue(copy.isEnabled, "a responder that takes copy: and no question about it is taken to have something")
  }

  // What the controller asks is what a text view answers: a real one, in no window and never told to copy.
  @MainActor func testATextViewHasSomethingToCopyOnlyWhileTextIsSelected() {
    _ = NSApplication.shared
    let text = NSTextView(frame: NSRect(x: 0, y: 0, width: 200, height: 40))
    text.string = "clara-screen setup"
    text.setSelectedRange(NSRange(location: 0, length: 0))
    XCTAssertFalse(SetupController.canCopy(text), "nothing is selected")
    text.setSelectedRange(NSRange(location: 0, length: 12))
    XCTAssertTrue(SetupController.canCopy(text))
  }

  @MainActor func testCopyFromTheMenuCopiesTheSelectionOnce() {
    let (copy, _, selection, controller) = menu()
    defer { selection.board.releaseGlobally() }
    var beeps = 0
    controller.refuseCopy = { beeps += 1 }
    selection.selected = "clara-screen setup"
    XCTAssertTrue(NSApp.sendAction(copy.action!, to: copy.target, from: copy))
    XCTAssertEqual(selection.copies, 1)
    XCTAssertEqual(selection.board.string(forType: .string), "clara-screen setup")
    XCTAssertEqual(beeps, 0)
  }

  // AppKit writes the pasteboard for a Copy on the main thread. While an agent's operation holds the board on
  // another thread, the copy is not sent at all, the main thread does not wait, and the person hears why.
  @MainActor func testCopyFromTheMenuDoesNotRunWhileAnAgentHoldsTheBoard() {
    let (copy, _, selection, controller) = menu()
    defer { selection.board.releaseGlobally() }
    var beeps = 0
    controller.refuseCopy = { beeps += 1 }
    selection.selected = "clara-screen setup"
    let letGo = holdBoard()
    let start = Date()
    XCTAssertTrue(NSApp.sendAction(copy.action!, to: copy.target, from: copy))
    XCTAssertLessThan(Date().timeIntervalSince(start), 1)
    XCTAssertEqual(selection.copies, 0, "nothing is copied beside an agent's operation")
    XCTAssertEqual(beeps, 1)
    XCTAssertNil(selection.board.string(forType: .string))
    letGo()
    XCTAssertTrue(NSApp.sendAction(copy.action!, to: copy.target, from: copy))
    XCTAssertEqual(selection.copies, 1)
    XCTAssertEqual(beeps, 1)
  }

  // The shortcut reaches the action only through the enabled item, and anything else that calls it gets the same answer.
  @MainActor func testCopyWithNothingSelectedCopiesNothing() {
    let (copy, _, selection, controller) = menu()
    defer { selection.board.releaseGlobally() }
    var beeps = 0
    controller.refuseCopy = { beeps += 1 }
    XCTAssertTrue(NSApp.sendAction(copy.action!, to: copy.target, from: copy))
    XCTAssertEqual(selection.copies, 0)
    XCTAssertEqual(beeps, 1)
  }
}
