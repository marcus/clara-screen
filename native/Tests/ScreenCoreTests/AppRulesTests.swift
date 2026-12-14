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

  func testAClientRuleOpensABuiltInOnlyWhenItNamesTheAppAtLeastAsExactly() {
    // The id itself opens an exact default, however it is capitalised.
    XCTAssertFalse(HiddenRules(visible: ["com.apple.passwords"]).isHidden("com.apple.Passwords"))
    // A named app opens inside a family, and the rest of the family stays hidden.
    let named = HiddenRules(visible: ["com.1password.1password"])
    XCTAssertFalse(named.isHidden("com.1password.1password"))
    XCTAssertTrue(named.isHidden("com.1password.safari"))
    // The same family rule opens the family.
    XCTAssertFalse(HiddenRules(visible: ["COM.Bitwarden.*"]).isHidden("com.bitwarden.desktop"))
    // A wider family opens nothing that a more specific default hides.
    let wide = HiddenRules(visible: ["com.apple.*", "com.*"])
    for bundle in ["com.apple.Passwords", "com.apple.keychainaccess", "com.apple.Passwords.MenuBarExtra",
                   "com.apple.AuthenticationServicesCore.AuthenticationServicesAgent", "com.1password.1password", "com.bitwarden.desktop"] {
      XCTAssertTrue(wide.isHidden(bundle), bundle)
    }
    XCTAssertFalse(wide.isHidden("com.apple.TextEdit"))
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

  func testAStarAnywhereButTheEndMatchesNothing() {
    let rules = HiddenRules(builtin: [], hidden: ["com.*.vault", "*.example", "com.example.**", "*"])
    for bundle in ["com.example.vault", "com.example", "com.example.app", "anything"] {
      XCTAssertFalse(rules.isHidden(bundle), bundle)
    }
  }
}
