// The unix socket: newline-delimited JSON, several long-lived connections, requests handled concurrently,
// replies in any order, events pushed to every connection.
import Foundation
import ScreenCore

let supportDir = NSHomeDirectory() + "/Library/Application Support/Clara Screen"
let socketPath = supportDir + "/screen.sock"

/// Writes go through a per-connection queue, so a client that stops reading (a paused `events | less`, a hung core)
/// never blocks the main thread, the event tap or the watchers. Past 512 pending lines, or a write stuck for 5 s,
/// the connection is dropped. Queued JPEG replies also have a 16 MiB budget per connection.
final class Connection {
  let fd: Int32
  /// Names this client for as long as the helper runs. A descriptor number is reused by the next connection.
  let id = UUID().uuidString
  private let lock = NSLock()
  private var open = true
  private var pending = 0
  private var pendingFrameBytes = 0
  private let queue: DispatchQueue
  init(fd: Int32) {
    self.fd = fd
    queue = DispatchQueue(label: "clara-screen.conn.\(fd)")
    var tv = timeval(tv_sec: 5, tv_usec: 0)
    setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))
  }

  func send(_ obj: JSON) {
    let data = Wire.encode(obj)
    let frameBytes = obj["jpeg_base64"] == nil ? 0 : data.count
    let ok = lock.withLock { () -> Bool in
      guard open else { return false }
      if pending >= 512 || pendingFrameBytes + frameBytes > (16 << 20) { return false }
      pendingFrameBytes += frameBytes
      pending += 1
      return true
    }
    guard ok else { if lock.withLock({ open }) { close() }; return }
    queue.async { [self] in
      defer {
        lock.withLock {
          pending -= 1
          pendingFrameBytes -= frameBytes
        }
      }
      guard lock.withLock({ open }) else { return }
      let failed = data.withUnsafeBytes { p -> Bool in
        var off = 0
        while off < data.count {
          let n = write(fd, p.baseAddress! + off, data.count - off)
          if n < 0, errno == EINTR { continue }
          if n <= 0 { return true }
          off += n
        }
        return false
      }
      if failed { close() }
    }
  }
  func close() {
    lock.withLock {
      guard open else { return }
      open = false
      shutdown(fd, SHUT_RDWR)
    }
  }
  /// Called once by the reader when the connection ends; closes the descriptor after queued writes.
  func finish() { close(); queue.async { [fd] in Darwin.close(fd) } }
}

final class Server {
  private let lock = NSLock()
  private var conns: [Int32: Connection] = [:]
  let gate = RequestGate()
  /// Ordinary requests: at most `gate.maxWorkers` run at once, and waiting ones hold no thread.
  private let work: OperationQueue = {
    let q = OperationQueue(); q.name = "clara-screen.requests"; q.qualityOfService = .userInitiated
    return q
  }()
  /// Stop, stream_stop, arm and hello: never behind a worker, so a wedged app cannot block Stop or status.
  private let priority = DispatchQueue(label: "clara-screen.priority", qos: .userInteractive, attributes: .concurrent)
  let handle: (Request, Connection) throws -> JSON
  /// Called once when a connection has ended, after it stopped counting as connected.
  var onClose: (Connection) -> Void = { _ in }
  /// The socket file this helper bound, removed on exit only while it is still that file.
  private(set) static var bound: SocketFile.Identity?

  init(handle: @escaping (Request, Connection) throws -> JSON) {
    self.handle = handle
    work.maxConcurrentOperationCount = gate.maxWorkers
  }

  static func removeSocket() { SocketFile.remove(socketPath, ifStill: bound) }

  static func makeSocket(at path: String) throws -> Int32 {
    try FileManager.default.createDirectory(atPath: (path as NSString).deletingLastPathComponent, withIntermediateDirectories: true,
                                            attributes: [.posixPermissions: 0o700])
    unlink(path)
    let fd = socket(AF_UNIX, SOCK_STREAM, 0)
    guard fd >= 0 else { throw ScreenError(.failed, "socket: \(errno)") }
    var addr = sockaddr_un(); addr.sun_family = sa_family_t(AF_UNIX)
    let bytes = Array(path.utf8CString)
    guard bytes.count <= MemoryLayout.size(ofValue: addr.sun_path) else { throw ScreenError(.failed, "socket path too long") }
    withUnsafeMutableBytes(of: &addr.sun_path) { p in bytes.withUnsafeBytes { p.copyMemory(from: $0) } }
    let old = umask(0o077)
    defer { umask(old) }
    let r = withUnsafePointer(to: &addr) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) } }
    guard r == 0 else { throw ScreenError(.failed, "bind \(path): \(errno)") }
    chmod(path, 0o600)
    if path == socketPath { bound = SocketFile.identity(path) }
    guard listen(fd, 16) == 0 else { throw ScreenError(.failed, "listen: \(errno)") }
    return fd
  }

  func serve(fd: Int32) {
    Thread.detachNewThread { [self] in
      while true {
        let c = accept(fd, nil, nil)
        if c < 0 { if errno == EINTR { continue }; Thread.sleep(forTimeInterval: 0.1); continue }
        var on: Int32 = 1
        setsockopt(c, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
        guard gate.admitConnection() else {
          let d = Wire.encode(Wire.failure(nil, RequestGate.full))
          _ = d.withUnsafeBytes { write(c, $0.baseAddress, d.count) }
          Darwin.close(c)
          continue
        }
        let conn = Connection(fd: c)
        lock.withLock { conns[c] = conn }
        Thread.detachNewThread { self.read(conn) }
      }
    }
  }

  private func read(_ conn: Connection) {
    var buf = [UInt8](repeating: 0, count: 1 << 16)
    var pending = Data()
    defer { lock.withLock { conns[conn.fd] = nil }; gate.releaseConnection(); conn.finish(); onClose(conn) }
    while true {
      let n = Darwin.read(conn.fd, &buf, buf.count)
      if n < 0, errno == EINTR { continue }
      if n <= 0 { return }
      pending.append(buf, count: n)
      while let nl = pending.firstIndex(of: 10) {
        let line = pending.subdata(in: pending.startIndex..<nl)
        pending.removeSubrange(pending.startIndex...nl)
        if line.isEmpty { continue }
        dispatch(line, conn)
      }
      if pending.count > 4 << 20 { conn.send(Wire.failure(nil, ScreenError(.badRequest, "request line over 4 MB"))); return }
    }
  }

  private func dispatch(_ line: Data, _ conn: Connection) {
    let req: Request
    do { req = try Wire.decode(line) } catch let e as ScreenError { conn.send(Wire.failure(nil, e)); return } catch { return }
    let run = { [self] in
      do {
        conn.send(Wire.reply(req.id, try handle(req, conn)))
      } catch let e as ScreenError {
        conn.send(Wire.failure(req.id, e))
      } catch {
        conn.send(Wire.failure(req.id, ScreenError(.failed, "\(error)")))
      }
    }
    switch RequestGate.lane(req.op) {
    case .priority: priority.async(execute: run)
    case .worker:
      guard gate.admitRequest() else { conn.send(Wire.failure(req.id, RequestGate.busy)); return }
      work.addOperation { [gate] in defer { gate.finishRequest() }; run() }
    }
  }

  func broadcast(_ event: JSON) {
    for c in lock.withLock({ Array(conns.values) }) { c.send(event) }
  }
  /// An event for the connections with these ids only.
  func send(_ event: JSON, to ids: [String]) {
    let wanted = Set(ids)
    for c in lock.withLock({ conns.values.filter { wanted.contains($0.id) } }) { c.send(event) }
  }
  var connectionCount: Int { lock.withLock { conns.count } }
  /// Whether the client with this connection id is still there.
  func isConnected(_ id: String) -> Bool { lock.withLock { conns.values.contains { $0.id == id } } }
}

/// One request to a running helper, for doctor and `clara-screen call`.
enum Client {
  static func call(_ req: JSON, path: String = socketPath, timeout: TimeInterval = 30) throws -> JSON {
    let fd = socket(AF_UNIX, SOCK_STREAM, 0)
    guard fd >= 0 else { throw ScreenError(.failed, "socket") }
    defer { close(fd) }
    var addr = sockaddr_un(); addr.sun_family = sa_family_t(AF_UNIX)
    let bytes = Array(path.utf8CString)
    withUnsafeMutableBytes(of: &addr.sun_path) { p in bytes.withUnsafeBytes { p.copyMemory(from: UnsafeRawBufferPointer(rebasing: $0.prefix(p.count))) } }
    let r = withUnsafePointer(to: &addr) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) } }
    guard r == 0 else { throw ScreenError(.failed, "the helper is not listening on \(path)") }
    var tv = timeval(tv_sec: Int(timeout), tv_usec: 0)
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))
    var on: Int32 = 1
    setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
    var req = req
    if req["id"] == nil { req["id"] = "cli-\(getpid())" }
    let out = Wire.encode(req)
    _ = out.withUnsafeBytes { write(fd, $0.baseAddress, out.count) }
    var pending = Data(), buf = [UInt8](repeating: 0, count: 1 << 16)
    while true {
      let n = read(fd, &buf, buf.count)
      if n <= 0 { throw ScreenError(.timeout, "no reply from the helper") }
      pending.append(buf, count: n)
      while let nl = pending.firstIndex(of: 10) {
        let line = pending.subdata(in: pending.startIndex..<nl)
        pending.removeSubrange(pending.startIndex...nl)
        if let obj = (try? JSONSerialization.jsonObject(with: line)) as? JSON, obj["event"] == nil,
           "\(obj["id"] ?? "")" == "\(req["id"]!)" { return obj }
      }
    }
  }
}
