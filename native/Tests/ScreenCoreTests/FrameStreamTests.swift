import XCTest
import ScreenCore

final class FrameStreamTests: XCTestCase {
  func testConfigDefaultsAndBothClampBoundaries() {
    func check(_ config: FrameStreamConfig, _ fps: Int, _ edge: Int, _ idle: Double, _ quality: Double) {
      XCTAssertEqual(config.windowID, 42)
      XCTAssertEqual(config.fps, fps)
      XCTAssertEqual(config.maxEdge, edge)
      XCTAssertEqual(config.idleTimeoutSeconds, idle)
      XCTAssertEqual(config.jpegQuality, quality)
    }
    check(.init(windowID: 42), 10, 1280, 15, 0.85)
    check(.init(windowID: 42, fps: -1, maxEdge: 1, idleTimeoutSeconds: 0, jpegQuality: 0), 1, 320, 1, 0.4)
    check(.init(windowID: 42, fps: 90, maxEdge: 4000, idleTimeoutSeconds: 200, jpegQuality: 1), 30, 1920, 120, 0.95)
    check(.init(windowID: 42, fps: 17, maxEdge: 800, idleTimeoutSeconds: 2.5, jpegQuality: 0.7), 17, 800, 2.5, 0.7)
  }

  func testIndependentStreamsAndWindowTeardown() throws {
    var registry = FrameStreamRegistry<Int>()
    let a = try registry.start(.init(windowID: 1), value: 1, now: 0)
    let b = try registry.start(.init(windowID: 1), value: 2, now: 0)
    let c = try registry.start(.init(windowID: 2), value: 3, now: 0)
    XCTAssertNotEqual(a, b)
    XCTAssertEqual(Set(registry.stopForWindow(1)), [1, 2])
    XCTAssertEqual(registry.count, 1)
    XCTAssertNil(registry.beginAccess(a, now: 0))
    XCTAssertNil(registry.stop(b))
    XCTAssertEqual(registry.stop(c), 3)
    XCTAssertEqual(registry.count, 0)
  }

  func testCapacityAndReuseAfterStopOrExpiry() throws {
    var registry = FrameStreamRegistry<Int>()
    let config = FrameStreamConfig(windowID: 1)
    let ids = try (0..<4).map { try registry.start(config, value: $0, now: 0) }
    XCTAssertThrowsError(try registry.start(config, value: 4, now: 0)) {
      XCTAssertEqual(($0 as? ScreenError)?.retryable, true)
    }
    XCTAssertEqual(registry.stop(ids[0]), 0)
    _ = try registry.start(config, value: 4, now: 1)
    XCTAssertEqual(Set(registry.expired(now: 15)), [1, 2, 3])
    XCTAssertEqual(registry.count, 1)
    _ = try registry.start(config, value: 5, now: 15)
  }

  func testIdleDeadlineCannotBeRevivedByLateRead() throws {
    var registry = FrameStreamRegistry<Int>(limit: 1)
    let id = try registry.start(.init(windowID: 1, idleTimeoutSeconds: 2.5), value: 7, now: 10)
    XCTAssertTrue(registry.expired(now: 12.49).isEmpty)
    XCTAssertNil(registry.beginAccess(id, now: 12.5))
    XCTAssertEqual(registry.expired(now: 12.5), [7])
    XCTAssertTrue(registry.expired(now: 13).isEmpty)
  }

  func testIdleDeadlineRunsFromLastOverlappingReaderFinishing() throws {
    var registry = FrameStreamRegistry<Int>()
    let id = try registry.start(.init(windowID: 1, idleTimeoutSeconds: 1), value: 9, now: 0)
    XCTAssertEqual(registry.beginAccess(id, now: 0.5), 9)
    XCTAssertEqual(registry.beginAccess(id, now: 1.5), 9)
    registry.endAccess(id, now: 2)
    XCTAssertTrue(registry.expired(now: 5).isEmpty)
    registry.endAccess(id, now: 5)
    XCTAssertTrue(registry.expired(now: 5.99).isEmpty)
    XCTAssertEqual(registry.expired(now: 6), [9])
  }

  func testStopKeyDropsEvenStreamsWithOutstandingReaders() throws {
    var registry = FrameStreamRegistry<Int>()
    let id = try registry.start(.init(windowID: 42), value: 0, now: 0)
    _ = try registry.start(.init(windowID: 43), value: 1, now: 0)
    _ = registry.beginAccess(id, now: 1)
    XCTAssertEqual(Set(registry.stopAll()), [0, 1])
    registry.endAccess(id, now: 2)
    XCTAssertEqual(registry.count, 0)
    XCTAssertNil(registry.beginAccess(id, now: 2))
    XCTAssertTrue(registry.stopAll().isEmpty)
  }

  func testNormalizedCursorUsesTopLeftAndClampsToLastPixel() {
    let size = CGSize(width: 320, height: 200)
    XCTAssertEqual(CursorOverlayPoint.normalized(.zero, pixels: size), .zero)
    XCTAssertEqual(CursorOverlayPoint.normalized(.init(x: 0.5, y: 0.25), pixels: size), CGPoint(x: 160, y: 50))
    XCTAssertEqual(CursorOverlayPoint.normalized(.init(x: 1, y: 1), pixels: size), CGPoint(x: 319, y: 199))
    XCTAssertEqual(CursorOverlayPoint.normalized(.init(x: -2, y: 40), pixels: size), CGPoint(x: 0, y: 199))
  }

  func testWindowLocalCursorScalesEachAxisAndHandlesDegenerateBounds() {
    func map(_ x: CGFloat, _ y: CGFloat, window: CGSize = CGSize(width: 900, height: 600)) -> CGPoint {
      CursorOverlayPoint.local(.init(x: x, y: y), window: window, pixels: .init(width: 1200, height: 799))
    }
    XCTAssertEqual(map(225, 300), CGPoint(x: 300, y: 399))
    XCTAssertEqual(map(900, -1), CGPoint(x: 1199, y: 0))
    XCTAssertEqual(map(1, 1, window: .zero), .zero)
    XCTAssertEqual(CursorOverlayPoint.normalized(.init(x: 1, y: 1), pixels: .init(width: 1, height: 1)), .zero)
  }

  func testStartWireConfigAndInvalidNumbers() throws {
    let r = try Wire.decode(Data(#"{"op":"stream_start","window":123,"fps":60,"idle_ms":1250,"edge":800,"quality":0.6}"#.utf8))
    let config = try r.streamConfig()
    XCTAssertEqual(config.windowID, 123)
    XCTAssertEqual(config.idleTimeoutSeconds, 1.25)
    XCTAssertEqual(config.maxEdge, 800)
    XCTAssertEqual(config.jpegQuality, 0.6)
    XCTAssertEqual(config.fps, 30)
    for bad: JSON in [["window": true], ["window": -1], ["window": 1, "fps": 1.5], ["window": 1, "quality": "high"]] {
      XCTAssertThrowsError(try Request(bad).streamConfig())
    }
  }

  func testFrameWireOptionsPollTimeoutAndCursor() throws {
    let defaults = try Request([:]).streamFrameOptions()
    XCTAssertEqual(defaults.after, 0)
    XCTAssertEqual(defaults.timeout, 1)
    XCTAssertNil(defaults.cursor)
    let poll = try Request(["after_seq": 7, "cursor": ["x": 1.5, "y": 2], "timeout_ms": 0]).streamFrameOptions()
    XCTAssertEqual(poll.after, 7)
    XCTAssertEqual(poll.cursor, CGPoint(x: 1.5, y: 2))
    XCTAssertEqual(poll.timeout, 0)
    XCTAssertEqual(try Request(["timeout_ms": 30000]).streamFrameOptions().timeout, 10)
    for bad: JSON in [["after_seq": -1], ["after_seq": false], ["cursor": ["x": true, "y": 0]], ["cursor": ["x": 0]]] {
      XCTAssertThrowsError(try Request(bad).streamFrameOptions())
    }
    XCTAssertThrowsError(try Request(["stream": ""]).streamID())
    XCTAssertEqual(RequestGate.lane("stream_stop"), .priority)
    XCTAssertEqual(RequestGate.lane("stream_frame"), .worker)
  }
}
