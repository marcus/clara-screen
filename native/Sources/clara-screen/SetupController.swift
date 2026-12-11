import AppKit
import ScreenCore
import SwiftUI

/// The existing helper owns the menu, window and guide. No second server or
/// launch job, and no setup timers or permission prompts during normal service.
@MainActor
final class SetupController: NSObject, NSApplicationDelegate, NSWindowDelegate, ObservableObject {
  @Published private(set) var state = SetupDiagnostics.initial
  @Published private(set) var testing = false
  @Published private(set) var message: String?
  private let watch: GrantWatch
  private let showAtLaunch: Bool
  private var item: NSStatusItem?
  private var window: NSWindow?
  private var guide: NSPanel?
  private var timer: Timer?
  private var sampling = false
  private var lastSample = Date.distantPast
  private let resumeKey = "ReopenSetupAfterRestart"

  init(watch: GrantWatch, showAtLaunch: Bool) {
    self.watch = watch
    self.showAtLaunch = showAtLaunch
  }

  func applicationDidFinishLaunching(_ notification: Notification) {
    let status = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
    status.button?.image = NSImage(systemSymbolName: "cursorarrow.rays", accessibilityDescription: "Clara Screen")
    status.button?.toolTip = "Clara Screen"
    let menu = NSMenu()
    menu.addItem(withTitle: "Clara Screen Setup…", action: #selector(show), keyEquivalent: ",").target = self
    if !managedByLaunchd {
      menu.addItem(.separator())
      menu.addItem(withTitle: "Quit Clara Screen", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
    }
    status.menu = menu
    item = status
    if showAtLaunch || UserDefaults.standard.bool(forKey: resumeKey) {
      UserDefaults.standard.removeObject(forKey: resumeKey)
      show()
    }
  }

  func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
    show()
    return false
  }

  @objc func show() {
    guide?.close()
    if window == nil {
      let w = NSWindow(contentViewController: NSHostingController(rootView: SetupView(controller: self)))
      w.title = "Clara Screen Setup"
      w.styleMask = [.titled, .closable, .miniaturizable]
      w.isReleasedWhenClosed = false
      w.delegate = self
      w.center()
      window = w
    }
    window?.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)
    if timer == nil {
      timer = Timer.scheduledTimer(timeInterval: 0.3, target: self, selector: #selector(tick), userInfo: nil, repeats: true)
      refresh(test: true)
    }
  }

  func windowWillClose(_ notification: Notification) {
    if notification.object as? NSWindow === guide {
      guide = nil
    } else {
      timer?.invalidate()
      timer = nil
      guide?.close()
    }
  }

  @objc private func tick() {
    if let guide { followSettings(guide) }
    if !sampling && Date().timeIntervalSince(lastSample) > 2 && window?.isMiniaturized != true {
      refresh()
    }
  }

  func refresh(test: Bool = false) {
    guard !testing else { return }
    if sampling {
      if test { testing = true }
      return
    }
    testing = test
    sampling = true
    let previous = state, running = watch.read()
    DispatchQueue.global(qos: .userInitiated).async {
      var next = previous
      SetupDiagnostics.sample(running, into: &next, remember: true)
      if test { SetupDiagnostics.checkConnection(into: &next) }
      DispatchQueue.main.async { [next] in
        self.sampling = false
        self.lastSample = Date()
        if self.state != next { self.state = next }
        let pending = self.testing && !test
        self.testing = false
        if pending { self.refresh(test: true) }
      }
    }
  }

  func relaunch() {
    if managedByLaunchd {
      // KeepAlive restarts this job. Never launch a competing copy.
      UserDefaults.standard.set(true, forKey: resumeKey)
    } else if !SetupDiagnostics.openApp(after: getpid()) {
      message = "Couldn’t reopen Clara Screen. Quit from the menu bar and open the app again."
      show()
      return
    }
    NSApp.terminate(nil)
  }

  func openSettings(_ permission: SetupPermission) {
    guide?.close()
    message = nil
    guard NSWorkspace.shared.open(permission.settingsURL) else {
      message = "Open System Settings and choose Privacy & Security, then \(permission.title)."
      return
    }
    let panel = NSPanel(contentRect: .zero, styleMask: [.nonactivatingPanel, .titled, .closable],
                        backing: .buffered, defer: false)
    panel.title = "Clara Screen"
    panel.isReleasedWhenClosed = false
    panel.hidesOnDeactivate = false
    panel.level = .floating
    panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
    panel.delegate = self
    let content = NSHostingController(rootView: PermissionGuide(controller: self, permission: permission))
    panel.contentViewController = content
    panel.setContentSize(content.view.fittingSize)
    guide = panel
    followSettings(panel)
  }

  /// Adapted from Hex's permission_guide.m. Match the frontmost PID so the
  /// guide also follows localized Settings windows without needing AX first.
  private func followSettings(_ panel: NSPanel) {
    guard let front = NSWorkspace.shared.frontmostApplication,
          front.bundleIdentifier == "com.apple.systempreferences",
          let primary = NSScreen.screens.first,
          let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [JSON]
    else { panel.orderOut(nil); return }
    let frames = windows.compactMap { window -> CGRect? in
      guard window[kCGWindowOwnerPID as String] as? pid_t == front.processIdentifier,
            window[kCGWindowLayer as String] as? Int == 0,
            let bounds = window[kCGWindowBounds as String] as? NSDictionary,
            let frame = CGRect(dictionaryRepresentation: bounds), frame.width >= 300, frame.height >= 200
      else { return nil }
      return CGRect(x: frame.minX, y: primary.frame.maxY - frame.maxY, width: frame.width, height: frame.height)
    }
    guard let settings = frames.max(by: { $0.width * $0.height < $1.width * $1.height }) else {
      panel.orderOut(nil)
      return
    }
    func area(_ screen: NSScreen) -> CGFloat {
      let overlap = settings.intersection(screen.frame)
      return overlap.width * overlap.height
    }
    let screen = NSScreen.screens.max(by: { area($0) < area($1) }) ?? primary
    let origin = GuidePlacement.origin(settings: settings, visible: screen.visibleFrame, size: panel.frame.size)
    if origin != panel.frame.origin { panel.setFrameOrigin(origin) }
    if !panel.isVisible { panel.orderFrontRegardless() }
  }
}
