/// Grant queries (including Doctor's hello) only sample the system. The main-thread watcher
/// alone advances the announcement cursor and reconciles the stop-key tap on every tick.
public final class GrantWatch {
  public typealias Grants = (ax: Bool, screen: Bool)
  public let read: () -> Grants
  private var lastAnnounced: Grants

  public init(read: @escaping () -> Grants) {
    self.read = read
    lastAnnounced = read()
  }

  public func tick(tapRunning: Bool, startTap: () -> Void, announce: (Grants) -> Void) {
    let now = read()
    if now != lastAnnounced {
      lastAnnounced = now
      announce(now)
    }
    if now.ax && !tapRunning { startTap() }
  }
}
