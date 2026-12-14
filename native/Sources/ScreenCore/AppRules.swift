// App rules as the helper applies them: which apps are hidden from agents. Policy lives in core
// (packages/core/src/policy); the helper holds its last line. A rule reads the same on both sides:
//   - bundle ids compare without regard to case, as macOS does
//   - a rule is one bundle id, or the start of one followed by `*` for every app whose id starts with it. That
//     final `*` is the only character with a meaning: every other one names itself, `_` and `.` too
//   - of a client's own rules the most specific that matches decides: an exact id before any family, then the
//     longest family
// Which characters a key may hold is checked where the owner writes one, in the policy file (config.ts in core),
// and not here: the helper compares whatever a client states.
// Two things are the helper's own:
//   - the built-in list is a floor: an app on it is hidden from every client, and no rule a client sends opens it
//   - a request is judged by the rules it states. One that states none is judged by the built-in list alone, and
//     nothing a request states is kept for the next one or reaches another client (HiddenApps, MacWindows.swift)
import Foundation

public struct HiddenRules: Sendable {
  /// Password managers, sign-in sheets and payment sheets: hidden for every client, whatever its rules say. The
  /// same list as HIDDEN_DEFAULTS in packages/core/src/policy/profiles.ts: a core test reads this array and
  /// compares the two, so keep it one literal.
  public static let builtin: [String] = [
    "com.1password.*", "com.agilebits.*", "com.bitwarden.*", "com.dashlane.*", "com.lastpass.*", "com.yubico.*",
    "com.apple.keychainaccess", "com.apple.Passwords", "com.apple.Passwords.MenuBarExtra", "com.apple.AuthenticationServices*",
    "com.apple.PassKit.PaymentAuthorizationUIExtension", "com.apple.AMSUIPaymentViewService", "com.apple.Passbook", "com.apple.PassbookUIService",
  ]

  /// A rule ready to match: its text lower-cased, as bytes so the comparison is the plain one core makes.
  struct Pattern: Sendable {
    let text: [UInt8]
    let family: Bool

    /// Nil for a `*` anywhere but the end, or on its own: core never sends one, and it would match nothing.
    init?(_ rule: String) {
      let lower = rule.lowercased()
      guard let star = lower.firstIndex(of: "*") else { text = Array(lower.utf8); family = false; return }
      guard star != lower.startIndex, lower.index(after: star) == lower.endIndex else { return nil }
      text = Array(lower[..<star].utf8); family = true
    }

    /// How exactly this rule names the app: nil when it does not match, the length it spells out for a family,
    /// and above any family for an exact id.
    func specificity(_ id: [UInt8]) -> Int? {
      if family { return id.starts(with: text) ? text.count : nil }
      return id == text ? Int.max : nil
    }
  }

  /// The built-in list, read once: every request makes its own rules.
  private static let floor: [Pattern] = builtin.compactMap(Pattern.init)
  private let builtin: [Pattern], hidden: [Pattern], visible: [Pattern]

  /// `hidden` and `visible` are one client's rules as one request states them: the ones that hide an app, and the
  /// ones that keep it visible (drive, look, prompt).
  public init(hidden: [String] = [], visible: [String] = []) {
    self.builtin = Self.floor
    self.hidden = hidden.compactMap(Pattern.init)
    self.visible = visible.compactMap(Pattern.init)
  }

  /// The same over another built-in list, for a test of the client's rules alone.
  init(builtin: [String], hidden: [String] = [], visible: [String] = []) {
    self.builtin = builtin.compactMap(Pattern.init)
    self.hidden = hidden.compactMap(Pattern.init)
    self.visible = visible.compactMap(Pattern.init)
  }

  /// Whether this bundle id is hidden. An app with no bundle id is never hidden by a rule.
  public func isHidden(_ bundle: String) -> Bool {
    guard !bundle.isEmpty else { return false }
    let id = Array(bundle.lowercased().utf8)
    func best(_ rules: [Pattern]) -> Int { rules.compactMap { $0.specificity(id) }.max() ?? -1 }
    // The built-in list first: it holds against every rule a client sends, however exactly that rule names the app.
    if best(builtin) >= 0 { return true }
    // Then the client's own two lists: a hidden rule holds unless a visible rule names the app more exactly.
    let sent = best(hidden)
    return sent >= 0 && sent >= best(visible)
  }
}
