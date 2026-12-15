// ScreenCaptureKit captures: a window (works when covered), a display, the whole desktop or a region. The helper's own
// overlay and hidden apps are excluded inside the filter, so their pixels never reach an agent. Images go to files.
import AppKit
import CoreText
import ScreenCaptureKit
import ScreenCore
import UniformTypeIdentifiers

/// Run async work from a handler thread and wait for it.
final class ResultBox<T>: @unchecked Sendable { var r: Result<T, Error>? }
func blocking<T>(_ f: @escaping @Sendable () async throws -> T) throws -> T {
  let box = ResultBox<T>(), done = DispatchSemaphore(value: 0)
  Task.detached { do { box.r = .success(try await f()) } catch { box.r = .failure(error) }; done.signal() }
  // A capture can hang behind a system dialog; never hold a window's action lock forever.
  if done.wait(timeout: .now() + 10) == .timedOut { throw ScreenError(.timeout, "the capture did not finish within 10 s") }
  return try box.r!.get()
}

enum Capture {
  static let shotsDir = supportDir + "/shots"

  static func content() throws -> SCShareableContent {
    do { return try blocking { try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false) } }
    catch { throw ScreenError(.noGrant, "Screen Recording is not usable (\(error.localizedDescription)); run clara-screen doctor") }
  }

  /// Use window-server order, not SCShareableContent order. Exclude menu layers and
  /// unrelated apps so ordinary window captures still include their menus.
  static func needsIsolation(_ w: WindowInfo, content: SCShareableContent) -> Bool {
    guard !w.systemChrome, content.windows.contains(where: {
      $0.windowID != w.id && $0.owningApplication?.processID == w.pid && $0.frame.intersects(w.frame)
    }) else { return false }
    let stack = Windows.raw([.optionOnScreenOnly, .excludeDesktopElements]).filter {
      $0.pid == w.pid && (0...Stacking.maxAppLayer).contains($0.layer) && $0.alpha > 0 && $0.frame.intersects(w.frame)
    }
    guard let index = stack.firstIndex(where: { $0.id == w.id }) else { return false }
    let above = stack.prefix(index).compactMap { $0.title.isEmpty ? $0.frame : nil }
    let behind = stack.dropFirst(index + 1).map(\.frame)
    return ScreenCore.Shot.isolateSheet(window: w, behind: behind, untitledAbove: above) {
      guard AXIsProcessTrusted() else { return nil }
      // The short listing timeout keeps an unresponsive app from holding up screenshots.
      return Windows.AXWindows(pid: w.pid).isSheet(w.id)
    }
  }

  static func configuration(width: Int, height: Int, source: CGRect?, isolate: Bool) -> SCStreamConfiguration {
    let c = SCStreamConfiguration()
    c.width = width; c.height = height
    c.showsCursor = false
    c.ignoreShadowsSingleWindow = true
    c.captureResolution = .best
    if let source { c.sourceRect = source }
    if isolate, #available(macOS 14.2, *) { c.includeChildWindows = false }
    return c
  }

  static func image(_ filter: SCContentFilter, width: Int, height: Int, source: CGRect? = nil, isolate: Bool = false) throws -> CGImage {
    let c = configuration(width: width, height: height, source: source, isolate: isolate)
    do { return try blocking { try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: c) } }
    catch {
      let ns = error as NSError
      if ns.code == -3801 { throw ScreenError(.noGrant, "Screen Recording was refused (-3801); run clara-screen doctor") }
      throw ScreenError(.failed, "capture failed: \(ns.localizedDescription)")
    }
  }

  static func excluded(_ content: SCShareableContent) -> [SCRunningApplication] {
    let hidden = hiddenApps.current
    return content.applications.filter { $0.processID == selfPid || hidden.isHidden($0.bundleIdentifier) }
  }

  struct Shot {
    var image: CGImage; var frame: CGRect; var scale: Double; var display: UInt32?; var window: UInt32?
    /// Set to "crop" when the window was cut out of wider filter content.
    var fit: String?
    /// The window's global frame before a requested crop, so pixels map back.
    var windowFrame: CGRect?
    /// The cropped part of the window in window points when `rect` was honoured.
    var rect: CGRect?
    /// The longest side the shot was sized to, and whether the requested edge was cut down (or raised) to it.
    var edge = 0
    var clamped = false
  }

  /// Captures a target from a request: {window}, {display}, {desktop: true} or {region, display}.
  /// `edge` nil is the default size (Shot.resolveEdge); an explicit one is honoured up to its cap and says when it was not.
  /// `rect`, when set on a window capture, cuts out that region in window points from its top left.
  static func shot(_ target: JSON, edge requested: Int?, rect: CGRect? = nil, displays: DisplayMap, systemChrome: Bool = true) throws -> Shot {
    var edge = ScreenCore.Shot.defaultEdge, reportedEdge = ScreenCore.Shot.defaultEdge, clamped = false
    func resolve(_ points: CGSize, _ scale: CGFloat) {
      if let rect, target["window"] != nil {
        let local = rect.intersection(CGRect(origin: .zero, size: points))
        if !local.isNull, local.width >= 1, local.height >= 1 {
          let r = ScreenCore.Shot.windowEdgeForCrop(cropSize: local.size, windowSize: points, scale: scale, requested: requested)
          reportedEdge = r.edge; clamped = r.clamped; edge = r.windowEdge
          return
        }
      }
      let r = ScreenCore.Shot.resolveEdge(requested: requested, points: points, scale: scale)
      reportedEdge = r.edge; edge = r.edge; clamped = r.clamped
    }
    var shot = try sized(target, displays: displays, systemChrome: systemChrome, resolve: resolve) { edge }
    if let rect, let wid = shot.window {
      let fullWindow = shot.windowFrame ?? shot.frame
      guard let plan = ScreenCore.Shot.cropPlan(rect: rect, window: fullWindow, captured: shot.frame,
                                                imageSize: (shot.image.width, shot.image.height)),
            let cropped = shot.image.cropping(to: plan.pixels) else {
        throw ScreenError(.badRequest, "crop rect is outside window \(wid)")
      }
      shot.image = cropped
      shot.frame = plan.global
      shot.windowFrame = fullWindow
      shot.rect = plan.local
      shot.scale = ScreenCore.Shot.scale(points: plan.global.size, output: (cropped.width, cropped.height))
    }
    shot.edge = reportedEdge; shot.clamped = clamped
    return shot
  }

  private static func sized(_ target: JSON, displays: DisplayMap, systemChrome: Bool, resolve: (CGSize, CGFloat) -> Void,
                            edge current: () -> Int) throws -> Shot {
    var edge: Int { current() }
    let content = try content()
    if let wid = (target["window"] as? NSNumber)?.uint32Value {
      guard let info = Windows.info(wid, systemChrome: systemChrome) else { throw ScreenError(.noWindow, "window \(wid) is gone") }
      if hiddenApps.contains(info.bundle) { throw ScreenError(.hiddenApp, "\(info.app) is hidden from agents") }
      if info.minimized { throw ScreenError(.minimized, "window \(wid) is minimized; restore it to look at it") }
      guard let w = content.windows.first(where: { $0.windowID == wid }) else { throw ScreenError(.noWindow, "window \(wid) is not capturable") }
      let d = displays.display(for: info.frame)
      let scale = d?.scale ?? 2
      // Crop a known wider composite. If we cannot place it, or an attachment can
      // invalidate the reported content rect, size the isolated window itself.
      let filter = SCContentFilter(desktopIndependentWindow: w)
      let isolate = needsIsolation(info, content: content)
      let cr = filter.contentRect
      let contentSize = isolate || cr.isEmpty ? info.frame.size : cr.size
      // The edge is settled from the window's own size, so a popup widening the content does not change the answer.
      resolve(info.frame.size, scale)
      let out = ScreenCore.Shot.outputSize(points: contentSize, scale: scale, edge: edge)
      let s = CGFloat(out.width) / max(1, contentSize.width)
      let fit = ScreenCore.Shot.windowFit(content: cr, window: info.frame, scale: s, isolated: isolate)
      switch fit {
      case .exact, .unknown:
        let onlyWindow = isolate || fit == .unknown
        let out = ScreenCore.Shot.outputSize(points: info.frame.size, scale: scale, edge: edge)
        let img: CGImage
        if #unavailable(macOS 14.2), onlyWindow {
          // Before includeChildWindows, restrict the display filter to the target alone.
          guard let d, d.frame.contains(info.frame), let display = content.displays.first(where: { $0.displayID == d.id }) else {
            throw ScreenError(.failed, "the window is not on a single display")
          }
          img = try image(SCContentFilter(display: display, including: [w]), width: out.width, height: out.height,
                          source: info.frame.offsetBy(dx: -d.frame.minX, dy: -d.frame.minY))
        } else {
          img = try image(filter, width: out.width, height: out.height, isolate: onlyWindow)
        }
        return Shot(image: img, frame: info.frame, scale: ScreenCore.Shot.scale(points: info.frame.size, output: out), display: d?.id, window: wid)
      case .crop(let r):
        let img = try image(filter, width: out.width, height: out.height)
        let box = r.intersection(CGRect(x: 0, y: 0, width: img.width, height: img.height))
        guard !box.isNull, let cropped = img.cropping(to: box) else { throw ScreenError(.failed, "the window is outside its captured content") }
        log("capture \(wid): content \(cr) is wider than the window \(info.frame); cropped")
        return Shot(image: cropped, frame: info.frame, scale: Double(s), display: d?.id, window: wid, fit: "crop")
      }
    }
    if target["desktop"] as? Bool == true {
      let all = displays.desktop
      let maxScale = displays.displays.map(\.scale).max() ?? 2
      resolve(all.size, maxScale)
      let out = ScreenCore.Shot.outputSize(points: all.size, scale: maxScale, edge: edge)
      let s = CGFloat(out.width) / all.width
      guard let ctx = CGContext(data: nil, width: out.width, height: out.height, bitsPerComponent: 8, bytesPerRow: 0,
                                space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { throw ScreenError(.failed, "no canvas") }
      ctx.setFillColor(gray: 0, alpha: 1); ctx.fill(CGRect(x: 0, y: 0, width: out.width, height: out.height))
      for d in displays.displays {
        guard let scd = content.displays.first(where: { $0.displayID == d.id }) else { continue }
        let w = max(1, Int(d.frame.width * s)), h = max(1, Int(d.frame.height * s))
        let img = try image(SCContentFilter(display: scd, excludingApplications: excluded(content), exceptingWindows: []), width: w, height: h)
        let x = (d.frame.minX - all.minX) * s, yTop = (d.frame.minY - all.minY) * s
        ctx.draw(img, in: CGRect(x: x, y: CGFloat(out.height) - yTop - CGFloat(h), width: CGFloat(w), height: CGFloat(h)))
      }
      guard let img = ctx.makeImage() else { throw ScreenError(.failed, "no image") }
      return Shot(image: img, frame: all, scale: Double(s), display: nil, window: nil)
    }
    var display: Display?
    if let id = (target["display"] as? NSNumber)?.uint32Value {
      guard let d = displays.display(id: id) else { throw ScreenError(.badRequest, "no display \(id)") }
      display = d
    }
    let region = parseRect(target["region"])
    if let region, display == nil { display = displays.display(for: region) }
    guard let d = display ?? displays.main, let scd = content.displays.first(where: { $0.displayID == d.id }) else {
      throw ScreenError(.badRequest, "capture target is {window}, {display}, {desktop: true} or {region, display}")
    }
    var frame = d.frame
    var source: CGRect?
    if let region {
      frame = region.intersection(d.frame)
      guard !frame.isNull, frame.width >= 1, frame.height >= 1 else { throw ScreenError(.badRequest, "region is outside display \(d.id)") }
      source = CGRect(x: frame.minX - d.frame.minX, y: frame.minY - d.frame.minY, width: frame.width, height: frame.height)
    }
    resolve(frame.size, d.scale)
    let out = ScreenCore.Shot.outputSize(points: frame.size, scale: d.scale, edge: edge)
    let img = try image(SCContentFilter(display: scd, excludingApplications: excluded(content), exceptingWindows: []),
                        width: out.width, height: out.height, source: source)
    return Shot(image: img, frame: frame, scale: ScreenCore.Shot.scale(points: frame.size, output: out), display: d.id, window: nil)
  }

  static func writeJPEG(_ img: CGImage, quality: Double, to path: String) throws -> Int {
    let url = URL(fileURLWithPath: path)
    try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
    let tmp = path + ".tmp"
    guard let dest = CGImageDestinationCreateWithURL(URL(fileURLWithPath: tmp) as CFURL, UTType.jpeg.identifier as CFString, 1, nil) else {
      throw ScreenError(.failed, "cannot write \(path)")
    }
    CGImageDestinationAddImage(dest, img, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
    guard CGImageDestinationFinalize(dest) else { throw ScreenError(.failed, "cannot encode \(path)") }
    _ = rename(tmp, path)
    return ((try? FileManager.default.attributesOfItem(atPath: path)[.size]) as? NSNumber)?.intValue ?? 0
  }

  /// Set-of-Marks: ref badges drawn on a copy of a shot. `targets` are element frames in the shot's pixels (top-left origin).
  static func annotate(_ img: CGImage, targets: [(ref: String, rect: CGRect)], pixelsPerPoint: CGFloat) -> CGImage? {
    let w = img.width, h = img.height
    guard let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
                              bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
    ctx.draw(img, in: CGRect(x: 0, y: 0, width: w, height: h))
    let fontSize = max(10, min(22, 10.5 * pixelsPerPoint))
    let font = CTFontCreateWithName("Menlo-Bold" as CFString, fontSize, nil)
    let white = CGColor(red: 1, green: 1, blue: 1, alpha: 1)
    func line(_ s: String) -> CTLine {
      CTLineCreateWithAttributedString(NSAttributedString(string: s, attributes: [
        NSAttributedString.Key(kCTFontAttributeName as String): font, NSAttributedString.Key(kCTForegroundColorAttributeName as String): white,
      ]))
    }
    let padX = fontSize * 0.35, height = (fontSize * 1.3).rounded()
    var lines: [String: CTLine] = [:]
    let badges = Marks.layout(targets, image: CGSize(width: w, height: h)) { ref in
      let l = line(ref); lines[ref] = l
      return CGSize(width: (CGFloat(CTLineGetTypographicBounds(l, nil, nil, nil)) + 2 * padX).rounded(.up), height: height)
    }
    let border = max(1, (pixelsPerPoint * 0.75).rounded())
    for b in badges {
      // Badge rects are top-left; the context is bottom-left.
      let r = CGRect(x: b.rect.minX, y: CGFloat(h) - b.rect.maxY, width: b.rect.width, height: b.rect.height)
      let path = CGPath(roundedRect: r.insetBy(dx: border / 2, dy: border / 2), cornerWidth: height * 0.3, cornerHeight: height * 0.3, transform: nil)
      ctx.addPath(path); ctx.setFillColor(red: 0x11 / 255, green: 0x18 / 255, blue: 0x27 / 255, alpha: 0.88); ctx.fillPath()
      ctx.addPath(path); ctx.setStrokeColor(red: 0xfa / 255, green: 0xcc / 255, blue: 0x15 / 255, alpha: 1); ctx.setLineWidth(border); ctx.strokePath()
      guard let l = lines[b.ref] else { continue }
      var descent: CGFloat = 0, ascent: CGFloat = 0
      CTLineGetTypographicBounds(l, &ascent, &descent, nil)
      ctx.textPosition = CGPoint(x: r.minX + padX, y: r.minY + (r.height - ascent - descent) / 2 + descent)
      CTLineDraw(l, ctx)
    }
    return ctx.makeImage()
  }

  /// A small grayscale view of the window, and a colour one of the area around a point, for the before-and-after
  /// click check. The capture is 960 on its long side so a 1 pt outline (a selected cell's) is not averaged away
  /// before the area is cut out, and the area keeps its colour (Effect.differsRGB) because such an outline changes
  /// hue more than brightness.
  static func probe(window w: WindowInfo, around local: CGPoint) -> (thumb: [UInt8], region: [UInt8])? {
    guard let content = try? content(), let scw = content.windows.first(where: { $0.windowID == w.id }) else { return nil }
    let out = ScreenCore.Shot.outputSize(points: w.frame.size, scale: 1, edge: probeEdge)
    let filter = SCContentFilter(desktopIndependentWindow: scw)
    let isolate = needsIsolation(w, content: content)
      || ScreenCore.Shot.windowFit(content: filter.contentRect, window: w.frame, scale: 1) != .exact
    if #unavailable(macOS 14.2), isolate { return nil }
    guard let img = try? image(filter, width: out.width, height: out.height, isolate: isolate) else { return nil }
    let s = CGFloat(out.width) / w.frame.width
    let thumb = gray(img, crop: nil, size: (96, max(1, Int(96 * CGFloat(out.height) / CGFloat(out.width)))))
    let half = probeBox / 2
    let r = CGRect(x: (local.x - half) * s, y: (local.y - half) * s, width: probeBox * s, height: probeBox * s)
      .intersection(CGRect(x: 0, y: 0, width: out.width, height: out.height))
    let region = r.isNull ? [] : rgb(img, crop: r, side: Effect.rgbRegionSide)
    return (thumb, region)
  }
  static let probeEdge = 960
  /// The side, in window points, of the area compared around a clicked point.
  static let probeBox: CGFloat = 110

  /// `crop` of the image as `side` x `side` RGB bytes, three to a pixel.
  static func rgb(_ img: CGImage, crop: CGRect, side: Int) -> [UInt8] {
    guard let src = img.cropping(to: crop.integral) else { return [] }
    var rgbx = [UInt8](repeating: 0, count: side * side * 4)
    let drawn: Bool = rgbx.withUnsafeMutableBytes { p in
      guard let ctx = CGContext(data: p.baseAddress, width: side, height: side, bitsPerComponent: 8, bytesPerRow: side * 4,
                                space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { return false }
      ctx.interpolationQuality = .medium
      ctx.draw(src, in: CGRect(x: 0, y: 0, width: side, height: side))
      return true
    }
    guard drawn else { return [] }
    var out = [UInt8](); out.reserveCapacity(side * side * 3)
    for i in stride(from: 0, to: rgbx.count, by: 4) { out.append(contentsOf: rgbx[i..<(i + 3)]) }
    return out
  }

  static func gray(_ img: CGImage, crop: CGRect?, size: (Int, Int)) -> [UInt8] {
    let src = crop.flatMap { img.cropping(to: $0.integral) } ?? img
    var buf = [UInt8](repeating: 0, count: size.0 * size.1)
    buf.withUnsafeMutableBytes { p in
      guard let ctx = CGContext(data: p.baseAddress, width: size.0, height: size.1, bitsPerComponent: 8, bytesPerRow: size.0,
                                space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue) else { return }
      ctx.interpolationQuality = .medium
      ctx.draw(src, in: CGRect(x: 0, y: 0, width: size.0, height: size.1))
    }
    return buf
  }

  /// Shots the helper wrote to its own folder (when core gave no path) older than an hour.
  static func sweep() {
    let fm = FileManager.default
    guard let names = try? fm.contentsOfDirectory(atPath: shotsDir) else { return }
    let cutoff = Date().addingTimeInterval(-3600)
    for n in names {
      let p = shotsDir + "/" + n
      if let d = (try? fm.attributesOfItem(atPath: p))?[.modificationDate] as? Date, d < cutoff { try? fm.removeItem(atPath: p) }
    }
  }

  /// Where a picture goes that was given no path: the helper's own folder. One taken after an act is named as such
  /// (AfterPictures.name), and its name is all that tells it from a look there.
  static func ownPath(after: Bool, at: Date = Date(), id: UUID = UUID()) -> String {
    shotsDir + "/" + (after ? AfterPictures.name(at: at, id: id) : "\(id.uuidString).jpg")
  }

  /// Holds the pictures taken after acts in `dir` to `ceiling`: the oldest over it are removed (AfterPictures.over).
  /// No other file is, so never a look. Those go by their age alone (sweep), as these do when they are not over.
  static func holdAfterPictures(in dir: String = Capture.shotsDir, ceiling: Int = AfterPictures.ceiling) {
    let fm = FileManager.default
    guard let names = try? fm.contentsOfDirectory(atPath: dir) else { return }
    for name in AfterPictures.over(names, ceiling: ceiling) { try? fm.removeItem(atPath: dir + "/" + name) }
  }
}
