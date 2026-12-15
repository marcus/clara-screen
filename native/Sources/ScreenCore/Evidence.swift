// What an effect verdict rests on. An act's reply says `changed`, `no_effect` or `unknown`. This is the evidence
// behind the word: the kinds the runner compares before and after an act, and the rules that draw the verdict from
// them. All of it is pure, so it runs under test without a desktop.
import Foundation

/// One kind of evidence, as the reply names it in `basis`.
public enum Basis: String, CaseIterable {
  /// The element's own value, selection, expanded or enabled state, and for a focus act its focus.
  case state
  /// The element's name.
  case label
  /// The element is no longer there.
  case gone
  /// The picture around the point.
  case pixels
  /// The picture of the window away from the point.
  case windowPixels = "window_pixels"
  /// The app's keyboard focus went to another element, or the window came forward.
  case focus
  /// A window above the app layer (a panel, a pop-up menu) opened or closed.
  case chrome
  /// A menu opened or closed.
  case menu
  /// Another window of the app opened or closed: a sheet, a dialog, a document.
  case windows
  case windowClosed = "window_closed"
  case windowMinimized = "window_minimized"
  /// The window moved or changed size.
  case windowFrame = "window_frame"
  /// The window's title.
  case title
  /// A table's sort order.
  case sort

  /// Evidence at the act's own target. A window above the app layer and the picture away from the point are
  /// elsewhere: they change for reasons of their own, so alone they do not show a click reached its target.
  public var atTarget: Bool { self != .chrome && self != .windowPixels }
}

/// The evidence one act gathered, and the verdict it comes to.
public struct Evidence: Equatable {
  /// Kinds that changed and show the act did something.
  public private(set) var changed: [Basis] = []
  /// Kinds that changed without showing the act did what it was for: the picture after a drag sent as window
  /// events, which a drag that started and never dropped changes too, and a window's new title after a click sent
  /// as pointer events whose picture read the same, which a window can change with no click arriving. And a kind
  /// that could not be compared where the comparison was due: the keyboard focus around such a click, where the
  /// app answered one of the two reads of it and not the other.
  public private(set) var unsettled: [Basis] = []
  /// Kinds that stayed the same where a change was due, and so speak for no effect: the picture around a pointer
  /// click, the state an act was aimed at. What stayed the same without saying anything is not kept.
  public private(set) var same: [Basis] = []

  public init() {}

  public mutating func changed(_ kind: Basis) { if !changed.contains(kind) { changed.append(kind) } }
  public mutating func unsettled(_ kind: Basis) { if !unsettled.contains(kind) { unsettled.append(kind) } }
  public mutating func same(_ kind: Basis) { if !same.contains(kind) { same.append(kind) } }

  /// A verdict read somewhere else (an element's state, a typed field's value), with the kind it rests on. An
  /// `unknown` adds nothing.
  public mutating func add(_ effect: Effect, _ kind: Basis) {
    switch effect {
    case .changed: changed(kind)
    case .noEffect: same(kind)
    case .unknown: break
    }
  }

  /// Any change that shows the act did something is `changed`. A change that does not settle it is `unknown`, even
  /// beside a comparison that stayed the same. A comparison that stayed the same where the act was aimed is
  /// `no_effect`. With nothing to compare nobody knows.
  public var effect: Effect {
    if !changed.isEmpty { return .changed }
    if !unsettled.isEmpty { return .unknown }
    return same.isEmpty ? .unknown : .noEffect
  }

  /// What the verdict rests on: for `changed` the kinds that changed, for `no_effect` the kinds that stayed the
  /// same where a change was due, for `unknown` the kinds that leave it unsettled. Empty when nothing could be
  /// compared.
  public var basis: [Basis] {
    if !changed.isEmpty { return changed }
    return unsettled.isEmpty ? same : unsettled
  }

  /// Whether something at the act's own target changed. Until it has, the cheaper looks elsewhere are still worth
  /// taking, so that a verdict never rests on a window above the app layer alone when more was there to see.
  public var changedAtTarget: Bool { changed.contains(where: \.atTarget) }
}

public extension Effect {
  /// What two captures of a window say when compared: the picture around the point changed, only the picture of
  /// the window away from it did, neither did, or the captures cannot be compared.
  enum Picture: Equatable { case near, window, same, unreadable }

  /// A picture that reads the same is looked at this many more times, this far apart, before it counts as no
  /// effect: a view can paint its answer after the settle time.
  static let lateLooks = 2
  static let lateLookGap = 0.08

  /// Compares the two captures of an effect probe. The region around the point is colour when it is the size of
  /// one (so a thin selection outline shows) and grayscale otherwise; the thumbnail of the window is grayscale.
  /// With `whole`, the captures read the same only when both parts could be compared: a window that changed size
  /// between them is not known to look the same.
  static func picture(before: (thumb: [UInt8], region: [UInt8]), after: (thumb: [UInt8], region: [UInt8]),
                      whole: Bool = false) -> Picture {
    let window = differs(before.thumb, after.thumb)
    let near = before.region.count == rgbRegionBytes
      ? differsRGB(before.region, after.region) : differs(before.region, after.region, fraction: 0.01)
    if near == true { return .near }
    if window == true { return .window }
    let unread = whole ? window == nil || near == nil : window == nil && near == nil
    return unread ? .unreadable : .same
  }

  /// A focus act's verdict. The element's own focus flag turning on is a change, and so is the app's keyboard
  /// focus going to another element. A flag that stayed off proves nothing: web content and containers take the
  /// keyboard without saying so. Only an element that had the focus already is `no_effect`.
  static func focusAct(flag: Effect, hadFocus: Bool, appFocusMoved: Bool) -> (effect: Effect, basis: Basis?) {
    if flag == .changed { return (.changed, .state) }
    if appFocusMoved { return (.changed, .focus) }
    if flag == .noEffect, hadFocus { return (.noEffect, .state) }
    return (.unknown, nil)
  }
}
