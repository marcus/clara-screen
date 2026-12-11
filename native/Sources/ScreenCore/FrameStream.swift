import Foundation

public struct FrameStreamConfig {
  public let windowID: UInt32
  public let fps: Int
  public let maxEdge: Int
  public let idleTimeoutSeconds: TimeInterval
  public let jpegQuality: Double

  public init(windowID: UInt32, fps: Int = 10, maxEdge: Int = 1280,
              idleTimeoutSeconds: TimeInterval = 15, jpegQuality: Double = 0.85) {
    self.windowID = windowID
    self.fps = min(30, max(1, fps))
    self.maxEdge = min(1920, max(320, maxEdge))
    self.idleTimeoutSeconds = idleTimeoutSeconds.isNaN ? 15 : min(120, max(1, idleTimeoutSeconds))
    self.jpegQuality = jpegQuality.isNaN ? 0.85 : min(0.95, max(0.4, jpegQuality))
  }
}

/// The owner serializes registry mutations and disposes the values returned by removal.
/// Times are seconds on the same monotonic clock. Producing frames never renews an entry.
public struct FrameStreamRegistry<Value> {
  private struct Entry {
    let config: FrameStreamConfig
    let value: Value
    var lastAccess: TimeInterval
    var readers = 0
  }

  private var entries: [String: Entry] = [:]
  public let limit: Int
  public init(limit: Int = 4) { self.limit = max(0, limit) }
  public var count: Int { entries.count }

  public mutating func start(_ config: FrameStreamConfig, value: Value, now: TimeInterval) throws -> String {
    guard count < limit else { throw ScreenError(.failed, "limit of \(limit) active streams reached", retryable: true) }
    let id = UUID().uuidString
    entries[id] = Entry(config: config, value: value, lastAccess: now)
    return id
  }

  /// Keep a stream alive during bounded startup or a long poll, including overlapping readers.
  public mutating func beginAccess(_ id: String, now: TimeInterval) -> Value? {
    guard let entry = entries[id], !Self.isExpired(entry, now: now) else { return nil }
    entries[id]?.readers += 1
    return entry.value
  }
  public mutating func endAccess(_ id: String, now: TimeInterval) {
    guard let entry = entries[id], entry.readers > 0 else { return }
    entries[id]?.readers -= 1
    entries[id]?.lastAccess = now
  }

  public mutating func stop(_ id: String) -> Value? { entries.removeValue(forKey: id)?.value }

  public mutating func stopForWindow(_ windowID: UInt32) -> [Value] {
    remove { $0.config.windowID == windowID }
  }

  public mutating func stopAll() -> [Value] { remove { _ in true } }

  public mutating func expired(now: TimeInterval) -> [Value] {
    remove { Self.isExpired($0, now: now) }
  }

  public func matching(_ predicate: (Value) -> Bool) -> [String] {
    entries.compactMap { predicate($0.value.value) ? $0.key : nil }
  }

  public var values: [Value] { entries.values.map(\.value) }

  private static func isExpired(_ entry: Entry, now: TimeInterval) -> Bool {
    entry.readers == 0 && now - entry.lastAccess >= entry.config.idleTimeoutSeconds
  }

  private mutating func remove(where predicate: (Entry) -> Bool) -> [Value] {
    let ids = entries.compactMap { predicate($0.value) ? $0.key : nil }
    return ids.compactMap { stop($0) }
  }
}

/// Window points, before scaling. Distinct from the model's later crop in stream pixels.
public struct StreamRegion {
  public let local: CGRect

  public init?(_ request: Request, window: CGSize) throws {
    guard request.raw["roi"] != nil else { return nil }
    let bad = ScreenError(.badRequest, "roi needs finite x, y, width and height covering at least one window point per axis")
    guard let obj = request.object("roi") else { throw bad }
    let r = Request(obj)
    guard let x = r.double("x"), let y = r.double("y"),
          let w = r.double("width"), let h = r.double("height"),
          w > 0, h > 0, (x + w).isFinite, (y + h).isFinite else { throw bad }
    let clipped = CGRect(x: x, y: y, width: w, height: h).intersection(CGRect(origin: .zero, size: window))
    guard !clipped.isNull, clipped.width >= 1, clipped.height >= 1 else { throw bad }
    local = clipped
  }

  /// The filter can include extra content around the window, even on a negative-origin display.
  public func sourceRect(windowOriginInContent: CGPoint) -> CGRect {
    local.offsetBy(dx: windowOriginInContent.x, dy: windowOriginInContent.y)
  }

  public func outputSize(edge: Int) -> (width: Int, height: Int) {
    Shot.outputSize(points: local.size, scale: CGFloat(edge) / max(local.width, local.height), edge: edge)
  }

  public func cursor(_ point: CGPoint, pixels: CGSize) -> CGPoint? {
    guard local.contains(point) else { return nil }
    return CursorOverlayPoint.local(CGPoint(x: point.x - local.minX, y: point.y - local.minY),
                                    window: local.size, pixels: pixels)
  }
}

/// Pixel containing the cursor hotspot. All inputs have a top-left origin.
public enum CursorOverlayPoint {
  public static func normalized(_ point: CGPoint, pixels: CGSize) -> CGPoint {
    func pixel(_ fraction: CGFloat, _ extent: CGFloat) -> CGFloat {
      guard extent.isFinite, extent >= 1, !fraction.isNaN else { return 0 }
      return min(floor(extent) - 1, floor(min(1, max(0, fraction)) * extent))
    }
    return CGPoint(x: pixel(point.x, pixels.width), y: pixel(point.y, pixels.height))
  }

  public static func local(_ point: CGPoint, window: CGSize, pixels: CGSize) -> CGPoint {
    normalized(CGPoint(x: window.width > 0 ? point.x / window.width : 0,
                       y: window.height > 0 ? point.y / window.height : 0), pixels: pixels)
  }
}

/// A crop of a frame to an exact pixel size. The crop rect has a top-left origin in the frame's pixels.
public enum FrameCrop {
  public static let maxSide = 8192

  /// {x, y, w, h}: integers, x and y at least 0, w and h from 1 to `maxSide`.
  public static func parse(_ value: Any?) throws -> CGRect {
    let bad = ScreenError(.badRequest, "crop needs integer x >= 0, y >= 0, w >= 1 and h >= 1 (at most \(maxSide))")
    guard let obj = value as? JSON else { throw bad }
    let r = Request(obj)
    func whole(_ key: String, min: Int) throws -> Int {
      guard let d = r.double(key), d == d.rounded(), let n = r.int(key), n >= min, n <= 1_000_000 else { throw bad }
      return n
    }
    let x = try whole("x", min: 0), y = try whole("y", min: 0), w = try whole("w", min: 1), h = try whole("h", min: 1)
    guard w <= maxSide, h <= maxSide else { throw bad }
    return CGRect(x: x, y: y, width: w, height: h)
  }

  /// Where to draw the whole image in a CGContext (bottom-left origin) of the crop's size, so the context holds the
  /// crop. Parts of the crop outside the image are left to the context's fill.
  public static func drawRect(image: CGSize, crop: CGRect) -> CGRect {
    CGRect(x: -crop.minX, y: crop.minY + crop.height - image.height, width: image.width, height: image.height)
  }
}
