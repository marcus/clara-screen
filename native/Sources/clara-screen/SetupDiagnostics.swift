import AppKit
import ServiceManagement
import ScreenCore

let managedByLaunchd = ProcessInfo.processInfo.environment["XPC_SERVICE_NAME"] == label

protocol LoginService: Sendable {
  var status: SMAppService.Status { get }
  func register() throws
  func unregister() throws
}

private struct MainAppLoginService: LoginService {
  var status: SMAppService.Status { SMAppService.mainApp.status }
  func register() throws { try SMAppService.mainApp.register() }
  func unregister() throws { try SMAppService.mainApp.unregister() }
}

struct LoginItem: Sendable {
  let service: LoginService
  let bundle: URL
  let agent: AgentStatus

  var status: LoginStatus {
    // A leftover plist does not own a standalone process. The bundled CLI is optional.
    guard agent != .running else { return .managed }
    guard bundle.pathExtension == "app", !OnboardingState.needsMove(bundle.path) else { return .unavailable }
    switch service.status {
    case .enabled: return .enabled
    case .requiresApproval: return .requiresApproval
    // A fresh app can report notFound before its first registration.
    case .notRegistered, .notFound: return .disabled
    @unknown default: return .unavailable
    }
  }

  func setEnabled(_ enabled: Bool) throws {
    switch status {
    case .managed: throw ScreenError(.failed, "A LaunchAgent manages this app. Check its settings instead.")
    case .unavailable:
      throw ScreenError(.failed, OnboardingState.needsMove(bundle.path) ? OnboardingState.moveMessage : "Launch at Login requires the installed app.")
    case .enabled, .requiresApproval:
      if !enabled { try service.unregister() }
    case .disabled:
      guard enabled else { return }
      do { try service.register() }
      catch {
        // macOS can deny launch but keep the registration pending approval.
        let current = status
        if current != .requiresApproval && current != .enabled { throw error }
      }
    }
  }
}

enum SetupDiagnostics {
  static let bundle = Bundle.main.bundleURL
  static let launcher = bundle.appendingPathComponent("Contents/Resources/bin/clara-screen").path
  static let bundled = FileManager.default.isExecutableFile(atPath: launcher)
  private static let resolvedBundle = bundle.resolvingSymlinksInPath()

  static func initial(loginStatus: LoginStatus = loginStatus) -> OnboardingState {
    OnboardingState(command: bundled ? launcher : "clara-screen", launchAgent: agentStatus,
                    launchAtLogin: loginStatus, bundled: bundled, bundlePath: resolvedBundle.path)
  }

  static var agentStatus: AgentStatus {
    if managedByLaunchd { return .running }
    guard let job = try? NSDictionary(contentsOf: URL(fileURLWithPath: agentPlist), error: ()),
          job["Label"] as? String == label,
          let program = job["Program"] as? String ?? (job["ProgramArguments"] as? [String])?.first,
          URL(fileURLWithPath: program).standardizedFileURL == Bundle.main.executableURL?.standardizedFileURL
    else { return .notInstalled }
    return .inactive
  }

  static let loginItem = LoginItem(service: MainAppLoginService(), bundle: resolvedBundle, agent: agentStatus)

  static var loginStatus: LoginStatus { loginItem.status }

  static func setLogin(_ enabled: Bool, loginItem: LoginItem = loginItem) throws {
    try loginItem.setEnabled(enabled)
  }

  @MainActor static func showConflict() -> Never {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    let alert = NSAlert()
    alert.messageText = "Another copy of Clara Screen is running"
    alert.informativeText = "Use its menu bar icon to open Setup, or quit it before opening this copy. If a LaunchAgent starts it at login, stop that job first."
    app.activate(ignoringOtherApps: true)
    alert.runModal()
    exit(1)
  }

  /// Run in the helper, so macOS attributes the child to the app, not the terminal.
  /// CoreGraphics can cache the first answer until the process exits.
  static func sample(_ running: GrantWatch.Grants, into state: inout OnboardingState, remember: Bool = false) {
    guard let executable = Bundle.main.executablePath else { return }
    let fresh = probe(executable, ["preflight"]).flatMap { result -> GrantWatch.Grants? in
      guard let ax = result["ax"] as? Bool, let screen = result["screen"] as? Bool else { return nil }
      return (ax, screen)
    }
    let prefs = UserDefaults.standard
    let keys = ("SetupHadAccessibility", "SetupHadScreenRecording")
    let prior = (prefs.bool(forKey: keys.0), prefs.bool(forKey: keys.1))
    state.update(running: running, fresh: fresh, previouslyGranted: prior)
    guard remember else { return }
    if fresh?.ax == true && !prior.0 { prefs.set(true, forKey: keys.0) }
    if fresh?.screen == true && !prior.1 { prefs.set(true, forKey: keys.1) }
  }

  /// Only probe the bundled launcher. Never execute a PATH lookup from the trusted app.
  static func checkConnection(into state: inout OnboardingState) {
    let hello = try? Client.call(["op": "hello"], timeout: 2)
    state.helperConnected = hello?["pid"] as? Int == Int(getpid()) && hello?["protocol"] as? Int == protocolVersion
    guard bundled, !state.needsMove else { return }
    let tools = probe(launcher, ["tools"])?["tools"] as? [JSON]
    state.cli = tools?.contains(where: { $0["name"] as? String == "desktop_health" }) == true ? .ready : .unavailable
    let request: JSON = ["jsonrpc": "2.0", "id": 1, "method": "initialize",
                         "params": ["protocolVersion": "2025-06-18", "capabilities": JSON(),
                                    "clientInfo": ["name": "setup", "version": reportedVersion]]]
    let response = probe(launcher, ["mcp", "--profile", "readonly", "--caller", "setup"], input: Wire.encode(request))?["result"] as? JSON
    let server = response?["serverInfo"] as? JSON
    state.mcp = server?["name"] as? String == "clara-screen" ? .ready : .unavailable
  }

  static func report(watch: GrantWatch) -> JSON {
    var state = initial()
    sample(watch.read(), into: &state)
    checkConnection(into: &state)
    var json = (try? JSONSerialization.jsonObject(with: JSONEncoder().encode(state)) as? JSON) ?? [:]
    json["ready"] = state.ready
    if state.needsMove { json["message"] = OnboardingState.moveMessage }
    return json
  }

  static func request(headless: Bool) -> Never {
    if OnboardingState.needsMove(resolvedBundle.path) {
      emit(["ok": false, "ready": false, "needsMove": true, "error": OnboardingState.moveMessage])
      exit(1)
    }
    if let hello = try? Client.call(["op": "hello"], timeout: 2) {
      if bundle.pathExtension == "app", hello["bundle"] as? String != label {
        emit(["ok": false, "error": "Another Clara Screen installation owns the socket. Quit it before changing permissions."])
        exit(1)
      }
      do {
        let result = try Client.call(["op": headless ? "setup_status" : "setup"], timeout: 20)
        emit(result)
        exit(result["ok"] as? Bool == true && (!headless || result["ready"] as? Bool == true) ? 0 : 1)
      } catch { emit(["ok": false, "error": "\(error)"]); exit(1) }
    }
    if !headless, bundle.pathExtension == "app", openApp() {
      emit(["ok": true, "opening": true])
      exit(0)
    }
    emit(["ok": false, "ready": false, "helperConnected": false, "error": "Open Clara Screen.app first."])
    exit(1)
  }

  /// The request that opens the app, made and not started: for setup, or as the copy that takes over once the
  /// instance `pid` has quit. `open` hands its environment on to the app it opens, and this process may have
  /// been started by any program that runs `clara-screen setup`. So `open` is given a named environment
  /// (`ChildEnvironment`), and the app starts with that and nothing of whoever asked for it.
  static func opener(after pid: pid_t? = nil, bundle: URL = SetupDiagnostics.bundle) -> Process {
    ChildEnvironment.process("/usr/bin/open", pid.map { ["-n", bundle.path, "--args", "--resume-setup", String($0)] } ?? [bundle.path, "--args", "--show-setup"])
  }

  static func openApp(after pid: pid_t? = nil) -> Bool {
    let open = opener(after: pid)
    do { try open.run() } catch { return false }
    // A replacement waits for this instance to exit before binding the socket.
    if pid != nil { return true }
    open.waitUntilExit()
    return open.terminationStatus == 0
  }

  /// What the app's own programs answer: the helper's preflight and the bundled command line tool. Each runs
  /// in a named environment, so a variable this process was started with does not steer the runtime under the
  /// tool or reach the tool at all.
  private static func probe(_ path: String, _ arguments: [String], input: Data = Data()) -> JSON? {
    let process = ChildEnvironment.process(path, arguments), stdin = Pipe(), stdout = Pipe()
    process.standardInput = stdin
    process.standardOutput = stdout
    process.standardError = FileHandle.nullDevice
    do { try process.run() } catch { return nil }
    DispatchQueue.global().asyncAfter(deadline: .now() + 4) {
      if process.isRunning { process.terminate() }
    }
    try? stdin.fileHandleForWriting.write(contentsOf: input)
    try? stdin.fileHandleForWriting.close()
    let data = stdout.fileHandleForReading.readDataToEndOfFile()
    process.waitUntilExit()
    guard process.terminationStatus == 0 else { return nil }
    return try? JSONSerialization.jsonObject(with: data) as? JSON
  }
}
