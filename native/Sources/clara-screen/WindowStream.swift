import CoreImage
import ScreenCaptureKit
import ScreenCore
import UniformTypeIdentifiers

/// One SCStream and one immutable image shared by concurrent readers. Only the sample queue produces frames.
final class WindowStream: NSObject, SCStreamDelegate, SCStreamOutput {
  struct Frame {
    let image: CGImage
    let seq: Int
    let timestampMS: Int64
  }

  let config: FrameStreamConfig
  let window: WindowInfo
  private let state = NSCondition()
  private var capture: SCStream?
  private var started = false
  private var sharingBundle = ""
  private var failure: ScreenError?
  private var latest: Frame?
  private var seq = 0
  private static let context = CIContext(options: [.cacheIntermediates: false])

  init(config: FrameStreamConfig, window: WindowInfo) {
    self.config = config
    self.window = window
  }

  static func checkWindow(_ id: UInt32, systemChrome: Bool = true) throws -> WindowInfo {
    guard let w = Windows.info(id, systemChrome: systemChrome) else { throw ScreenError(.noWindow, "window \(id) is gone") }
    guard !hiddenApps.contains(w.bundle) else { throw ScreenError(.hiddenApp, "\(w.app) is hidden from agents") }
    guard !w.minimized else { throw ScreenError(.minimized, "window \(id) is minimized") }
    return w
  }

  func checkGeometry() throws {
    let current = try Self.checkWindow(window.id)
    guard current.pid == window.pid else { throw ScreenError(.noWindow, "window owner changed") }
    guard current.frame.size == window.frame.size else {
      throw ScreenError(.staleGeneration, "window resized; start a new stream")
    }
  }

  func start() throws -> Frame {
    let content = try Capture.content()
    guard let target = content.windows.first(where: { $0.windowID == window.id }),
          let owner = target.owningApplication, owner.processID == window.pid else {
      throw ScreenError(.noWindow, "window \(window.id) is not capturable")
    }
    let filter = SCContentFilter(desktopIndependentWindow: target)
    let c = SCStreamConfiguration()
    let size = Shot.outputSize(points: window.frame.size, scale: CGFloat(filter.pointPixelScale), edge: config.maxEdge)
    guard size.width > 0, size.height > 0 else { throw ScreenError(.noWindow, "window has no capture area") }
    switch Shot.windowFit(content: filter.contentRect, window: window.frame, scale: 1) {
    case .exact: break
    case .crop(let rect): c.sourceRect = rect
    case .unknown: throw ScreenError(.failed, "cannot locate the window inside its captured content")
    }
    c.width = size.width
    c.height = size.height
    c.showsCursor = false
    c.scalesToFit = true
    c.ignoreShadowsSingleWindow = true
    c.ignoreGlobalClipSingleWindow = true
    if #available(macOS 14.2, *) { c.includeChildWindows = false }
    c.minimumFrameInterval = CMTime(value: 1, timescale: Int32(config.fps))
    c.pixelFormat = kCVPixelFormatType_32BGRA
    c.queueDepth = 2
    let stream = SCStream(filter: filter, configuration: c, delegate: self)
    try stream.addStreamOutput(self, type: .screen, sampleHandlerQueue: DispatchQueue(label: "clara-screen.frames.\(window.id)"))
    try checkGeometry()
    try state.withLock {
      if let failure { throw failure }
      sharingBundle = owner.bundleIdentifier
      guard !hiddenApps.contains(sharingBundle) else { throw ScreenError(.hiddenApp, "window is hidden from agents") }
      capture = stream
      stream.startCapture { [self] error in
        if let error { stop(Self.captureError(error)); return }
        // macOS may accept a pending start after an early stop request. Stop it again in that case.
        let cancelled = state.withLock {
          guard failure == nil else { return true }
          started = true
          state.broadcast()
          return false
        }
        if cancelled { stream.stopCapture { _ in } }
      }
    }
    return try frame(after: 0, timeout: 10)
  }

  private static func captureError(_ error: Error) -> ScreenError {
    let code: ErrorCode = (error as NSError).code == -3801 ? .noGrant : .failed
    return ScreenError(code, "window stream: \(error.localizedDescription)")
  }

  func stream(_ stream: SCStream, didStopWithError error: Error) {
    state.withLock {
      capture = nil
      finish(Self.captureError(error))
    }
  }

  func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType) {
    guard type == .screen, sample.isValid,
          let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
          let raw = attachments.first?[.status] as? Int, let status = SCFrameStatus(rawValue: raw) else { return }
    if status == .stopped {
      stop(ScreenError(.stopped, "macOS stopped window capture"))
      return
    }
    if status == .blank || status == .suspended {
      state.withLock { latest = nil }
      return
    }
    guard status == .complete || status == .started, let buffer = sample.imageBuffer else { return }
    let source = CIImage(cvPixelBuffer: buffer)
    guard let image = Self.context.createCGImage(source, from: source.extent, format: .BGRA8,
                                                 colorSpace: source.colorSpace ?? CGColorSpaceCreateDeviceRGB(), deferred: false) else { return }
    state.withLock {
      guard failure == nil else { return }
      seq += 1
      latest = Frame(image: image, seq: seq, timestampMS: Int64(Date().timeIntervalSince1970 * 1000))
      state.broadcast()
    }
  }

  private func finish(_ error: ScreenError) {
    if failure == nil { failure = error }
    latest = nil
    state.broadcast()
  }

  func stop(_ error: ScreenError) {
    let stream = state.withLock {
      finish(error)
      defer { capture = nil }
      return capture
    }
    stream?.stopCapture { _ in }
  }

  var isHidden: Bool {
    hiddenApps.contains(window.bundle) || hiddenApps.contains(state.withLock { sharingBundle })
  }

  var terminalError: ScreenError? { state.withLock { failure } }

  func checkActive() throws {
    if let error = terminalError { throw error }
  }

  func frame(after: Int, timeout: TimeInterval) throws -> Frame {
    let until = Date().addingTimeInterval(timeout)
    state.lock()
    defer { state.unlock() }
    while true {
      if let failure { throw failure }
      if started, let latest, latest.seq > after { return latest }
      guard until.timeIntervalSinceNow > 0 else { throw ScreenError(.timeout, "no newer window frame") }
      _ = state.wait(until: until)
    }
  }

  /// The frame as a JPEG with its encoded size. The cursor is drawn on the whole frame first; `crop` (top-left pixels)
  /// then cuts it to exactly crop.width x crop.height, black where the crop runs past the frame.
  func jpeg(_ frame: Frame, cursor: CGPoint?, crop: CGRect? = nil) throws -> (base64: String, width: Int, height: Int) {
    var image = frame.image
    if let cursor {
      let pixels = CGSize(width: image.width, height: image.height)
      let point = CursorOverlayPoint.local(cursor, window: window.frame.size, pixels: pixels)
      guard let ctx = CGContext(data: nil, width: image.width, height: image.height, bitsPerComponent: 8, bytesPerRow: 0,
                                space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else {
        throw ScreenError(.failed, "cannot draw cursor")
      }
      ctx.draw(image, in: CGRect(origin: .zero, size: pixels))
      ctx.translateBy(x: point.x + 0.5, y: pixels.height - point.y - 0.5)
      ctx.scaleBy(x: 1, y: -1)
      ctx.move(to: .zero)
      for vertex in [CGPoint(x: 0, y: 17), CGPoint(x: 4, y: 13), CGPoint(x: 7, y: 20),
                     CGPoint(x: 10, y: 19), CGPoint(x: 7, y: 12), CGPoint(x: 13, y: 12)] {
        ctx.addLine(to: vertex)
      }
      ctx.closePath()
      ctx.setLineWidth(1.5)
      ctx.setLineJoin(.round)
      ctx.setStrokeColor(gray: 1, alpha: 1)
      ctx.setFillColor(gray: 0, alpha: 1)
      ctx.drawPath(using: .fillStroke)
      guard let marked = ctx.makeImage() else { throw ScreenError(.failed, "cannot composite cursor") }
      image = marked
    }
    if let crop {
      let w = Int(crop.width), h = Int(crop.height)
      guard w >= 1, h >= 1,
            let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0,
                                space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else {
        throw ScreenError(.failed, "cannot crop frame")
      }
      ctx.setFillColor(gray: 0, alpha: 1)
      ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))
      ctx.interpolationQuality = .none
      ctx.draw(image, in: FrameCrop.drawRect(image: CGSize(width: image.width, height: image.height), crop: crop))
      guard let cut = ctx.makeImage() else { throw ScreenError(.failed, "cannot crop frame") }
      image = cut
    }
    let data = NSMutableData()
    guard let dest = CGImageDestinationCreateWithData(data, UTType.jpeg.identifier as CFString, 1, nil) else {
      throw ScreenError(.failed, "cannot create JPEG encoder")
    }
    CGImageDestinationAddImage(dest, image, [kCGImageDestinationLossyCompressionQuality: config.jpegQuality] as CFDictionary)
    guard CGImageDestinationFinalize(dest) else { throw ScreenError(.failed, "cannot encode frame") }
    return (data.base64EncodedString(), image.width, image.height)
  }
}

/// Registry changes and policy checks share a lock. ScreenCaptureKit startup, polling and JPEG encoding run outside it.
final class WindowStreams {
  private var registry = FrameStreamRegistry<WindowStream>()
  // Keep the last few OS refusal reasons after releasing their capture slots.
  private var failures: [(id: String, error: ScreenError)] = []
  private let lock = NSLock()
  private let timer = DispatchSource.makeTimerSource(queue: DispatchQueue(label: "clara-screen.stream-expiry"))
  private var now: TimeInterval { ProcessInfo.processInfo.systemUptime }

  init() {
    timer.schedule(deadline: .now() + 0.25, repeating: 0.25)
    timer.setEventHandler { [weak self] in
      guard let self else { return }
      lock.withLock { self.reap() }
    }
    timer.resume()
  }
  deinit { timer.cancel() }

  private func reap() {
    for stream in registry.expired(now: now) { stream.stop(ScreenError(.stopped, "window stream expired")) }
    for id in registry.matching({ $0.terminalError != nil }) {
      if let error = registry.stop(id)?.terminalError { remember(id, error) }
    }
  }

  private func remember(_ id: String, _ error: ScreenError) {
    if failures.count == 16 { failures.removeFirst() }
    failures.append((id, error))
  }

  func updateHidden(_ bundles: [String]) {
    lock.withLock {
      hiddenApps.update(bundles)
      for id in registry.matching({ $0.isHidden }) {
        let error = ScreenError(.hiddenApp, "window is hidden from agents")
        registry.stop(id)?.stop(error)
        remember(id, error)
      }
    }
  }

  private func checkAccess(_ leases: LeaseTable) throws {
    guard leases.armed else { throw ScreenError(.stopped, "screen control is stopped") }
    guard !Session.shared.locked else { throw ScreenError(.locked, "the screen is locked or asleep") }
  }

  func start(_ r: Request, leases: LeaseTable) throws -> JSON {
    let config = try r.streamConfig()
    try checkAccess(leases)
    let w = try WindowStream.checkWindow(config.windowID, systemChrome: try r.systemChrome())
    let stream = WindowStream(config: config, window: w)
    let id = try lock.withLock {
      try checkAccess(leases)
      guard !hiddenApps.contains(w.bundle) else { throw ScreenError(.hiddenApp, "window is hidden from agents") }
      reap()
      let id = try registry.start(config, value: stream, now: now)
      _ = registry.beginAccess(id, now: now)
      return id
    }
    defer { lock.withLock { registry.endAccess(id, now: now) } }
    do {
      let first = try stream.start()
      try stream.checkGeometry()
      try stream.checkActive()
      return ["stream": id, "window": Int(w.id), "frame": rectJSON(w.frame), "width": first.image.width,
              "height": first.image.height, "fps": config.fps]
    } catch {
      stop(id)
      throw error
    }
  }

  func frame(_ r: Request, leases: LeaseTable) throws -> JSON {
    let id = try r.streamID()
    let options = try r.streamFrameOptions()
    let stream = try lock.withLock {
      try checkAccess(leases)
      reap()
      guard let stream = registry.beginAccess(id, now: now) else {
        throw failures.last { $0.id == id }?.error ?? ScreenError(.badRequest, "unknown or expired stream")
      }
      return stream
    }
    defer { lock.withLock { registry.endAccess(id, now: now) } }
    do {
      try stream.checkGeometry()
      let frame = try stream.frame(after: options.after, timeout: options.timeout)
      let jpeg = try stream.jpeg(frame, cursor: options.cursor, crop: options.crop)
      try stream.checkGeometry()
      try stream.checkActive()
      return ["stream": id, "seq": frame.seq, "ts_ms": frame.timestampMS, "width": jpeg.width,
              "height": jpeg.height, "jpeg_base64": jpeg.base64]
    } catch let error as ScreenError where error.code != .timeout {
      stream.stop(error)
      throw error
    }
  }

  func stop(_ id: String) {
    lock.withLock {
      registry.stop(id)?.stop(ScreenError(.stopped, "window stream stopped"))
      failures.removeAll { $0.id == id }
    }
  }

  func stopAll(_ error: ScreenError) {
    lock.withLock {
      for stream in registry.stopAll() { stream.stop(error) }
      failures.removeAll()
    }
  }
}
