import Foundation

// Keys or text that name an element whose focus `type` does not confirm for itself (Runner.confirmsFocus): keys
// aimed at a ref, text for a row, a page or a canvas, text for a password field. In front as behind they go only on
// the app's own word for where its keyboard is, read after the focus was written (Runner.keyboardTo).

/// What the reads of a selection say about one element of a table, an outline or a list.
public enum SelectionReading: Equatable {
  case selected      // the element says it is selected, or its container lists it among what is selected
  case notSelected   // every read was answered, and none of them holds the element
  case unread        // a read failed or was not answered: nothing is known about the selection

  /// What the reads say when none of them held the element. `codes` are their AXErrors: the read of the element's
  /// own selected attribute, and those of what its container lists as selected. An attribute that is not there, or
  /// that has no value, is an answer: nothing is selected through it. Any other failure is a read that did not
  /// come, and a selection that was not read is not an element that is not selected.
  public static func unheld(codes: [Int32]) -> SelectionReading {
    codes.allSatisfy { $0 == AXCode.success || $0 == AXCode.noValue || $0 == AXCode.attributeUnsupported } ? .notSelected : .unread
  }
}

/// Whether the keyboard an app has on a table, an outline or a list is there for an element inside it.
public enum SelectionHold: Equatable {
  case away                  // the app does not name such a container of the element as its keyboard focus
  case selected              // it names the element's own, and the element is selected in it: keys act on it there
  case notSelected(String)   // it names the element's own (called this), and the element is not selected in it
  case unread(String)        // it names the element's own (called this), and the selection could not be read
}

extension Runner {
  /// The roles that hold a selection and take the keys for it: a table, an outline, a list, a grid, a browser. Never
  /// a window, a group, a scroll area or a page, which say nothing about which of their elements keys act on.
  static var selectionContainers: Set<String> { ["AXTable", "AXOutline", "AXList", "AXGrid", "AXBrowser"] }

  /// How far above an element its selection container is looked for: as far as a selection is written (selectChild).
  static var selectionReach: Int { 6 }

  /// Whether the app has its keyboard on the table, outline, list, grid or browser that `e` belongs to, and whether
  /// `e` is selected in it. A row, a cell or an item never takes the keyboard itself: its container has it, and the
  /// element has the selection, so the container is where the app sends keys for that element. One that is not
  /// selected there is not what those keys would act on.
  ///
  /// The container has to be the element's own: the element is inside it, at most `selectionReach` levels up, and
  /// nothing between the two is a table, an outline or a list itself. Two reads for an app whose keyboard is
  /// anywhere else: its focused element, and that element's role.
  func selectionHold(of e: P.Element, pid: Int32) -> SelectionHold {
    guard case .named(let named) = platform.focusReading(pid: pid), named != e,
          let role = platform.box(named)?.role, Self.selectionContainers.contains(role) else { return .away }
    var between: [P.Element] = [], current = e, reached = false
    for _ in 0..<Self.selectionReach {
      guard let parent = platform.parent(current) else { break }
      if parent == named { reached = true; break }
      between.append(parent)
      current = parent
    }
    guard reached, !between.contains(where: { platform.box($0).map { Self.selectionContainers.contains($0.role) } == true }) else { return .away }
    let reading = platform.selectionReading(of: e, in: named)
    if reading == .selected { return .selected }
    let container = platform.info(named).map(Self.called) ?? AXTree.shortRole(role)
    return reading == .unread ? .unread(container) : .notSelected(container)
  }

  /// The refusal for an element that the app does not name as its keyboard focus after the focus was written to it,
  /// where no click is tried for it: keys aimed at a ref, text for a row, a page or a password field. The write was
  /// answered with ok, which alone says nothing. The app goes on naming another element, names only something the
  /// element is inside (a window that kept the keyboard reads like that), or names nothing. The keys would go
  /// wherever the keyboard is, so none went. The reason is the one of a write the element refused: the same call
  /// would be refused again, and the way on is a click and then keys with no target. What the app names is called
  /// by role and label, never by what is in it.
  static func keyboardNotTaken(_ a: ActRequest, _ w: WindowInfo, _ info: NodeInfo?, _ focus: FieldFocus, names held: String?) -> ScreenError {
    let name = info.map(called) ?? "the element"
    let held = held ?? "another element"
    let what: String
    switch focus {
    case .around: what = "\(w.app) names only \(held), which it is inside, as its keyboard focus"
    case .nothing: what = "\(w.app) names no element as its keyboard focus"
    default: what = "\(w.app) kept its keyboard focus on \(held)"
    }
    let text = a.op == .type || a.keys.contains(where: Keys.isTextKey)
    let way = info?.secure == true && text ? "Use set_value, which needs no keyboard focus" : "Click it first: keys sent with no target then go to it"
    return ScreenError(.failed, "\(name) did not take the keyboard: after the focus was written \(what), so no key was sent. \(way)",
                       retryable: false, extra: ["reason": "focus_refused"])
  }

  /// The refusal for a row, a cell or an item that is not selected in the table, outline or list the app has its
  /// keyboard on. Keys sent now would act on what is selected there, which is not the element that was named, so
  /// none went. Selecting it is the way on: after that the same call goes, and so do keys with no target.
  static func notSelected(_ w: WindowInfo, _ info: NodeInfo?, in container: String) -> ScreenError {
    let name = info.map(called) ?? "the element"
    return ScreenError(.failed, "\(w.app) has its keyboard on \(container), and \(name) is not selected in it: keys act on what is selected there, so none was sent. "
                         + "Select it first (the select action, or a click), then send this again by ref or with no target",
                       retryable: false, extra: ["reason": "focus_refused"])
  }

  /// The refusal for an app that did not answer where its keyboard is after the focus was written, or whether the
  /// element is selected in the container that has the keyboard (`selectionIn`). A read that failed is not a
  /// refusal of the element's and not an element that is not selected: where the keys would go could not be told,
  /// so none went. At most a focus write went, which the same call repeats, so it is one to send again.
  static func keyboardUnread(_ w: WindowInfo, _ info: NodeInfo?, selectionIn container: String? = nil) -> ScreenError {
    let name = info.map(called) ?? "the element"
    let what = container.map { "whether \(name) is selected in \($0), which has its keyboard" }
      ?? "which element has its keyboard focus after the focus was written to \(name)"
    return ScreenError(.failed, "\(w.app) did not answer \(what), so no key was sent; it may be busy, so send the call again",
                       retryable: true, extra: ["reason": "focus_unknown"])
  }
}
