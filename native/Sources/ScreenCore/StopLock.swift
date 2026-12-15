import Foundation

/// A lock that the stop key, or the person's Stop on an agent, takes: the live pointer's, the foreground holds' and
/// the lease table's.
///
/// Both stops are handled on the main thread, and neither waits with a time limit: a stop that gave up on a lock
/// could leave a button down with nobody to let it go. So a stop must never have to wait long, and never for a
/// thread that is itself waiting for the main thread, which would be for ever. What is done under these locks is
/// work in memory, events posted and a question to the window server. Every call that the platform makes on the
/// main thread (which app is in front, which has the keyboard, an app asked forward, the agent's cursor, a
/// question to the person) is made with none of them held.
///
/// A thread knows whether it holds one (`heldHere`). The tests' stand-in for the platform refuses a call of that
/// kind from a thread that does, so a change that makes one under these locks fails the suite.
public final class StopLock: @unchecked Sendable {
  private let inner: NSLocking
  /// `recursive`: the thread that holds it may take it again.
  public init(recursive: Bool = false) {
    if recursive { inner = NSRecursiveLock() } else { inner = NSLock() }
  }
  public func lock() { inner.lock(); Self.held += 1 }
  public func unlock() { Self.held -= 1; inner.unlock() }
  public func withLock<R>(_ body: () throws -> R) rethrows -> R {
    lock(); defer { unlock() }
    return try body()
  }

  /// Whether the calling thread holds a lock that a stop takes.
  public static var heldHere: Bool { held > 0 }
  // How many the calling thread holds, kept with the thread: no lock of its own, and nothing allocated.
  private static let slot: pthread_key_t = { var key = pthread_key_t(); _ = pthread_key_create(&key, nil); return key }()
  private static var held: Int {
    get { Int(bitPattern: pthread_getspecific(slot)) }
    set { _ = pthread_setspecific(slot, UnsafeRawPointer(bitPattern: newValue)) }
  }
}
