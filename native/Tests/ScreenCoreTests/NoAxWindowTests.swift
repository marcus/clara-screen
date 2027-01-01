import CoreGraphics
import XCTest
@testable import ScreenCore

final class NoAxWindowTests: XCTestCase {
  func testVisibleWindowWithoutAXTreeIsDistinctFromMissingWindow() {
    let dialog = WindowInfo(
      id: 4291,
      pid: 2287,
      bundle: "com.apple.UserNotificationCenter",
      app: "UserNotificationCenter",
      title: "",
      frame: CGRect(x: 120, y: 80, width: 410, height: 358),
      onscreen: true,
      minimized: false,
      systemChrome: false,
      layer: 8
    )

    let readErr = ScreenError.noAxWindow(dialog, for: .read)
    let readWire = Wire.failure(1, readErr)
    XCTAssertEqual(readErr.code, .noWindow)
    XCTAssertEqual(readErr.retryable, false)
    XCTAssertEqual(readWire["error"] as? String, "no_window")
    XCTAssertEqual(readWire["reason"] as? String, "no_ax_window")
    XCTAssertEqual(readWire["retryable"] as? Bool, false)
    XCTAssertEqual(readWire["fallback"] as? String, "look")
    XCTAssertEqual(readWire["window"] as? Int, 4291)
    XCTAssertEqual(readWire["app"] as? String, "UserNotificationCenter")
    XCTAssertNotNil(readWire["frame"])
    XCTAssertNil(readWire["system_chrome"])
    XCTAssertTrue(readErr.detail.contains("visible"), readErr.detail)
    XCTAssertTrue(readErr.detail.contains("exposes no accessibility window"), readErr.detail)
    XCTAssertTrue(readErr.detail.contains("cannot be read through accessibility"), readErr.detail)

    let frameErr = ScreenError.noAxWindow(dialog, for: .frame)
    let frameWire = Wire.failure(2, frameErr)
    XCTAssertEqual(frameWire["reason"] as? String, "no_ax_window")
    XCTAssertEqual(frameWire["retryable"] as? Bool, false)
    XCTAssertTrue(frameErr.detail.contains("visible"), frameErr.detail)
    XCTAssertTrue(frameErr.detail.contains("moved or resized"), frameErr.detail)
    XCTAssertTrue(frameErr.detail.contains("cannot be raised or managed through accessibility"), frameErr.detail)

    let manageErr = ScreenError.noAxWindow(dialog, for: .manage("move"))
    let manageWire = Wire.failure(3, manageErr)
    XCTAssertEqual(manageWire["reason"] as? String, "no_ax_window")
    XCTAssertEqual(manageWire["retryable"] as? Bool, false)
    XCTAssertTrue(manageErr.detail.contains("visible"), manageErr.detail)
    XCTAssertTrue(manageErr.detail.contains("moved or raised"), manageErr.detail)

    let missingWire = Wire.failure(4, ScreenError(.noWindow, "window 4291 is gone"))
    XCTAssertEqual(missingWire["error"] as? String, "no_window")
    XCTAssertNil(missingWire["reason"])
    XCTAssertNil(missingWire["frame"])
    XCTAssertNil(missingWire["fallback"])
  }

  func testAnAppThatDidNotAnswerIsNotOneWithoutAnAccessibilityWindow() {
    let busy = WindowInfo(id: 77, pid: 300, bundle: "com.example.Busy", app: "Busy", frame: CGRect(x: 0, y: 0, width: 200, height: 100), onscreen: true)
    for (operation, undone) in [(NoAxOperation.read, "could not be read"), (.frame, "could not be changed"), (.manage("close"), "could not be changed")] {
      let wire = Wire.failure(1, ScreenError.noAxWindow(busy, for: operation, answered: false))
      XCTAssertEqual(wire["error"] as? String, "no_window")
      XCTAssertEqual(wire["reason"] as? String, "app_not_answering")
      XCTAssertEqual(wire["retryable"] as? Bool, true)
      XCTAssertEqual(wire["fallback"] as? String, "look")
      XCTAssertNotNil(wire["frame"])
      let detail = wire["detail"] as? String ?? ""
      XCTAssertTrue(detail.contains("is not answering") && detail.contains(undone), detail)
      XCTAssertFalse(detail.contains("exposes no accessibility window"), detail)
    }
  }

  func testOnlyASlowNonAnswerIsABusyApp() {
    XCTAssertTrue(AXCode.hung(AXCode.cannotComplete, after: 2))
    // A process with no accessibility says cannotComplete at once, and any other error is an answer.
    XCTAssertFalse(AXCode.hung(AXCode.cannotComplete, after: 0.01))
    XCTAssertFalse(AXCode.hung(AXCode.attributeUnsupported, after: 2))
    XCTAssertFalse(AXCode.hung(AXCode.success, after: 2))
  }

  func testListedOffscreenAndSystemChromeNoAxMessages() {
    let unlisted = WindowInfo(
      id: 77,
      pid: 300,
      bundle: "com.example.Helper",
      app: "HelperApp",
      frame: CGRect(x: 0, y: 0, width: 200, height: 100),
      onscreen: false
    )
    let listedErr = ScreenError.noAxWindow(unlisted, for: .read)
    XCTAssertTrue(listedErr.detail.contains("listed"), listedErr.detail)
    XCTAssertFalse(listedErr.detail.contains("visible"), listedErr.detail)

    let chrome = WindowInfo(
      id: 88,
      pid: 400,
      bundle: "com.apple.controlcenter",
      app: "Control Center",
      frame: CGRect(x: 0, y: 0, width: 320, height: 400),
      onscreen: true,
      systemChrome: true,
      layer: 25
    )
    let chromeErr = ScreenError.noAxWindow(chrome, for: .read)
    let chromeWire = Wire.failure(5, chromeErr)
    XCTAssertEqual(chromeWire["system_chrome"] as? Bool, true)
    XCTAssertEqual(chromeWire["reason"] as? String, "no_ax_window")
    XCTAssertTrue(chromeErr.detail.contains("menubar: true"), chromeErr.detail)
  }
}
