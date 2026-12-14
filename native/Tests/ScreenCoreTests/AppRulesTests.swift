import XCTest
@testable import ScreenCore

/// App rules read the same in the helper as in core: packages/core/test/policy.test.ts walks the same cases.
final class AppRulesTests: XCTestCase {
  func testBundleIdsMatchWithoutRegardToCase() {
    let rules = HiddenRules(builtin: [], hidden: ["com.Example.Notes", "COM.EXAMPLE.TOOLS.*"])
    XCTAssertTrue(rules.isHidden("com.example.notes"))
    XCTAssertTrue(rules.isHidden("COM.EXAMPLE.NOTES"))
    XCTAssertTrue(rules.isHidden("com.example.tools.Grep"))
    XCTAssertFalse(rules.isHidden("com.example.notebook"))
    XCTAssertFalse(rules.isHidden(""), "an app with no bundle id is not hidden by a rule")
  }

  func testTheBuiltInListHidesFamiliesAndNothingThatOnlyLooksLikeOne() {
    let rules = HiddenRules()
    for bundle in ["com.1password.1password", "com.1password.safari", "com.agilebits.onepassword7", "com.agilebits.onepassword-osx",
                   "com.bitwarden.desktop", "com.dashlane.Dashlane", "com.lastpass.LastPass", "com.yubico.ykman",
                   "com.apple.Passwords", "COM.APPLE.passwords", "com.apple.Passwords.MenuBarExtra", "com.apple.keychainaccess",
                   "com.apple.AuthenticationServicesCore.AuthenticationServicesAgent", "com.apple.PassKit.PaymentAuthorizationUIExtension",
                   "com.apple.AMSUIPaymentViewService", "com.apple.Passbook", "com.apple.PassbookUIService"] {
      XCTAssertTrue(rules.isHidden(bundle), bundle)
    }
    for bundle in ["com.1passwords.app", "com.example.1password", "com.example.bitwarden.desktop", "com.apple.TextEdit"] {
      XCTAssertFalse(rules.isHidden(bundle), bundle)
    }
  }

  func testNoRuleAClientSendsOpensTheBuiltInList() {
    let builtIn = ["com.1password.1password", "com.1password.safari", "com.agilebits.onepassword7", "com.apple.Passwords", "com.apple.keychainaccess",
                   "com.apple.Passwords.MenuBarExtra", "com.apple.AuthenticationServicesCore.AuthenticationServicesAgent", "com.bitwarden.desktop"]
    // The id itself, however it is capitalised. The same family. A wider one. All of them at once.
    let attempts: [[String]] = [
      ["com.apple.passwords", "COM.APPLE.KEYCHAINACCESS", "com.1password.1password", "com.agilebits.onepassword7"],
      ["com.1password.*", "com.agilebits.*", "COM.Bitwarden.*", "com.apple.AuthenticationServices*", "com.apple.Passwords*"],
      ["com.apple.*", "com.*"],
      ["com.1password.*", "com.agilebits.*", "com.apple.Passwords", "com.apple.keychainaccess"],
    ]
    for visible in attempts {
      let rules = HiddenRules(hidden: [], visible: visible)
      for bundle in builtIn { XCTAssertTrue(rules.isHidden(bundle), "\(bundle) with \(visible)") }
      XCTAssertFalse(rules.isHidden("com.apple.TextEdit"))
    }
    // A client's visible rule still decides among its own rules, beside the built-in list.
    let own = HiddenRules(hidden: ["com.example.*", "com.apple.*"], visible: ["com.example.editor", "com.apple.Passwords", "com.apple.TextEdit"])
    XCTAssertFalse(own.isHidden("com.example.editor"))
    XCTAssertFalse(own.isHidden("com.apple.TextEdit"))
    XCTAssertTrue(own.isHidden("com.example.mail"))
    XCTAssertTrue(own.isHidden("com.apple.Passwords"))
  }

  func testTheMostSpecificClientRuleDecides() {
    let rules = HiddenRules(builtin: [],
                            hidden: ["com.example.*", "com.example.tools.vault"],
                            visible: ["com.example.editor", "com.example.tools.*", "com.example.tools.vault.viewer*"])
    let expected: [(String, Bool)] = [
      ("com.example.editor", false), ("COM.Example.Editor", false), ("com.example.editor.helper", true), ("com.example.mail", true),
      ("com.example.tools.grep", false), ("com.example.tools.vault", true), ("com.example.tools.vault.viewer2", false),
      ("com.example.tools.vaults", false), ("com.example", false), ("com.examples.app", false), ("org.com.example.app", false),
    ]
    for (bundle, hidden) in expected { XCTAssertEqual(rules.isHidden(bundle), hidden, bundle) }
    // One rule in both lists contradicts itself, and is read the stricter way.
    XCTAssertTrue(HiddenRules(builtin: [], hidden: ["com.example.app"], visible: ["com.example.app"]).isHidden("com.example.app"))
  }

  func testAnUnderscoreNamesItselfInAKeyAndInAnId() {
    // Real bundle ids carry one. It is no wildcard and nothing stands in for it: the rule names that app only.
    let rules = HiddenRules(builtin: [], hidden: ["com.example.some_app", "com.example.Tools_*"], visible: ["com.example.tools_grep"])
    let expected: [(String, Bool)] = [
      ("com.example.some_app", true), ("COM.Example.Some_App", true),
      ("com.example.someXapp", false), ("com.example.some-app", false), ("com.example.some.app", false), ("com.example.someapp", false),
      ("com.example.some_app2", false), ("com.example.some_ap", false),
      // A family whose text ends in one is a family like any other, with an exact rule inside it.
      ("com.example.tools_sort", true), ("com.example.TOOLS_sort.helper", true), ("com.example.tools_grep", false), ("com.example.tools_grep.helper", true),
      ("com.example.toolsXsort", false), ("com.example.tools-sort", false), ("com.example.tools.sort", false), ("com.example.tools", false),
    ]
    for (bundle, hidden) in expected { XCTAssertEqual(rules.isHidden(bundle), hidden, bundle) }
    // The other way round: a rule written with another character does not cover an id that has an underscore there.
    let others = HiddenRules(builtin: [], hidden: ["com.example.my-app", "com.example.my.app", "com.example.my.*", "com.example.myXapp"])
    XCTAssertFalse(others.isHidden("com.example.my_app"))
  }

  func testAStarAnywhereButTheEndMatchesNothing() {
    let rules = HiddenRules(builtin: [], hidden: ["com.*.vault", "*.example", "com.example.**", "*"])
    for bundle in ["com.example.vault", "com.example", "com.example.app", "anything"] {
      XCTAssertFalse(rules.isHidden(bundle), bundle)
    }
  }
}
