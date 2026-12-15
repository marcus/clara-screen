// The environment of a process the helper starts.
//
// A process is started with the environment of the one that starts it unless it is given another, and `open`
// hands its own on to the app it opens. The helper is started in several ways: by launchd, by a person, and by
// `clara-screen setup`, which any program can run, an agent's host among them. So what the helper has in its
// environment may be a host's: a token, a variable that steers a runtime (`NODE_OPTIONS` is read by the Node
// that runs the bundled command line tool), or a switch of the helper's own (`CLARA_SCREEN_NO_PROMPT`).
//
// So nothing the helper starts inherits. Each process is given a named environment (`named`): who the person
// is, where their temporary files go, and the system's own search path. Every value comes from macOS, from the
// account record and from the system's own configuration, and none from the helper's environment, so a value
// that a host set cannot ride along under a name that is let through.
//
// Every process the helper starts is made here (`process`), and a test holds that no other file makes one.
import Foundation

public enum ChildEnvironment {
  /// The person's account, as the account record has it.
  public struct Account: Equatable {
    public let name: String, home: String, shell: String
    public init(name: String, home: String, shell: String) { self.name = name; self.home = home; self.shell = shell }

    /// The account this process runs as, from the account database. `HOME`, `USER` and `SHELL` in the
    /// environment are not read: they say what whoever started the process wanted them to say.
    public static func current() -> Account? {
      guard let record = getpwuid(getuid()), let name = record.pointee.pw_name, let home = record.pointee.pw_dir,
            let shell = record.pointee.pw_shell else { return nil }
      return Account(name: String(cString: name), home: String(cString: home), shell: String(cString: shell))
    }
  }

  /// Where the system's own tools are. The helper names every program it starts by its full path, so this is
  /// for what those programs look up themselves.
  public static let path = "/usr/bin:/bin:/usr/sbin:/sbin"

  /// The person's own folder for temporary files, as macOS says it. `TMPDIR` in the environment is not read.
  public static func temporaryFolder() -> String? {
    var buffer = [CChar](repeating: 0, count: Int(PATH_MAX))
    let length = confstr(_CS_DARWIN_USER_TEMP_DIR, &buffer, buffer.count)
    guard length > 1, length <= buffer.count else { return nil }
    return String(cString: buffer)
  }

  /// What a process the helper starts is given, and all it is given. A part that macOS does not say is left
  /// out: nothing stands in for it from the helper's environment.
  public static func named(account: Account? = Account.current(), temporaryFolder: String? = ChildEnvironment.temporaryFolder()) -> [String: String] {
    var environment = ["PATH": path]
    if let account {
      environment["HOME"] = account.home
      environment["USER"] = account.name
      environment["LOGNAME"] = account.name
      environment["SHELL"] = account.shell
    }
    if let temporaryFolder { environment["TMPDIR"] = temporaryFolder }
    return environment
  }

  /// A process with a named environment, made and not started. Setting `environment` replaces the whole of what
  /// the process would have inherited.
  public static func process(_ path: String, _ arguments: [String], environment: [String: String] = named()) -> Process {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: path)
    process.arguments = arguments
    process.environment = environment
    return process
  }
}
