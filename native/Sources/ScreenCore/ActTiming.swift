// Where one act's time went: the stages of `Runner.run`, marked on a clock that only moves forward and reported in
// whole milliseconds as `timing` on the act's reply. It holds a clock and nothing else, so a mark makes no call to
// the app and waits for nothing.
import Foundation

/// The stage times of one act. `mark` ends a stage and `json` is what the reply carries: the six stages and their
/// sum, `total`. Every stage is always there, and one with nothing to do reads 0. A mark is kept as whole
/// milliseconds since the act began and a stage is the difference of two marks, so the stages add up to `total`
/// exactly, whatever the rounding.
public struct ActTiming {
  public enum Stage: String, CaseIterable {
    /// From the first check to the moment the cursor is about to move: the window, the lease, the target, the method,
    /// and the wait for a browser's page where the app had stopped giving it to accessibility.
    case checks
    /// The agent's cursor shown and its travel to the point. Where it does not travel, the showing alone.
    case glide
    /// What is read before input, to compare afterwards: the element's state, the keyboard focus, the app's windows.
    case baselines
    /// From there to the last input sent: the window brought forward for a foreground act, the keyboard brought to
    /// a field, the picture taken just before a pointer event, and the press, the write or the events themselves.
    /// Where an act tries several ways (a click in a web page, a value written to a field), the looks between them.
    case input
    /// The pause before the effect is read, as it was slept. For an act on the menu bar, the front handed back during
    /// it where the act took it.
    case settle
    /// From the end of that pause to the reply: the effect read, the later looks at a picture that reads the same,
    /// the submit of a confirm, and the front handed back where a background act took it.
    case evidence
  }

  private let clock: () -> TimeInterval
  private let start: TimeInterval
  private var waited: TimeInterval = 0
  private var ends: [Stage: Int] = [:]

  /// `clock` is in seconds and only moves forward. The act begins now.
  public init(clock: @escaping () -> TimeInterval) {
    self.clock = clock
    start = clock()
  }

  /// Runs `body` off the clock: the wait for this act's turn behind another act in the same app. That time is the
  /// other act's work, so it is in no stage and not in `total`.
  public mutating func waiting(_ body: () -> Void) {
    let from = clock()
    body()
    waited += clock() - from
  }

  /// Ends `stage` now.
  public mutating func mark(_ stage: Stage) {
    ends[stage] = Int(((clock() - start - waited) * 1000).rounded())
  }

  /// The six stages in whole milliseconds and `total`, their sum. A stage that was never marked reads 0.
  public var json: JSON {
    var out: JSON = [:]
    var last = 0
    for stage in Stage.allCases {
      let end = max(last, ends[stage] ?? last)
      out[stage.rawValue] = end - last
      last = end
    }
    out["total"] = last
    return out
  }
}
