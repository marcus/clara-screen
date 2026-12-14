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
    let displayedAt: TimeInterval
  }

  let config: FrameStreamConfig
  let window: WindowInfo
  let region: StreamRegion?
  private(set) var fullSize = (width: 0, height: 0)
  private let state = NSCondition()
  private var capture: SCStream?
  private var started = false
  private var sharingBundle = ""
  private var failure: ScreenError?
  private var latest: Frame?
  private var seq = 0
  private static let context = CIContext(options: [.cacheIntermediates: false])

  init(config: FrameStreamConfig, window: WindowInfo, region: StreamRegion?) {
    self.region = region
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
    // A whole window is capped at its native resolution, even when an ROI is upscaled.
    fullSize = Shot.outputSize(points: window.frame.size, scale: CGFloat(filter.pointPixelScale), edge: config.maxEdge)
    let size = region?.outputSize(edge: config.maxEdge) ?? fullSize
    guard size.width > 0, size.height > 0 else { throw ScreenError(.noWindow, "window has no capture area") }
    let isolate = Capture.needsIsolation(window, content: content)
    if #available(macOS 14.2, *) {
      c.includeChildWindows = false
    } else if isolate {
      throw ScreenError(.failed, "cannot isolate an attached window on this macOS version")
    }
    switch Shot.windowFit(content: filter.contentRect, window: window.frame, scale: 1, isolated: isolate) {
    case .exact:
      if let region { c.sourceRect = region.local }
    case .crop(let rect): c.sourceRect = region?.sourceRect(windowOriginInContent: rect.origin) ?? rect
    case .unknown: throw ScreenError(.failed, "cannot locate the window inside its captured content")
    }
    c.width = size.width
    c.height = size.height
    c.showsCursor = false
    c.scalesToFit = true
    if region != nil { c.preservesAspectRatio = false } // fill both rounded output dimensions
    c.ignoreShadowsSingleWindow = true
    c.ignoreGlobalClipSingleWindow = true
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
    let ticks = attachments.first?[.displayTime] as? UInt64
    let displayedAt = CMClockMakeHostTimeFromSystemUnits(ticks.flatMap { $0 > 0 ? $0 : nil } ?? mach_absolute_time()).seconds
    let source = CIImage(cvPixelBuffer: buffer)
    guard let image = Self.context.createCGImage(source, from: source.extent, format: .BGRA8,
                                                 colorSpace: source.colorSpace ?? CGColorSpaceCreateDeviceRGB(), deferred: false) else { return }
    state.withLock {
      guard failure == nil else { return }
      seq += 1
      latest = Frame(image: image, seq: seq, timestampMS: Int64(Date().timeIntervalSince1970 * 1000), displayedAt: displayedAt)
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

  /// A drawing surface kept between frames and keyed by its pixel size, so a steady stream reallocates no frame-sized
  /// buffer. One caller at a time uses it (`scratchLock`), through encoding, since the image it makes shares its pixels.
  private let scratchLock = NSLock()
  private var scratch: (w: Int, h: Int, ctx: CGContext)?

  private func surface(_ w: Int, _ h: Int) -> CGContext? {
    if let s = scratch, s.w == w, s.h == h { return s.ctx }
    guard let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0,
                              space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { return nil }
    scratch = (w, h, ctx)
    return ctx
  }

  private static func drawCursor(_ ctx: CGContext, tipX: CGFloat, tipY: CGFloat) {
    ctx.saveGState()
    ctx.translateBy(x: tipX, y: tipY)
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
    ctx.restoreGState()
  }

  /// The frame as a JPEG with its encoded size. The cursor is drawn on the frame first; `crop` (top-left pixels)
  /// then cuts it to exactly crop.width x crop.height, black where the crop runs past the frame. With neither, the
  /// frame is encoded as it is; with one or both, a single pass draws into the reused surface.
  func jpeg(_ frame: Frame, cursor: CGPoint?, crop: CGRect? = nil) throws -> (base64: String, width: Int, height: Int) {
    scratchLock.lock(); defer { scratchLock.unlock() }
    var image = frame.image
    if cursor != nil || crop != nil {
      let pixels = CGSize(width: image.width, height: image.height)
      let w = crop.map { Int($0.width) } ?? image.width, h = crop.map { Int($0.height) } ?? image.height
      guard w >= 1, h >= 1, let ctx = surface(w, h) else { throw ScreenError(.failed, crop == nil ? "cannot draw cursor" : "cannot crop frame") }
      // The surface is reused: start each frame as a fresh one would be.
      ctx.saveGState()
      ctx.setBlendMode(.copy)
      ctx.setFillColor(gray: 0, alpha: crop == nil ? 0 : 1)
      ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))
      ctx.setBlendMode(.normal)
      ctx.interpolationQuality = crop == nil ? .default : .none
      let rect = crop.map { FrameCrop.drawRect(image: pixels, crop: $0) } ?? CGRect(origin: .zero, size: pixels)
      ctx.draw(image, in: rect)
      ctx.restoreGState()
      let hotspot = cursor.flatMap { cursor -> CGPoint? in
        if let region { return region.cursor(cursor, pixels: pixels) }
        return CursorOverlayPoint.local(cursor, window: window.frame.size, pixels: pixels)
      }
      if let point = hotspot {
        ctx.saveGState()
        ctx.clip(to: rect)   // the cursor never spills into the crop's black margin
        Self.drawCursor(ctx, tipX: rect.minX + point.x + 0.5, tipY: rect.minY + pixels.height - point.y - 0.5)
        ctx.restoreGState()
      }
      guard let drawn = ctx.makeImage() else { throw ScreenError(.failed, crop == nil ? "cannot composite cursor" : "cannot crop frame") }
      image = drawn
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
  private let geoQueue = DispatchQueue(label: "clara-screen.stream-geo")
  private var geoTick = 0
  private var geoBusy = false
  private var now: TimeInterval { ProcessInfo.processInfo.systemUptime }

  init() {
    timer.schedule(deadline: .now() + 0.25, repeating: 0.25)
    timer.setEventHandler { [weak self] in
      guard let self else { return }
      let active: [WindowStream] = lock.withLock {
        self.reap()
        self.geoTick += 1
        guard self.geoTick % 2 == 0, !self.geoBusy else { return [] }
        let list = self.registry.values
        if !list.isEmpty { self.geoBusy = true }
        return list
      }
      if !active.isEmpty {
        geoQueue.async { [weak self] in
          defer { self?.lock.withLock { self?.geoBusy = false } }
          for s in active {
            if s.terminalError != nil { continue }
            do { try s.checkGeometry() }
            catch let e as ScreenError { s.stop(e) }
            catch { s.stop(ScreenError(.failed, "\(error)")) }
          }
        }
      }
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

  func updateHidden(_ hidden: [String], visible: [String]) {
    lock.withLock {
      hiddenApps.update(hidden: hidden, visible: visible)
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
    let region = try StreamRegion(r, window: w.frame.size)
    let stream = WindowStream(config: config, window: w, region: region)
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
      var reply: JSON = ["stream": id, "window": Int(w.id), "frame": rectJSON(w.frame), "width": first.image.width,
              "height": first.image.height, "fps": config.fps]
      if let region {
        reply["full_stream_size"] = ["width": stream.fullSize.width, "height": stream.fullSize.height]
        let rect = region.local
        reply["roi"] = ["x": rect.minX, "y": rect.minY, "width": rect.width, "height": rect.height]
      }
      return reply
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
      if stream.isHidden { throw ScreenError(.hiddenApp, "\(stream.window.app) is hidden from agents") }
      try stream.checkActive()
      let frame = try stream.frame(after: options.after, timeout: options.timeout)
      let jpeg = try stream.jpeg(frame, cursor: options.cursor, crop: options.crop)
      if stream.isHidden { throw ScreenError(.hiddenApp, "\(stream.window.app) is hidden from agents") }
      try stream.checkActive()
      // Source identity survives cursor redraws, JPEG re-encoding and model crops.
      let age = max(0, CMClockGetTime(CMClockGetHostTimeClock()).seconds - frame.displayedAt)
      return ["stream": id, "seq": frame.seq, "source_seq": frame.seq, "frame_age_ms": round2(age * 1000),
              "ts_ms": frame.timestampMS, "width": jpeg.width,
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
