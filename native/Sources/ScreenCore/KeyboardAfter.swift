// Where an app's keyboard is once a click, a press or a focus act has settled, set against the element the act was
// aimed at. An act's reply says it in `keyboard`. Keys sent to an app with no target go wherever its keyboard is,
// whatever the act before them was aimed at, so a caller that sends such keys next reads here where they will go.
import Foundation

/// What a reply says of the keyboard after an act. Nothing is said where nothing is known: the app did not answer,
/// it names something the element is inside (a window, a page, a group), which says nothing finer, or it names the
/// element itself and that is no place to type.
public enum KeyboardAfter: String, Equatable {
  /// The element acted on is a place to type, and the app names it, or something inside it, as its focused
  /// element: keys sent to the app go into it.
  case target
  /// The app names another element: keys sent to the app go there.
  case elsewhere
  /// The app answers that it has no focused element.
  case nothing = "none"

  /// `focus` is the app's focused element set against the element acted on (FieldFocus).
  ///
  /// `inside` says that what the app names is that element or is inside it in the tree. Something the element only
  /// says is its own (the option a combo box names in a list outside it) is not, though text typed for the box
  /// would reach it: nothing is said of that, in either direction.
  ///
  /// `placeToType` says that the element acted on is itself a place to type (ClickLadder.takesCaret): a page, a
  /// group or a scroll area with a field somewhere inside it is none, wherever the keyboard is in it.
  ///
  /// `anotherSecure` says that what the app names is a password field and is not the element acted on: the keyboard
  /// in a password field is said of that field alone, never of something around it.
  public static func word(focus: FieldFocus, inside: @autoclosure () -> Bool, placeToType: @autoclosure () -> Bool,
                          anotherSecure: @autoclosure () -> Bool) -> KeyboardAfter? {
    switch focus {
    case .onField: return inside() && placeToType() && !anotherSecure() ? KeyboardAfter.target : nil
    case .elsewhere: return KeyboardAfter.elsewhere
    case .nothing: return KeyboardAfter.nothing
    case .around, .unread: return nil
    }
  }
}

extension Runner {
  /// An app's focused element, read already, set against `field`: what `fieldFocus` does for a reading it makes
  /// itself. The walk goes up from the element the app names, and ends at the field, at something the field owns,
  /// or at the first element the field is inside too. Nothing is walked where the app names the field itself, or
  /// names nothing.
  func judged(_ reading: FocusReading<P.Element>, against field: P.Element) -> FieldFocus {
    guard case .named(let focused) = reading else { return FieldFocus.judge(field: field, focused: reading, above: [], under: []) }
    if focused == field { return .onField }
    let under = holders(of: field)
    let owned = platform.ownedElements(field)
    let above: (elements: [P.Element], cut: Bool) = under.elements.contains(focused) ? ([], false)
      : holders(of: focused) { $0 == field || owned.contains($0) || under.elements.contains($0) }
    // What the app names in something the field owns is asked for its role, and only there: a text field of its
    // own takes the keys itself.
    let inOwned = !owned.isEmpty && (owned.contains(focused) || above.elements.contains(where: { owned.contains($0) }))
    let editor = inOwned && platform.info(focused).map { AXTree.textRoles.contains($0.role) } == true
    return FieldFocus.judge(field: field, focused: reading, above: above.elements, under: under.elements, owned: owned,
                            cut: under.cut || above.cut, ownedEditor: editor)
  }

  /// What an act's reply says of the keyboard: the app's focused element, read once the act has settled, set
  /// against the element `e` the act was aimed at. The element is asked whether it is a place to type only where
  /// the app names it or something inside it, and what the app names is asked whether it is a password field only
  /// there too. One that does not answer that is not known to be none, so nothing is said of the keyboard.
  func keyboardAfter(_ reading: FocusReading<P.Element>, on e: P.Element, _ info: NodeInfo) -> KeyboardAfter? {
    var named: P.Element?
    if case .named(let focused) = reading { named = focused }
    return KeyboardAfter.word(focus: judged(reading, against: e),
                              inside: named.map { focused in focused == e || holders(of: focused, until: { $0 == e }).elements.last == e } ?? false,
                              placeToType: takesCaret(e, info),
                              anotherSecure: named.map { $0 != e && platform.info($0)?.secure != false } ?? false)
  }
}
