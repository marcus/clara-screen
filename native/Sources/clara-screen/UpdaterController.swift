import Combine
import Foundation
import ScreenCore
import Sparkle

@MainActor
final class UpdaterController: ObservableObject {
  let configuration: SparkleConfig
  private let controller: SPUStandardUpdaterController?
  private var observations = Set<AnyCancellable>()

  init() {
    let bundle = Bundle.main
    configuration = SparkleConfig.evaluate(
      bundlePath: bundle.bundlePath,
      feedURL: bundle.object(forInfoDictionaryKey: "SUFeedURL") as? String,
      publicKey: bundle.object(forInfoDictionaryKey: "SUPublicEDKey") as? String
    )
    guard configuration == .configured else {
      controller = nil
      return
    }
    let standard = SPUStandardUpdaterController(startingUpdater: true, updaterDelegate: nil, userDriverDelegate: nil)
    controller = standard
    // Sparkle owns persistence. Its own dialogs and scheduled checks can also
    // change these values while Settings is open.
    let updater = standard.updater
    func observe<Value>(_ key: KeyPath<SPUUpdater, Value>) {
      updater.publisher(for: key, options: [.new])
        .sink { [weak self] _ in self?.objectWillChange.send() }
        .store(in: &observations)
    }
    observe(\.canCheckForUpdates)
    observe(\.automaticallyChecksForUpdates)
    observe(\.automaticallyDownloadsUpdates)
    observe(\.allowsAutomaticUpdates)
    observe(\.lastUpdateCheckDate)
  }

  var disabledReason: String? {
    if case .unconfigured(let reason) = configuration { return reason }
    return nil
  }

  var canCheckForUpdates: Bool { controller?.updater.canCheckForUpdates ?? false }
  var allowsAutomaticUpdates: Bool { controller?.updater.allowsAutomaticUpdates ?? false }
  var lastUpdateCheckDate: Date? { controller?.updater.lastUpdateCheckDate }

  var automaticallyChecksForUpdates: Bool {
    get { controller?.updater.automaticallyChecksForUpdates ?? false }
    set { controller?.updater.automaticallyChecksForUpdates = newValue }
  }

  var automaticallyDownloadsUpdates: Bool {
    get { controller?.updater.automaticallyDownloadsUpdates ?? false }
    set { controller?.updater.automaticallyDownloadsUpdates = newValue }
  }

  func checkForUpdates() {
    guard canCheckForUpdates else { return }
    controller?.checkForUpdates(nil)
  }
}
