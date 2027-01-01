// Accessibility mutations graded by what their error proves, typed values, the light state read before and after an
// accessibility action, and the semantic verbs built on them. Follows vercel-labs/agent-desktop (Apache-2.0):
// ax_mutation.rs for the grading, chain_value_write.rs for typed writes, toggle_state.rs and select/ for the verbs.
import Foundation

/// An AXError's raw values, so the grading is testable without ApplicationServices.
public enum AXCode {
  public static let success: Int32 = 0, failure: Int32 = -25200, illegalArgument: Int32 = -25201
  public static let invalidUIElement: Int32 = -25202, cannotComplete: Int32 = -25204
  public static let attributeUnsupported: Int32 = -25205, actionUnsupported: Int32 = -25206
  public static let notImplemented: Int32 = -25208, apiDisabled: Int32 = -25211, noValue: Int32 = -25212

  /// What an accessibility call's error proves. A perform's attributeUnsupported or noValue proves nothing (responders
  /// return both after acting), so it is uncertain; for an attribute write it means the attribute is not there.
  public static func grade(_ code: Int32, write: Bool) -> AXOutcome {
    switch code {
    case success: return .ok
    // apiDisabled means this process lost the Accessibility grant: an event fallback needs the same grant, so it is
    // a denial, never a reason to fall back. Follows vercel-labs/agent-desktop (Apache-2.0), ax_mutation.rs.
    case apiDisabled: return .denied
    case actionUnsupported, notImplemented, illegalArgument: return .unsupported("AXError \(code)")
    case invalidUIElement: return write ? .unsupported("the element is gone") : .failed("the element is gone")
    case attributeUnsupported, noValue: return write ? .unsupported("AXError \(code)") : .failed("AXError \(code)")
    default: return .failed("AXError \(code)")   // failure, cannotComplete, anything else: it may have happened
    }
  }

  /// Whether a failed read left its question open: the app did not answer in time (cannotComplete), so what was
  /// asked for may well be there. Any other error is an answer: the element is gone, or has no such attribute.
  public static func unanswered(_ code: Int32) -> Bool { code == cannotComplete }

  /// Whether the app is there and was too busy to answer a read that took `seconds`. A process with no accessibility
  /// at all comes back with cannotComplete too, within milliseconds, and asking it again gets the same.
  public static func hung(_ code: Int32, after seconds: TimeInterval) -> Bool { unanswered(code) && seconds >= 0.25 }

  /// Whether the app has answered an action that was performed. `code` is what the call came back with, nil while
  /// it has not come back. A call that came back as cannotComplete was not answered in the time a call is given,
  /// and the app may act on it yet. Any other error is an answer: the app is not holding the action.
  public static func answered(_ code: Int32?) -> Bool { code.map { !unanswered($0) } ?? false }
}

public extension AXOutcome {
  /// Accessibility is turned off for this process (apiDisabled). Carried as an uncertain failure so every caller
  /// that does not ask `isDenied` still never sends anything again; the runner turns it into `no_grant`.
  static let deniedReason = "AXError -25211: accessibility is not granted"
  static let denied = AXOutcome.failed(deniedReason)
  var isDenied: Bool { self == .denied }

  /// macOS says the attribute cannot be written, so the write was never sent. Carried as a certain refusal, the way
  /// `denied` is carried as a failure: a caller that does not ask still falls back as before, and one that asks
  /// compares the whole outcome with the one built here for the attribute it wrote. The runner gives it a reason.
  static func notSettable(_ attribute: String) -> AXOutcome { .unsupported("\(attribute) is not settable") }
  func isNotSettable(_ attribute: String) -> Bool { self == .notSettable(attribute) }

  /// The question got no answer. Compared whole, like `notSettable`, and only for the two errors of an app that was
  /// busy or failed the call: that app may answer the next time, so the same request may be sent again. Any other
  /// error to the question is the element's standing answer, and asking again would get it again.
  static func settableUnknown(_ attribute: String, _ code: Int32) -> AXOutcome { .unsupported("macOS did not say whether \(attribute) is settable: AXError \(code)") }
  func isSettableUnknown(_ attribute: String) -> Bool { [AXCode.failure, AXCode.cannotComplete].contains { self == .settableUnknown(attribute, $0) } }

  /// The app answered a write with ok, and what was read back does not show it: a selection that does not cover
  /// the text it was written for, a container that does not list the element it was told to select. Carried as a
  /// certain refusal, the way `notSettable` is, so that a caller goes on to its next way as it did. It is input
  /// all the same: the write went, and what it changed is not known. So whoever counts what an act sent asks
  /// `sentNothing`, and not whether the outcome is a refusal (Delivery.went).
  static func answeredNotShown(_ why: String) -> AXOutcome { .unsupported(why + answeredMark) }
  static let answeredMark = ": the app answered the write"
  var wasAnswered: Bool {
    if case .unsupported(let why) = self { return why.hasSuffix(Self.answeredMark) }
    return false
  }
  /// A certain refusal that proves nothing went to the app: the element does not take the write, the attribute is
  /// read-only. One the app answered is not that. `denied` is not asked here: it is a failure, and has `isDenied`.
  var sentNothing: Bool {
    if case .unsupported = self { return !wasAnswered }
    return false
  }

  /// What the answer to "can this attribute be written" proves about a write: nil when it may be sent. Only macOS
  /// saying no is a statement about the attribute. A question that failed says nothing about it (the element is gone,
  /// the app did not answer), so that outcome is a refusal of its own and never the read-only one. The write is not
  /// sent either way, which keeps it certain: whatever a refused write falls back to still follows.
  static func unwritable(_ code: Int32, settable: Bool, _ attribute: String) -> AXOutcome? {
    switch code {
    case AXCode.success: return settable ? nil : .notSettable(attribute)
    case AXCode.apiDisabled: return .denied
    case AXCode.invalidUIElement: return .unsupported("the element is gone")
    case AXCode.attributeUnsupported: return .unsupported("the element has no \(attribute)")
    default: return .settableUnknown(attribute, code)
    }
  }
}

/// A typed attribute value for a write.
public enum AXAttrValue: Equatable {
  case bool(Bool), int(Int), double(Double), string(String)
}

/// The kind of value an element holds now, which a written string is coerced to.
public enum ValueKind: Equatable { case bool, number, string, none }

public enum ValueCoercion {
  static let toggleRoles: Set<String> = ["AXCheckBox", "AXRadioButton", "AXSwitch", "AXDisclosureTriangle"]
  static let numberRoles: Set<String> = ["AXSlider", "AXIncrementor", "AXValueIndicator", "AXLevelIndicator", "AXProgressIndicator", "AXStepper"]

  /// A toggle's state from text: true/false, on/off, yes/no, 1/0. nil when it says neither.
  public static func flag(_ s: String) -> Bool? {
    switch s.trimmingCharacters(in: .whitespaces).lowercased() {
    case "true", "1", "on", "yes", "checked": true
    case "false", "0", "off", "no", "unchecked": false
    default: nil
    }
  }

  /// The value to write for `text` on an element with this role and current value kind: 1 or 0 for toggles, a number
  /// for sliders and steppers, the text otherwise. nil when the text cannot be that type ("abc" for a slider).
  /// A number control that holds text gets its number as text: a web page's number input is one, and a number
  /// written to it empties it. `otherKind` asks for the kind this would not pick (text for a number, a number for
  /// text), for a control that kept its value after the first; nil where a control has one kind only.
  public static func coerce(_ text: String, role: String, subrole: String = "", current: ValueKind, otherKind: Bool = false) -> AXAttrValue? {
    if toggleRoles.contains(role) || subrole == "AXSwitch" || subrole == "AXToggle" {
      guard !otherKind, let f = flag(text) else { return nil }
      return current == .bool ? .bool(f) : .int(f ? 1 : 0)
    }
    if numberRoles.contains(role) || (current == .number && !AXTree.textRoles.contains(role)) {
      let number = text.trimmingCharacters(in: .whitespaces)
      guard let d = Double(number), d.isFinite else { return nil }
      return (current == .string) != otherKind ? .string(number) : .double(d)
    }
    if otherKind { return nil }
    if current == .bool, let f = flag(text) { return .bool(f) }
    return .string(text)
  }
}

/// The parts of an element's state an accessibility action can change. Secure fields never carry a value.
public struct AXState: Equatable {
  public var value: String?
  public var selected: Bool?
  public var expanded: Bool?
  public var focused: Bool?
  public var enabled: Bool?
  public var secure = false
  public init(value: String? = nil, selected: Bool? = nil, expanded: Bool? = nil, focused: Bool? = nil,
              enabled: Bool? = nil, secure: Bool = false) {
    self.value = secure ? nil : value; self.selected = selected; self.expanded = expanded; self.focused = focused
    self.enabled = enabled; self.secure = secure
  }
  /// Checked: a checkbox, radio button or switch's value is 1 (2 is mixed).
  public var checked: Bool? { value.flatMap { ValueCoercion.flag($0) } }

  /// Whether an element is open, for a verb that acts on it, from what the app answers for AXDisclosing and
  /// AXExpanded. Either one true is open: a browser answers AXDisclosing false for a disclosure of a page whose
  /// AXExpanded says it is open. Otherwise the answer there is, as it comes (AXDisclosing first), and nil where
  /// the app gave none.
  public static func open(disclosing: Bool?, expanded: Bool?) -> Bool? {
    disclosing == true || expanded == true ? true : disclosing ?? expanded
  }
}

extension Effect {
  /// The effect an accessibility action had, from the target's state before and after. A change is evidence either
  /// way. No change proves no effect only when the action was aimed at that state (`targeted`: a set value, a check,
  /// a toggle's press); a plain button's press acts elsewhere, so it stays unknown. A secure field, an element with
  /// nothing to compare, or one gone after the action is unknown.
  public static func ax(before: AXState?, after: AXState?, targeted: Bool, focus: Bool = false) -> Effect {
    guard let b = before, let a = after, !b.secure, !a.secure else { return .unknown }
    // A toggle may disable itself while waiting for permission, before its value changes.
    if let before = b.enabled, let after = a.enabled, before != after { return .changed }
    let fb = focus ? b.focused : nil, fa = focus ? a.focused : nil
    let measured = b.value != nil || b.selected != nil || b.expanded != nil || fb != nil
    guard measured || a.value != nil || a.selected != nil || a.expanded != nil || fa != nil else { return .unknown }
    if b.value != a.value || b.selected != a.selected || b.expanded != a.expanded || fb != fa { return .changed }
    return targeted && measured ? .noEffect : .unknown
  }
}

/// Built-in verbs for `act: action` (screen_click's action) that work across apps, before the element's own actions.
public enum Semantic: String, CaseIterable {
  case select, expand, collapse, check, uncheck, clear
  case scrollTo = "scroll_to"
  /// Brings a dropdown to an option named by `text` (ChooseOption.swift).
  case choose
  public static func parse(_ name: String) -> Semantic? {
    Semantic(rawValue: name.lowercased().replacingOccurrences(of: "-", with: "_").replacingOccurrences(of: " ", with: "_"))
  }
}
