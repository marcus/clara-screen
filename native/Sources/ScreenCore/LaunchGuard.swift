// Whether an app may be started for an agent now. Core starts apps itself, through Launch Services, so the helper
// starts nothing here: core asks it right before a start that is not to come forward (no `activate`), and the
// answer is the refusal when that start may not go ahead.
//
// An app that starts can come in front of the app the person is in, whatever it was asked. The launch watch is
// there for that (`Runner.watchLaunch`): it sees the app come forward and gives the front back. While an agent
// holds the foreground that watch stands down, since what comes forward under a hold is taken for the holder's own
// doing. So under a hold nothing would see a started app take the front, and the keys of the agent that works
// there would go to it. A start is refused then, for a browser that is to show a page and for any other app
// alike, with the fields a new window's refusal under a hold has (`BrowserOpener.foregroundHeld`): `not_leased`
// with `reason: foreground_held` and the holder, which core says as `busy`. The agent that holds the foreground
// itself is refused too: it asks for the front on purpose, with `activate`.
//
// A browser that is started for a page is asked for a window next, and a Chromium-family browser is asked for none
// while the person is using the Mac (`BrowserOpener.inTheWay`). Such a browser is not started for a page then
// either: the refusal its window would get is given before anything is started, so that it is true of the start.
//
// An app that runs already is not started, and nothing here holds it back.
import Foundation

public enum LaunchGuard {
  /// The refusal of a start without `activate`, or nil when it may go ahead.
  /// - Parameters:
  ///   - app: the app's name as the refusal says it. Free text from the caller's client: it is data there.
  ///   - agent: the id of the agent the app is started for.
  ///   - running: whether the app runs already.
  ///   - page: whether it is started to show a page, as a browser is.
  ///   - family: the browser's family, when it is one a page can be opened in.
  ///   - holder: the agent that holds the foreground, if one does.
  ///   - userActive: whether the person has used the Mac in the last few seconds.
  public static func refusal(app: String, agent: String, running: Bool, page: Bool = false, family: BrowserFamily? = nil,
                             holder: Agent?, userActive: Bool) -> ScreenError? {
    guard !running else { return nil }
    if let holder { return held(app: app, by: holder, own: holder.id == agent, page: page) }
    if page, family == .chromium, userActive {
      // The words a new window in that browser is refused with then. They name the app and nothing else of it.
      return BrowserOpener.userActive(BrowserOpener.Target(pid: 0, bundle: "", name: app, family: .chromium), everyApp: true)
    }
    return nil
  }

  /// Nothing was started and nothing was sent: an agent holds the foreground. `own`: the agent the app was to be
  /// started for is the one that holds it, so the same call is refused again while it does. The holder's name is
  /// data from its client.
  static func held(app: String, by holder: Agent, own: Bool, page: Bool) -> ScreenError {
    let who = own ? "This caller holds the foreground" : "\"\(holder.shownName)\" holds the foreground"
    let free = "try again once the foreground is released"
    let on = own ? "open \(page ? "the page" : "it") with activate to bring \(app) forward on purpose, or \(free)" : free
    return ScreenError(.notLeased, "\(who), and \(app) is not running: an app that starts can come in front and take the keyboard, and nothing watches for that while the foreground is held. Nothing was started and nothing was sent: \(on)",
                       retryable: !own, extra: ["reason": "foreground_held", "app": app, "held_by": Agent.shown(holder.id), "held_by_name": holder.shownName])
  }
}
