import XCTest
@testable import ScreenCore

/// What a process the helper starts is given: a named environment, with every value from macOS and none from
/// the helper's own environment.
final class ChildEnvironmentTests: XCTestCase {
  let account = ChildEnvironment.Account(name: "ferry", home: "/tmp/ferry-home", shell: "/bin/zsh")
  /// A variable of this process as it is now, read from the environment itself.
  func carries(_ name: String) -> String? { getenv(name).map { String(cString: $0) } }

  func testNamedEnvironmentIsTheAccountTheTemporaryFolderAndTheSystemPathAndNothingElse() {
    XCTAssertEqual(ChildEnvironment.named(account: account, temporaryFolder: "/tmp/ferry-tmp/"), [
      "PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "HOME": "/tmp/ferry-home", "USER": "ferry", "LOGNAME": "ferry", "SHELL": "/bin/zsh",
      "TMPDIR": "/tmp/ferry-tmp/",
    ])
    // A part that macOS does not say is left out: nothing stands in for it.
    XCTAssertEqual(ChildEnvironment.named(account: nil, temporaryFolder: nil), ["PATH": "/usr/bin:/bin:/usr/sbin:/sbin"])
    XCTAssertEqual(Set(ChildEnvironment.named(account: account, temporaryFolder: nil).keys), ["PATH", "HOME", "USER", "LOGNAME", "SHELL"])
  }

  func testNoValueIsTakenFromThisProcessesEnvironment() throws {
    // What a host that started the helper could have set: who the person is, where temporary files go, and the
    // search path, each to a value of its own.
    let planted = ["HOME": "/tmp/ferry-planted-home", "USER": "planted", "LOGNAME": "planted", "SHELL": "/tmp/ferry-planted-shell",
                   "TMPDIR": "/tmp/ferry-planted-tmp/", "PATH": "/tmp/ferry-planted-bin"]
    let before = planted.keys.map { ($0, carries($0)) }
    for (name, value) in planted { setenv(name, value, 1) }
    defer { for (name, value) in before { if let value { setenv(name, value, 1) } else { unsetenv(name) } } }
    let named = ChildEnvironment.named()
    for (name, value) in planted { XCTAssertNotEqual(named[name], value, name) }
    XCTAssertEqual(named["PATH"], ChildEnvironment.path)
    // The account is the one this process runs as, by the account record.
    let record = try XCTUnwrap(ChildEnvironment.Account.current())
    XCTAssertEqual([named["HOME"], named["USER"], named["LOGNAME"], named["SHELL"]], [record.home, record.name, record.name, record.shell])
    XCTAssertTrue(record.home.hasPrefix("/"), record.home)
    XCTAssertFalse(record.name.isEmpty)
    // The temporary folder is the person's own, as macOS says it: a folder that is there.
    let folder = try XCTUnwrap(ChildEnvironment.temporaryFolder())
    var isFolder: ObjCBool = false
    XCTAssertTrue(FileManager.default.fileExists(atPath: folder, isDirectory: &isFolder) && isFolder.boolValue, folder)
    XCTAssertEqual(named["TMPDIR"], folder)
  }

  func testProcessThatIsStartedSeesTheNamedEnvironmentAndNothingThisProcessCarries() throws {
    // A token, a switch of the helper's own and a variable that steers a runtime, as a host might carry them.
    let carried = ["FERRY_TIMETABLE_API_TOKEN": "not-a-real-token", "CLARA_SCREEN_NO_PROMPT": "1", "NODE_OPTIONS": "--require /tmp/ferry-planted.js"]
    for (name, value) in carried { setenv(name, value, 1) }
    defer { for name in carried.keys { unsetenv(name) } }
    XCTAssertEqual(carries("FERRY_TIMETABLE_API_TOKEN"), "not-a-real-token", "this process does carry it")

    /// What a child sees: `env` prints its environment, a variable to a line.
    func seen(_ process: Process) throws -> [String: String] {
      let out = Pipe()
      process.standardOutput = out
      process.standardError = FileHandle.nullDevice
      try process.run()
      let data = out.fileHandleForReading.readDataToEndOfFile()
      process.waitUntilExit()
      XCTAssertEqual(process.terminationStatus, 0)
      var found: [String: String] = [:]
      for line in String(decoding: data, as: UTF8.self).split(separator: "\n") {
        guard let equals = line.firstIndex(of: "=") else { continue }
        found[String(line[..<equals])] = String(line[line.index(after: equals)...])
      }
      return found
    }
    let named = ChildEnvironment.named(account: account, temporaryFolder: "/tmp/ferry-tmp/")
    let child = try seen(ChildEnvironment.process("/usr/bin/env", [], environment: named))
    XCTAssertEqual(child, named, "exactly what was named: nothing more, nothing less")
    // As the helper starts its own: the default is the named environment of this account.
    let own = ChildEnvironment.process("/usr/bin/env", [])
    XCTAssertEqual(own.environment, ChildEnvironment.named())
    let plain = try seen(own)
    XCTAssertEqual(Set(plain.keys), Set(ChildEnvironment.named().keys))
    for name in carried.keys { XCTAssertNil(plain[name], name) }
    // And a process that is given none inherits, which is why none is made that way.
    let inherits = Process()
    inherits.executableURL = URL(fileURLWithPath: "/usr/bin/env")
    XCTAssertEqual(try seen(inherits)["FERRY_TIMETABLE_API_TOKEN"], "not-a-real-token")
  }
}
