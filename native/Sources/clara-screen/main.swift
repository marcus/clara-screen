// Clara Screen: the menu app and the helper on the local socket.
//   clara-screen setup [--json]     open setup or run read-only diagnostics
//   clara-screen serve              run the helper (launchd does this; refuses to start a second copy)
//   clara-screen doctor [--json] [--no-restart] [--no-fix]
//   clara-screen call '{"op":"hello"}'   one request, reply on stdout
//   clara-screen events             print pushed events until interrupted
//   clara-screen version
import AppKit
import ScreenCore

#if PUBLIC_RELEASE
let reportedVersion = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? helperVersion
#else
let reportedVersion = helperVersion
#endif

signal(SIGPIPE, SIG_IGN)
setvbuf(stdout, nil, _IOLBF, 0)
let args = Array(CommandLine.arguments.dropFirst())
let flags = Set(args.filter { $0.hasPrefix("--") })

func emit(_ obj: Any) {
  let data = (try? JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys, .withoutEscapingSlashes])) ?? Data()
  print(String(decoding: data, as: UTF8.self))
}

switch args.first {
case "setup":
  SetupDiagnostics.request(headless: flags.contains("--json"))

case "launch-at-login":
  do {
    switch args.dropFirst().first {
    case "on": try SetupDiagnostics.setLogin(true)
    case "off": try SetupDiagnostics.setLogin(false)
    case "status", nil: break
    default: throw ScreenError(.badRequest, "Use launch-at-login on, off or status.")
    }
    emit(["ok": true, "launchAtLogin": SetupDiagnostics.loginStatus.rawValue])
  } catch {
    emit(["ok": false, "error": (error as? ScreenError)?.detail ?? error.localizedDescription])
    exit(1)
  }

case "preflight":
  emit(["ax": AXIsProcessTrusted(), "screen": CGPreflightScreenCaptureAccess()])

case "serve", nil, "--resume-setup", "--show-setup":
  let background = args.first == "serve"
  if !background && Bundle.main.bundleURL.pathExtension != "app" {
    print("usage: clara-screen setup [--json] | launch-at-login [status|on|off] | serve | doctor | call | events | version")
    exit(0)
  }
  if background && !managedByLaunchd && !flags.contains("--force") {
    FileHandle.standardError.write(Data("clara-screen serve runs under launchd (\(label)); use doctor or call from a shell\n".utf8))
    exit(64)
  }
  if args.first == "--resume-setup", let previous = args.last.flatMap(Int32.init), previous > 0 {
    for _ in 0..<100 {
      if kill(previous, 0) != 0 { break }
      usleep(50_000)
    }
  }
  if let hello = try? Client.call(["op": "hello"], timeout: 2) {
    if !background {
      if hello["bundle"] as? String != label, isatty(STDIN_FILENO) == 0 && isatty(STDOUT_FILENO) == 0 {
        MainActor.assumeIsolated { SetupDiagnostics.showConflict() }
      }
      SetupDiagnostics.request(headless: false)
    }
    log("another helper already answers on \(socketPath); exiting")
    exit(0)
  }
  let app = NSApplication.shared
  app.setActivationPolicy(.accessory)
  let helper = Helper()
  do { try helper.start() } catch { log("cannot start: \(error)"); exit(1) }
  // The socket file goes with the helper on every exit path: a normal exit, launchd's SIGTERM, or ^C.
  atexit { Server.removeSocket() }
  var signalSources: [DispatchSourceSignal] = []
  for sig in [SIGTERM, SIGINT] {
    signal(sig, SIG_IGN)
    let src = DispatchSource.makeSignalSource(signal: sig, queue: .main)
    src.setEventHandler { log("signal \(sig); exiting"); Server.removeSocket(); exit(0) }
    src.resume()
    signalSources.append(src)
  }
  let setup = MainActor.assumeIsolated {
    SetupController(watch: helper.grantWatch, checkAtLaunch: !background,
                    explicitSetup: args.first == "--resume-setup" || args.first == "--show-setup")
  }
  app.delegate = setup
  withExtendedLifetime((helper, signalSources, setup)) { app.run() }

case "doctor":
  #if PUBLIC_RELEASE
  SetupDiagnostics.request(headless: true)
  #else
  let r = Doctor.run(restart: !flags.contains("--no-restart"), fix: !flags.contains("--no-fix"))
  if flags.contains("--json") { emit(r) } else { Doctor.print(r) }
  exit(r["ok"] as? Bool == true ? 0 : 1)
  #endif
case "call":
  let text = args.dropFirst().first { !$0.hasPrefix("--") } ?? String(decoding: FileHandle.standardInput.readDataToEndOfFile(), as: UTF8.self)
  guard let obj = (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? JSON else {
    FileHandle.standardError.write(Data("call takes one JSON request object\n".utf8)); exit(64)
  }
  do {
    let r = try Client.call(obj, timeout: 120)
    emit(r)
    exit(r["ok"] as? Bool == true ? 0 : 1)
  } catch { emit(["ok": false, "error": "\(error)"]); exit(1) }

case "events":
  let fd = socket(AF_UNIX, SOCK_STREAM, 0)
  var addr = sockaddr_un(); addr.sun_family = sa_family_t(AF_UNIX)
  let bytes = Array(socketPath.utf8CString)
  withUnsafeMutableBytes(of: &addr.sun_path) { p in bytes.withUnsafeBytes { p.copyMemory(from: $0) } }
  guard withUnsafePointer(to: &addr, { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) } }) == 0 else {
    FileHandle.standardError.write(Data("the helper is not listening\n".utf8)); exit(1)
  }
  var buf = [UInt8](repeating: 0, count: 4096)
  while true {
    let n = read(fd, &buf, buf.count)
    if n <= 0 { exit(0) }
    FileHandle.standardOutput.write(Data(buf[0..<n]))
  }

case "version":
  print("clara-screen \(reportedVersion) (protocol \(protocolVersion))")

default:
  print("usage: clara-screen setup [--json] | launch-at-login [status|on|off] | serve | doctor [--json] [--no-restart] [--no-fix] | call '<json>' | events | version")
  exit(args.isEmpty ? 0 : 64)
}
