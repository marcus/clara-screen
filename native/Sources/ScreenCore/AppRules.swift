// App rules as the helper applies them: which apps are hidden from agents. Policy lives in core
// (packages/core/src/policy); the helper holds its last line, so a hidden app stays out of window lists and
// captures for every client, including one that sends no rules at all. A rule reads the same on both sides:
//   - bundle ids compare without regard to case, as macOS does
//   - a rule is one bundle id, or the start of one followed by `*` for every app whose id starts with it
//   - the most specific rule that matches decides: an exact id before any family, then the longest family
//   - of two rules as specific, the client's wins over the built-in list, which is how an owner opens a default
import Foundation

public struct HiddenRules: Sendable {
  /// Password managers, sign-in sheets and payment sheets. Hidden for every client unless its rules name the app
  /// at least as exactly. The same list as HIDDEN_DEFAULTS in packages/core/src/policy/profiles.ts: a core test
  /// reads this array and compares the two, so keep it one literal.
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

  private let builtin: [Pattern], hidden: [Pattern], visible: [Pattern]

  /// `hidden` and `visible` are the client's rules: the ones that hide an app, and the ones that keep it visible
  /// (drive, look, prompt). Together they are one statement, so both are replaced at once.
  public init(builtin: [String] = HiddenRules.builtin, hidden: [String] = [], visible: [String] = []) {
    self.builtin = builtin.compactMap(Pattern.init)
    self.hidden = hidden.compactMap(Pattern.init)
    self.visible = visible.compactMap(Pattern.init)
  }

  /// Whether the most specific rule for this bundle id hides it. An app with no bundle id is never hidden by a rule.
  public func isHidden(_ bundle: String) -> Bool {
    guard !bundle.isEmpty else { return false }
    let id = Array(bundle.lowercased().utf8)
    func best(_ rules: [Pattern]) -> Int { rules.compactMap { $0.specificity(id) }.max() ?? -1 }
    let shown = best(visible), sent = best(hidden)
    // The client's hidden rule holds against its own visible rule unless that one is more specific. The built-in
    // list holds only against a less specific visible rule: the same id, or the same family, opens it.
    return (sent >= 0 && sent >= shown) || best(builtin) > shown
  }
}
