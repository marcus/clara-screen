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

  func testFrameWireCrop() throws {
    XCTAssertNil(try Request([:]).streamFrameOptions().crop)
    let o = try Request(["crop": ["x": 15, "y": 0, "w": 1250, "h": 753]]).streamFrameOptions()
    XCTAssertEqual(o.crop, CGRect(x: 15, y: 0, width: 1250, height: 753))
    let bad: [Any] = [["x": -1, "y": 0, "w": 10, "h": 10], ["x": 0, "y": -1, "w": 10, "h": 10], ["x": 0, "y": 0, "w": 0, "h": 10],
                      ["x": 0, "y": 0, "w": 10, "h": 0], ["x": 0.5, "y": 0, "w": 10, "h": 10], ["x": 0, "y": 0, "w": 10.5, "h": 10],
                      ["x": 0, "y": 0, "w": 10], ["x": 0, "y": 0, "w": true, "h": 10], ["x": "0", "y": 0, "w": 10, "h": 10],
                      ["x": 0, "y": 0, "w": FrameCrop.maxSide + 1, "h": 10], ["x": 0, "y": 0, "width": 10, "height": 10],
                      [0, 0, 10, 10], "full", NSNull()]
    for crop in bad {
      XCTAssertThrowsError(try Request(["crop": crop]).streamFrameOptions(), "\(crop)") {
        XCTAssertEqual(($0 as? ScreenError)?.code, .badRequest)
      }
    }
  }

  func testCropGeometryMapsATopLeftCropIntoABottomLeftContext() {
    let image = CGSize(width: 1280, height: 1090)
    // The whole frame draws in place.
    XCTAssertEqual(FrameCrop.drawRect(image: image, crop: CGRect(x: 0, y: 0, width: 1280, height: 1090)), CGRect(x: 0, y: 0, width: 1280, height: 1090))
    // The top 1011 rows: the image's top edge sits on the context's top edge (y 1011), its bottom 79 rows below 0.
    let top = FrameCrop.drawRect(image: image, crop: CGRect(x: 0, y: 0, width: 1280, height: 1011))
    XCTAssertEqual(top, CGRect(x: 0, y: -79, width: 1280, height: 1090)); XCTAssertEqual(top.maxY, 1011)
    // Rows 79 and down: the image's bottom edge sits on the context's bottom edge.
    XCTAssertEqual(FrameCrop.drawRect(image: image, crop: CGRect(x: 0, y: 79, width: 1280, height: 1011)).minY, 0)
    // A crop from x 15 shifts the image left by 15.
    XCTAssertEqual(FrameCrop.drawRect(image: CGSize(width: 1280, height: 753), crop: CGRect(x: 15, y: 0, width: 1250, height: 753)),
                   CGRect(x: -15, y: 0, width: 1280, height: 753))
    // A crop past the frame keeps its own size: the image covers only part of the context.
    let over = FrameCrop.drawRect(image: CGSize(width: 100, height: 50), crop: CGRect(x: 90, y: 40, width: 30, height: 30))
    XCTAssertEqual(over, CGRect(x: -90, y: 20, width: 100, height: 50))
    XCTAssertEqual(over.intersection(CGRect(x: 0, y: 0, width: 30, height: 30)), CGRect(x: 0, y: 20, width: 10, height: 10),
                   "the frame's bottom-right 10x10 lands in the crop's top-left")
  }

  func testMagnifiedRegionPrecedesPixelCropAndUsesLocalCursor() throws {
    let window = CGRect(x: -3100, y: 70, width: 3008, height: 1662)
    let content = CGRect(x: -3120, y: 40, width: 3040, height: 1700)
    guard case .crop(let rect) = Shot.windowFit(content: content, window: window, scale: 1) else {
      return XCTFail("window should sit inside content")
    }
    let request = Request(["roi": ["x": 2667, "y": 415, "width": 320, "height": 160]])
    let roi = try XCTUnwrap(StreamRegion(request, window: window.size))
    XCTAssertEqual(roi.sourceRect(windowOriginInContent: rect.origin), CGRect(x: 2687, y: 445, width: 320, height: 160))
    let size = roi.outputSize(edge: 1280)
    XCTAssertEqual(size.width, 1280)
    XCTAssertEqual(size.height, 640)
    let pixels = CGSize(width: size.width, height: size.height)
    XCTAssertEqual(roi.cursor(CGPoint(x: 2827, y: 495), pixels: pixels), CGPoint(x: 640, y: 320))
    XCTAssertEqual(roi.cursor(CGPoint(x: 2827, y: 515), pixels: pixels), CGPoint(x: 640, y: 400))
    XCTAssertNil(roi.cursor(CGPoint(x: 2666, y: 495), pixels: pixels))
  }

  func testToolbarPaddingPreservesSourceAndScaleAndDoesNotExposeExcludedControls() throws {
    let window = CGSize(width: 1060, height: 800)
    let full = Shot.outputSize(points: window, scale: 1, edge: 1280)
    XCTAssertEqual(full.width, 1060)
    XCTAssertEqual(full.height, 800)
    let request = Request(["roi": ["x": 442, "y": 0, "width": 618, "height": 118]])
    let region = try XCTUnwrap(StreamRegion(request, window: window))
    XCTAssertEqual(region.local, CGRect(x: 442, y: 0, width: 618, height: 118))
    let size = region.outputSize(edge: 1280)
    let pixels = CGSize(width: size.width, height: size.height)
    XCTAssertEqual(pixels, CGSize(width: 1280, height: 244))
    XCTAssertEqual(region.cursor(CGPoint(x: 751, y: 59), pixels: pixels), CGPoint(x: 640, y: 122))
    XCTAssertNil(region.cursor(CGPoint(x: 751, y: 118), pixels: pixels))
    XCTAssertNil(region.cursor(CGPoint(x: 751, y: 183.87), pixels: pixels))
    let crop = try FrameCrop.parse(["x": 0, "y": 0, "w": 1280, "h": 512])
    // In the bottom-left drawing context the untouched margin is below the image.
    XCTAssertEqual(FrameCrop.drawRect(image: pixels, crop: crop), CGRect(x: 0, y: 268, width: 1280, height: 244))
    let tall = CGSize(width: 128, height: 1280)
    XCTAssertEqual(FrameCrop.drawRect(image: tall, crop: CGRect(x: 0, y: 0, width: 800, height: 1280)),
                   CGRect(origin: .zero, size: tall))
  }

  func testRegionClipsToWindowAndRejectsEmptyOrMalformedRequests() throws {
    let window = CGSize(width: 400, height: 300)
    XCTAssertNil(try StreamRegion(Request([:]), window: window))
    let clipped = try XCTUnwrap(StreamRegion(Request(["roi": ["x": -10, "y": 100.5, "width": 90, "height": 300]]), window: window))
    XCTAssertEqual(clipped.local, CGRect(x: 0, y: 100.5, width: 80, height: 199.5))
    XCTAssertEqual(clipped.outputSize(edge: 1280).height, 1280)
    let bad: [Any] = [NSNull(), [:], ["x": true, "y": 0, "width": 10, "height": 10],
                      ["x": 400, "y": 0, "width": 10, "height": 10], ["x": 20, "y": 0, "width": -10, "height": 10],
                      ["x": 0, "y": 0, "width": 1, "height": Double.infinity]]
    for roi in bad {
      XCTAssertThrowsError(try StreamRegion(Request(["roi": roi]), window: window)) {
        XCTAssertEqual(($0 as? ScreenError)?.code, .badRequest)
      }
    }
  }
}
