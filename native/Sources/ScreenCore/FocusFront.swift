import Foundation

/// Whether a keyboard focus written to an element through accessibility brings the element's app to the front, as
/// far as two reads of the element tell. A browser on WebKit activates itself when an element of its page is given
/// the focus that way. Every element of a Chromium page lists ChromeAXNodeId among its attributes and takes the
/// write where it is, and so does an app's own control, which is in no web area.
///
/// A read that failed says neither. An app that did not answer for what an element is inside is not an app with no
/// page there, and a list of attributes that did not come is not a list without the name. A focus written on the
/// first would bring a browser forward, and one held back on the second would refuse a field that takes the write
/// where it is.
public enum FocusFront: Equatable {
  case stays    // the write is taken where the app is
  case comes    // the app comes to the front for it
  case unread   // a read on the way failed, so neither is known

  /// `inPage` is whether the element is inside a web area, and nil when the walk up from it could not say
  /// (PageWalk.inPage). `listsChromium` is whether it lists ChromeAXNodeId, and nil when its list of attributes did
  /// not come (AttributeNames.hold). It is asked only of an element that is in a page, or may be: one that lists
  /// the name takes the write where it is, in a page or not.
  public static func judge(inPage: Bool?, listsChromium: () -> Bool?) -> FocusFront {
    if inPage == false { return .stays }
    guard let chromium = listsChromium() else { return .unread }
    if chromium { return .stays }
    return inPage == true ? .comes : .unread
  }
}

/// The walk up from an element toward a browser's web area, with the error of every read kept.
public enum PageWalk {
  /// How many elements one walk looks at. A tree is read to 128 levels, so no ref is deeper than that: the bound
  /// is there for a tree whose parents loop.
  public static let bound = 512

  /// Whether `start` is a web area or inside one. `role` reads an element's role and `parent` the element it is
  /// inside, each with the AXError of its read as a number.
  ///
  /// True as soon as a web area is found, whatever was not answered below it. False only when the walk came to the
  /// top of the tree, which is an element that answers that it has no parent, with every role on the way answered.
  /// Nil when neither can be said: a parent that was not answered, a role that was not answered under a top that
  /// was reached (that element may be the web area), or a walk that came to its bound.
  public static func inPage<E>(from start: E, role: (E) -> (code: Int32, role: String?),
                               parent: (E) -> (code: Int32, element: E?)) -> Bool? {
    var current = start, blind = false
    for _ in 0..<bound {
      let named = role(current)
      if named.code == AXCode.success {
        if named.role == "AXWebArea" { return true }
      } else if !answersNone(named.code) {
        blind = true
      }
      let above = parent(current)
      if above.code == AXCode.success, let next = above.element {
        current = next
        continue
      }
      // An element that has no parent is the top of the tree, and so is one that names something that is no element.
      if above.code == AXCode.success || answersNone(above.code) { return blind ? nil : false }
      return nil
    }
    return nil
  }

  /// The app answered that the element has no such value. That is an answer, where a timeout or any other failure
  /// is none (FocusReading.read).
  static func answersNone(_ code: Int32) -> Bool { code == AXCode.noValue || code == AXCode.attributeUnsupported }
}

/// An element's own list of attribute names, with the error of the read kept.
public enum AttributeNames {
  /// Whether the list holds `name`. Nil when the list did not come, which is not a list without the name.
  public static func hold(_ name: String, code: Int32, names: [String]?) -> Bool? {
    guard code == AXCode.success, let names else { return nil }
    return names.contains(name)
  }
}
