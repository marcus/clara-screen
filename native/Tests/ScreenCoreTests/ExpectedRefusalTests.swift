import XCTest
@testable import ScreenCore

final class ExpectedRefusalTests: XCTestCase {
  func testContractExpectedCodesEmitExpectedTrue() {
    let expectedCodes: [ErrorCode] = [
      .notLeased, .staleRef, .staleGeneration, .minimized, .locked, .stopped,
      .userActive, .userDenied, .hiddenApp, .noGrant, .badRequest, .noWindow,
    ]
    for code in expectedCodes {
      let err = ScreenError(code, "contract refusal")
      XCTAssertTrue(err.isExpected, "\(code.rawValue) should be expected")
      let wire = Wire.failure(1, err)
      XCTAssertEqual(wire["expected"] as? Bool, true, "\(code.rawValue) should serialize expected=true")
    }
  }

  func testUnexpectedCodesOmitExpectedByDefault() {
    let unexpectedCodes: [ErrorCode] = [.needsForeground, .timeout, .failed]
    for code in unexpectedCodes {
      let err = ScreenError(code, "runtime refusal")
      XCTAssertFalse(err.isExpected, "\(code.rawValue) should not be expected by default")
      let wire = Wire.failure(2, err)
      XCTAssertNil(wire["expected"], "\(code.rawValue) should omit expected on the wire")
    }
  }

  func testExpectedReasonsOnFailedAndNeedsForeground() {
    for reason in ["disabled", "secure_field", "offscreen", "outside_window", "blocked", "no_position"] {
      let failed = ScreenError(.failed, "guard hit", retryable: false, extra: ["reason": reason])
      XCTAssertTrue(failed.isExpected, "failed/\(reason) should be expected")
      XCTAssertEqual(Wire.failure(3, failed)["expected"] as? Bool, true)

      let fg = ScreenError(.needsForeground, "guard hit", retryable: false, extra: ["reason": reason])
      XCTAssertTrue(fg.isExpected, "needs_foreground/\(reason) should be expected")
      XCTAssertEqual(Wire.failure(4, fg)["expected"] as? Bool, true)
    }

    for reason in ["takes_front", "first_mouse", "still_closed", "unsupported_action", "value_mismatch", "delivery_unknown", "focus_refused"] {
      let err = ScreenError(.failed, "unexpected", retryable: false, extra: ["reason": reason])
      XCTAssertFalse(err.isExpected, "failed/\(reason) should remain unexpected")
      XCTAssertNil(Wire.failure(5, err)["expected"])
    }
  }

  func testExplicitOverrideWinsOverDefaultsAndExtra() {
    let forceUnexpected = ScreenError(.userActive, "forced unexpected", expected: false, extra: ["expected": true])
    XCTAssertFalse(forceUnexpected.isExpected)
    XCTAssertNil(Wire.failure(6, forceUnexpected)["expected"])

    let forceExpected = ScreenError(.failed, "forced expected", expected: true)
    XCTAssertTrue(forceExpected.isExpected)
    XCTAssertEqual(Wire.failure(7, forceExpected)["expected"] as? Bool, true)
  }
}
