// The socket protocol: newline-delimited JSON, requests {id, op, ...}, replies {id, ok, ...} or {id, ok: false, error, detail},
// and events the helper pushes unasked. See native/README.md for protocol details.
import Foundation

public let protocolVersion = 1
public let helperVersion = "1.0.0"

/// Every refusal the helper can give. Raw values are the wire strings.
public enum ErrorCode: String, Sendable {
  case notLeased = "not_leased", staleRef = "stale_ref", staleGeneration = "stale_generation", minimized
  case locked, stopped, userActive = "user_active", needsForeground = "needs_foreground", hiddenApp = "hidden_app"
  case noGrant = "no_grant", timeout
  /// The user declined a request (the foreground prompt's Deny): asking again will not help.
  case userDenied = "user_denied"
  case badRequest = "bad_request", noWindow = "no_window", failed
}

public struct ScreenError: Error, Equatable, CustomStringConvertible {
  /// Refusal reasons that reflect Clara Screen enforcing its documented contract (disabled controls, password
  /// guards, out-of-view targets, modal blockers) rather than an unexpected runtime failure.
  public static let expectedReasons: Set<String> = [
    "disabled", "secure_field", "offscreen", "outside_window", "blocked", "no_position",
  ]
  public let code: ErrorCode
  public let detail: String
  /// Whether the same call may work if it is sent again. A refusal that knows says so itself. nil: not said, and an
  /// act fills it in from whether input left the helper (never from the code).
  public var retryable: Bool?
  /// Explicit override for whether this refusal is expected contract behavior rather than an unexpected failure.
  /// When nil, `isExpected` derives it from `code` and `extra["reason"]`.
  public var expected: Bool?
  /// More fields for the failure reply, such as typed_chars. Never the text an agent tried to type.
  public var extra: JSON
  public init(_ code: ErrorCode, _ detail: String = "", retryable: Bool? = nil, expected: Bool? = nil, extra: JSON = [:]) {
    self.code = code; self.detail = detail; self.retryable = retryable; self.expected = expected; self.extra = extra
  }
  /// True when this refusal represents Clara Screen enforcing its normal contract (user active/denied, stop/lock,
  /// policy/grant gates, stale refs, bad requests, missing windows, disabled/secure/offscreen/blocked targets).
  /// External refusal monitors use this attribute on the wire to avoid false-positive wakes.
  public var isExpected: Bool {
    if let expected { return expected }
    if let reason = extra["reason"] as? String, Self.expectedReasons.contains(reason) { return true }
    switch code {
    case .notLeased, .staleRef, .staleGeneration, .minimized, .locked, .stopped,
         .userActive, .userDenied, .hiddenApp, .noGrant, .badRequest, .noWindow:
      return true
    case .needsForeground, .timeout, .failed:
      return false
    }
  }
  public var description: String { detail.isEmpty ? code.rawValue : "\(code.rawValue): \(detail)" }
  public static func == (a: ScreenError, b: ScreenError) -> Bool {
    a.code == b.code && a.detail == b.detail && a.retryable == b.retryable && a.expected == b.expected && NSDictionary(dictionary: a.extra).isEqual(to: b.extra)
  }
}

public enum NoAxOperation: Sendable {
  case read
  case frame
  case manage(String)
}

extension ScreenError {
  /// Refusal for a window that exists in the window server but exposes no accessibility window or elements.
  /// Distinguishes a visible or listed no-AX window (`reason: "no_ax_window"`, `fallback: "look"`, frame included)
  /// from a missing window (`window <id> is gone`). `answered` false: the app did not say what windows it has, so
  /// this one may well have one, and the same call may find it (`reason: "app_not_answering"`).
  public static func noAxWindow(_ w: WindowInfo, for operation: NoAxOperation, answered: Bool = true) -> ScreenError {
    var extra: JSON = [
      "reason": "no_ax_window",
      "window": Int(w.id),
      "frame": rectJSON(w.frame),
      "app": w.app,
      "title": w.title,
      "fallback": "look",
    ]
    if w.systemChrome { extra["system_chrome"] = true }
    let state = w.onscreen ? "visible" : "listed"
    if !answered {
      extra["reason"] = "app_not_answering"
      let undone = switch operation { case .read: "could not be read"; case .frame, .manage: "could not be changed" }
      return ScreenError(.noWindow, "\(w.app) is not answering accessibility, so window \(w.id) \(undone). It is still \(state): the app may be busy, so try again in a moment, or look at it (its frame is in this reply)",
                         retryable: true, extra: extra)
    }
    let detail: String
    switch operation {
    case .read:
      if w.systemChrome {
        detail = "\(w.app) window \(w.id) is \(state) but exposes no accessibility elements; look at it instead (its frame is in this reply), or read an app's menus with menubar: true"
      } else {
        detail = "\(w.app) window \(w.id) is \(state) but exposes no accessibility window (helper windows or apps without accessibility support cannot be read through accessibility); look at it instead (its frame is in this reply)"
      }
    case .frame:
      detail = "\(w.app) window \(w.id) is \(state) but exposes no accessibility window, so it cannot be moved or resized (helper windows or apps without accessibility support cannot be raised or managed through accessibility); look at it instead (its frame is in this reply)"
    case .manage(let action):
      let past: String
      switch action {
      case "restore": past = "restored"
      case "minimize": past = "minimized"
      case "close": past = "closed"
      case "move": past = "moved"
      case "resize": past = "resized"
      default: past = "managed"
      }
      detail = "\(w.app) window \(w.id) is \(state) but exposes no accessibility window, so it cannot be \(past) or raised (helper windows or apps without accessibility support cannot be raised or managed through accessibility); look at it instead (its frame is in this reply)"
    }
    return ScreenError(.noWindow, detail, retryable: false, extra: extra)
  }
}

public typealias JSON = [String: Any]

/// How a foreground hold was handed back, as the lease_clear reply says it. `restored` is nil when the hold took
/// nothing to give back. `note` goes with a false, where the hand-back stopped at the app's key window: it says why,
/// since a window left where the app or the user put it is no failure, and a bare false reads as one.
public struct ForegroundHandback: Equatable {
  public var restored: Bool?
  public var note: String?
  public init(restored: Bool? = nil, note: String? = nil) { self.restored = restored; self.note = note }
  /// The fields of the reply: `focus_restored`, and `focus_note` when there is one.
  public var json: JSON {
    guard let restored else { return [:] }
    var fields: JSON = ["focus_restored": restored]
    if let note { fields["focus_note"] = note }
    return fields
  }
}

/// Typed reads over a decoded request, with errors in protocol terms.
public struct Request {
  public let raw: JSON
  public init(_ raw: JSON) { self.raw = raw }
  public var id: Any? { raw["id"] }
  public var op: String { raw["op"] as? String ?? "" }
  public func string(_ k: String) -> String? { raw[k] as? String }
  /// A JSON number that is not a boolean (NSNumber bridges both), finite and in range; else nil.
  public func int(_ k: String) -> Int? {
    guard let d = double(k), d >= -9_007_199_254_740_991, d <= 9_007_199_254_740_991 else { return nil }
    return Int(d.rounded(.towardZero))
  }
  public func double(_ k: String) -> Double? {
    guard let n = raw[k] as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() else { return nil }
    let d = n.doubleValue
    return d.isFinite ? d : nil
  }
  public func bool(_ k: String) -> Bool? {
    guard let n = raw[k] as? NSNumber, CFGetTypeID(n) == CFBooleanGetTypeID() else { return nil }
    return n.boolValue
  }
  public func object(_ k: String) -> JSON? { raw[k] as? JSON }
  /// A window number: a positive integer that fits CGWindowID, else nil.
  public func windowID(_ k: String) -> UInt32? {
    guard let n = raw[k] as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() else { return nil }
    let d = n.doubleValue
    guard d.isFinite, d == d.rounded(), d >= 1, d <= Double(UInt32.max) else { return nil }
    return UInt32(d)
  }
  public func strings(_ k: String) -> [String]? { raw[k] as? [String] }
  /// An optional boolean: `fallback` when absent, a refusal when it is anything but true or false.
  public func flag(_ k: String, default fallback: Bool) throws -> Bool {
    guard raw[k] != nil else { return fallback }
    return try require(bool(k), "boolean \(k)")
  }
  /// `system_chrome`: whether the Dock, the menu bar and other system chrome count as windows. On unless turned off.
  public func systemChrome() throws -> Bool { try flag("system_chrome", default: true) }
  public func require<T>(_ v: T?, _ k: String) throws -> T {
    guard let v else { throw ScreenError(.badRequest, "missing \(k)") }
    return v
  }
}

public enum Wire {
  public static func decode(_ line: Data) throws -> Request {
    guard let obj = try? JSONSerialization.jsonObject(with: line), let raw = obj as? JSON else {
      throw ScreenError(.badRequest, "not a JSON object")
    }
    return Request(raw)
  }
  public static func reply(_ id: Any?, _ body: JSON) -> JSON {
    var r = body; r["id"] = id ?? NSNull(); r["ok"] = true; return r
  }
  public static func failure(_ id: Any?, _ e: ScreenError) -> JSON {
    var r: JSON = e.extra
    if let retryable = e.retryable { r["retryable"] = retryable }
    if e.isExpected { r["expected"] = true } else { r.removeValue(forKey: "expected") }
    r["id"] = id ?? NSNull(); r["ok"] = false; r["error"] = e.code.rawValue; r["detail"] = e.detail
    return r
  }
  public static func encode(_ obj: JSON) -> Data {
    var d = (try? JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys, .withoutEscapingSlashes])) ?? Data("{}".utf8)
    d.append(10)
    return d
  }
}

// MARK: shapes shared by replies

public func rectJSON(_ r: CGRect) -> JSON {
  ["x": round2(r.origin.x), "y": round2(r.origin.y), "width": round2(r.size.width), "height": round2(r.size.height)]
}
public func round2(_ v: CGFloat) -> Double { (Double(v) * 100).rounded() / 100 }

public func parsePoint(_ v: Any?) -> CGPoint? {
  if let o = v as? JSON, let x = (o["x"] as? NSNumber)?.doubleValue, let y = (o["y"] as? NSNumber)?.doubleValue { return CGPoint(x: x, y: y) }
  if let a = v as? [NSNumber], a.count == 2 { return CGPoint(x: a[0].doubleValue, y: a[1].doubleValue) }
  return nil
}
public func parseRect(_ v: Any?) -> CGRect? {
  guard let o = v as? JSON, let x = (o["x"] as? NSNumber)?.doubleValue, let y = (o["y"] as? NSNumber)?.doubleValue,
        let w = ((o["width"] ?? o["w"]) as? NSNumber)?.doubleValue, let h = ((o["height"] ?? o["h"]) as? NSNumber)?.doubleValue else { return nil }
  return CGRect(x: x, y: y, width: w, height: h)
}

/// An act's target: an element ref from the window's last AX read, or a window-local top-left point.
public enum Target: Equatable {
  case ref(String)
  case point(CGPoint)
  public static func parse(_ v: Any?) -> Target? {
    guard let o = v as? JSON else { return nil }
    if let r = o["ref"] as? String { return .ref(r) }
    if let p = parsePoint(o["point"]) { return .point(p) }
    return nil
  }
}

// MARK: socket admission and cleanup

/// Admission for the socket. Stop, arm and hello run on a lane of their own that no worker limit holds, so a wedged
/// app can never block Stop or status. Other requests run at most `maxWorkers` at a time with at most `maxWaiting`
/// queued behind them, and connections are capped.
public final class RequestGate {
  public enum Lane: Equatable { case priority, worker }
  /// What only lets go is on that lane too: a button a live pointer holds, and a menu the helper opened.
  public static let priorityOps: Set<String> = ["stop", "arm", "hello", "stream_stop", "pointer_release", "menu_release"]
  public static func lane(_ op: String) -> Lane { priorityOps.contains(op) ? .priority : .worker }

  public let maxConnections: Int, maxWorkers: Int, maxWaiting: Int
  private let lock = NSLock()
  private var connections = 0, requests = 0

  public init(maxConnections: Int = 32, maxWorkers: Int = 16, maxWaiting: Int = 128) {
    self.maxConnections = maxConnections; self.maxWorkers = maxWorkers; self.maxWaiting = maxWaiting
  }

  public func admitConnection() -> Bool {
    lock.withLock { guard connections < maxConnections else { return false }; connections += 1; return true }
  }
  public func releaseConnection() { lock.withLock { connections = max(0, connections - 1) } }

  /// A worker-lane request, running or waiting; false when too many are already in flight.
  public func admitRequest() -> Bool {
    lock.withLock { guard requests < maxWorkers + maxWaiting else { return false }; requests += 1; return true }
  }
  public func finishRequest() { lock.withLock { requests = max(0, requests - 1) } }

  public static let busy = ScreenError(.failed, "the helper has too many requests in flight; try again shortly", retryable: true)
  public static let full = ScreenError(.failed, "the helper has too many connections open", retryable: true)
}

/// The socket file, removed on exit only while it is still the one this helper bound, so a helper that is going
/// away never removes a newer helper's socket.
public enum SocketFile {
  public struct Identity: Equatable { public let dev: UInt64; public let ino: UInt64 }
  public static func identity(_ path: String) -> Identity? {
    var st = stat()
    guard lstat(path, &st) == 0 else { return nil }
    return Identity(dev: UInt64(bitPattern: Int64(st.st_dev)), ino: UInt64(st.st_ino))
  }
  @discardableResult
  public static func remove(_ path: String, ifStill id: Identity?) -> Bool {
    guard let id, identity(path) == id else { return false }
    return unlink(path) == 0
  }
}

// MARK: window frame streams

extension Request {
  private func streamNumber(_ key: String, default fallback: Double) throws -> Double {
    guard raw[key] != nil else { return fallback }
    return try require(double(key), "numeric \(key)")
  }

  private func streamInteger(_ key: String, default fallback: Int) throws -> Int {
    guard raw[key] != nil else { return fallback }
    guard let n = int(key), Double(n) == double(key) else { throw ScreenError(.badRequest, "\(key) must be an integer") }
    return n
  }

  public func streamConfig() throws -> FrameStreamConfig {
    try FrameStreamConfig(windowID: require(windowID("window"), "window"), fps: streamInteger("fps", default: 10),
                          maxEdge: streamInteger("edge", default: 1280),
                          idleTimeoutSeconds: streamNumber("idle_ms", default: 15000) / 1000,
                          jpegQuality: streamNumber("quality", default: 0.85))
  }

  public func streamID() throws -> String {
    guard let id = string("stream"), !id.isEmpty else { throw ScreenError(.badRequest, "stream ID is required") }
    return id
  }

  /// after_seq is exclusive. A zero timeout polls without waiting. `crop` is a top-left pixel rect of the frame.
  public func streamFrameOptions() throws -> (after: Int, cursor: CGPoint?, timeout: TimeInterval, crop: CGRect?) {
    let after = try streamInteger("after_seq", default: 0)
    guard after >= 0 else { throw ScreenError(.badRequest, "after_seq must be nonnegative") }
    let timeout = try streamNumber("timeout_ms", default: 1000)
    var point: CGPoint?
    if raw["cursor"] != nil {
      guard let obj = object("cursor"), let x = Request(obj).double("x"), let y = Request(obj).double("y") else {
        throw ScreenError(.badRequest, "cursor needs finite window-local x and y")
      }
      point = CGPoint(x: x, y: y)
    }
    let crop = raw["crop"] == nil ? nil : try FrameCrop.parse(raw["crop"])
    return (after, point, min(10000, max(0, timeout)) / 1000, crop)
  }

  /// The fields of `changes`. after_seq is exclusive, and left out it means from now. A zero timeout, the default,
  /// answers at once; a longer one holds for `ChangeLog.maxHold` at most.
  public func changesOptions() throws -> (window: UInt32, after: Int?, timeout: TimeInterval) {
    let window = try require(windowID("window"), "window")
    var after: Int?
    if raw["after_seq"] != nil {
      guard let n = int("after_seq"), Double(n) == double("after_seq"), n >= 0 else {
        throw ScreenError(.badRequest, "after_seq must be a nonnegative integer: the seq of an earlier reply. Leave it out to start from now")
      }
      after = n
    }
    let timeout = try streamNumber("timeout_ms", default: 0)
    return (window, after, min(ChangeLog.maxHold, max(0, timeout / 1000)))
  }
}
