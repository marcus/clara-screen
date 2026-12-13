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
    configuration = HelperBuild.current.updates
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
    switch configuration {
    case .localSource: "The local installer updates this build."
    case .standalone: "In-app updates are unavailable for a standalone executable."
    case .unconfigured(let reason): reason
    case .configured: nil
    }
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
