/** Starting, finding and quitting apps through Launch Services, and the environment the commands that do so run with. */
import { execFile, execFileSync } from 'node:child_process'
import { readdir, stat } from 'node:fs/promises'
import { homedir, userInfo } from 'node:os'
import { join } from 'node:path'
import { ScreenRefusal } from '../types.ts'
import { isObject } from './session-support.ts'
import type { AppLauncher } from './session-types.ts'

/** How a command went: whether it ended well, what it printed, and whether it was stopped for taking too long. */
export interface Ran { ok: boolean; stdout: string; stderr: string; timedOut?: true }
export type Run = (file: string, args: string[]) => Promise<Ran>
/** The system's own path: what launchd gives an app a person starts. */
const SYSTEM_PATH = '/usr/bin:/bin:/usr/sbin:/sbin'
/**
 * How text is written. These are the one thing the launcher's commands and the apps they start are given from the
 * host's variables, and only a value that is what its variable holds: the name of a locale, or the three numbers
 * of the person's text encoding. Anything else in one of them is left out, so no other text of the host's rides
 * along under a locale's name.
 */
const LOCALE = ['LANG', 'LC_ALL', 'LC_COLLATE', 'LC_CTYPE', 'LC_MESSAGES', 'LC_MONETARY', 'LC_NUMERIC', 'LC_TIME']
/**
 * A locale's name: `C` or `POSIX`, or a language with a script and a territory or without, then a codeset and a
 * modifier or neither. Or `UTF-8` alone, which macOS has as a locale of its own for the kind of characters.
 */
const LOCALE_NAME = /^(?:UTF-8|(?:C|POSIX|[a-z]{2,3}(?:_[A-Za-z0-9]{2,8}){0,2})(?:\.[A-Za-z0-9-]{1,16})?(?:@[A-Za-z0-9]{1,16})?)$/
/** The person's text encoding, as the login session gives it to every process: the user id and two numbers. */
const TEXT_ENCODING = /^0x[0-9A-Fa-f]{1,8}(?::(?:0x)?[0-9A-Fa-f]{1,8}){1,2}$/
/**
 * The temporary folder macOS keeps for the person, asked of the system once and never read from the host's
 * `TMPDIR`: a host can have any folder there, one of its own or another account's. Undefined where there is none
 * to ask for or the question got no answer: the commands then run without one, and what they start asks macOS.
 */
let personTemporary: string | undefined | null = null
function temporaryFolder(): string | undefined {
  if (personTemporary !== null) return personTemporary
  personTemporary = undefined
  if (process.platform !== 'darwin') return undefined
  try {
    const said = execFileSync('/usr/bin/getconf', ['DARWIN_USER_TEMP_DIR'], { encoding: 'utf8', timeout: 2_000, env: { PATH: SYSTEM_PATH }, stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    if (said.startsWith('/') && !said.includes('\n')) personTemporary = said
  } catch { /* no answer: no folder is named */ }
  return personTemporary
}
/**
 * The environment the launcher's commands run in. A command that is run with no environment named gets the host's
 * whole one, and an app that `open` starts is handed the environment `open` was run with (its manual: "Opened
 * applications inherit environment variables just as if you had launched the application directly through its full
 * path"). So an app that is started for an agent would carry what the host carries: its settings, the variables of
 * whatever started the host, any token or key among them, and variables that change how an app runs, such as
 * `NODE_OPTIONS`. The commands get what a person's own launch gives an app instead: who the person is and where
 * their home is, from the account record and not from the host's variables, the system's own path, and the
 * temporary folder macOS keeps for the person, asked of macOS. From the host's variables come the names of the
 * locales it runs in and nothing else (`LOCALE`).
 *
 * It is what the session's own launcher gives every command (`commandRunner`). A host that hands the session a
 * launcher of its own (`SessionOptions.launcher`) runs its own commands, and gives them this, or its apps start
 * with everything the host carries.
 */
export function launchEnvironment(host: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = { PATH: SYSTEM_PATH }
  try {
    const user = userInfo()
    env.HOME = user.homedir
    env.USER = user.username
    env.LOGNAME = user.username
    if (user.shell) env.SHELL = user.shell
  } catch { /* no account record to read: the commands run without these */ }
  const temporary = temporaryFolder()
  if (temporary) env.TMPDIR = temporary
  for (const name of LOCALE) {
    const value = host[name]
    if (value && LOCALE_NAME.test(value)) env[name] = value
  }
  const encoding = host.__CF_USER_TEXT_ENCODING
  if (encoding && TEXT_ENCODING.test(encoding)) env.__CF_USER_TEXT_ENCODING = encoding
  return env
}
/**
 * Runs commands with no shell, so an app name is one argument whatever is in it, and with none of the host's
 * environment (`launchEnvironment`). A command that cannot be started at all is an answer too.
 */
export const commandRunner = (timeoutMs = 15_000): Run => (file, args) => new Promise(resolve => {
  try {
    execFile(file, args, { timeout: timeoutMs, env: launchEnvironment() }, (error, stdout, stderr) => resolve({
      ok: !error, stdout: String(stdout), stderr: String(stderr).trim() || (error?.message ?? ''),
      // Stopped at the time limit: killed, with no exit code of its own. Output past the buffer is killed too, and says why.
      ...(error?.killed && error.code == null ? { timedOut: true as const } : {}),
    }))
  } catch (error) { resolve({ ok: false, stdout: '', stderr: error instanceof Error ? error.message : String(error) }) }
})
/**
 * Finds an app for `macLauncher`. It always answers in JSON: `{"path","bundle"}` for an app, with an empty `bundle`
 * for one that has no bundle id, `{"path","unreadable"}` for one whose Info.plist is there and could not be read,
 * and `{}` for no app, so that an answer that is missing or is something else is known to be a lookup that failed.
 * It runs in `osascript -l JavaScript` and asks NSWorkspace directly. No Apple event goes to any app, so there is
 * nothing to draw and nothing to consent to, and an unknown name is answered at once. AppleScript's
 * `id of application "<name>"` answered one with a Choose Application panel on the person's screen, and waited.
 *
 * A value that starts with a slash is the path of a bundle. One with a slash elsewhere is a relative path, and is
 * no app: it would be read from whatever folder this process runs in. Anything else is a name, found by
 * `fullPathForApplication:` as `open -a` finds it (any letter case, with or without `.app`), then a bundle id, then
 * a running app by the name or bundle id its windows are listed under: Launch Services does not file every app that
 * runs, and some run under a name their bundle is not filed under. Only an application bundle counts, so a folder
 * or a framework is no app, and the id is the bundle's own, read at its real path.
 */
const FIND_APP = `ObjC.import('AppKit')
function run(argv) {
  const app = argv[0], ws = $.NSWorkspace.sharedWorkspace
  const text = value => value.isNil() ? '' : ObjC.unwrap(value)
  const same = value => text(value).toLowerCase() === app.toLowerCase()
  if (!app.trim() || (app.includes('/') && !app.startsWith('/'))) return '{}'
  let path = app.startsWith('/') ? app : text(ws.fullPathForApplication(app))
  if (!path) { const url = ws.URLForApplicationWithBundleIdentifier(app); if (!url.isNil()) path = text(url.path) }
  if (!path) for (const running of ObjC.unwrap(ws.runningApplications)) {
    if ((same(running.localizedName) || same(running.bundleIdentifier)) && !running.bundleURL.isNil()) { path = text(running.bundleURL.path); break }
  }
  if (!path) return '{}'
  const url = $.NSURL.fileURLWithPath(path).URLByResolvingSymlinksInPath, isApp = Ref()
  if (!url.getResourceValueForKeyError(isApp, $.NSURLIsApplicationKey, null) || !ObjC.unwrap(isApp[0])) return '{}'
  const bundle = $.NSBundle.bundleWithURL(url), id = bundle.isNil() ? '' : text(bundle.bundleIdentifier)
  // No id read is "this app has none" only when the file that holds it was read, or is not there to read.
  if (!id) for (const inside of ['Contents/Info.plist', 'Info.plist']) {
    const file = url.URLByAppendingPathComponent(inside), error = $()
    if (!$.NSData.dataWithContentsOfURLOptionsError(file, 0, error).isNil()) break
    if (error.code !== $.NSFileReadNoSuchFileError) return JSON.stringify({ path: text(url.path), unreadable: text(file.path) })
  }
  return JSON.stringify({ path: text(url.path), bundle: id })
}`
interface FoundApp { bundle: string; path: string }
/** A lookup that could not be made. That is not an app that is not there, and it is never said as one. */
const lookupFailed = (app: string, why: string, retryable: boolean): ScreenRefusal =>
  new ScreenRefusal('unavailable', `could not look up ${app}: ${why}`, { retryable, detail: { reason: 'lookup_failed' } })
/** The app, undefined for none, or the refusal for a lookup that failed and for an app that has no bundle id. */
async function findApp(exec: Run, app: string): Promise<FoundApp | undefined> {
  // After `--` the app is an argument of the script, never an option of osascript.
  const r = await exec('/usr/bin/osascript', ['-l', 'JavaScript', '-e', FIND_APP, '--', app])
  if (r.timedOut) throw lookupFailed(app, 'the lookup did not answer in time', true)
  if (!r.ok) throw lookupFailed(app, r.stderr.split('\n')[0]!.slice(0, 200) || 'the lookup could not be run', false)
  let found: unknown
  try { found = JSON.parse(r.stdout) } catch { /* not an answer: said below */ }
  if (!isObject(found)) throw lookupFailed(app, 'the lookup gave no answer', false)
  if (typeof found.path !== 'string') return undefined
  // The app may well have a bundle id: the file it is written in could not be read. That is not a fact about the app.
  if (typeof found.unreadable === 'string') throw lookupFailed(app, `${found.unreadable} could not be read, so the app's bundle id is not known`, false)
  // Windows, policy and quitting all go by the bundle id, so an app without one cannot be told from the others.
  if (typeof found.bundle !== 'string' || !found.bundle) throw new ScreenRefusal('unavailable', `${found.path} is an app with no bundle id, so it cannot be opened or quit here`, { detail: { reason: 'no_bundle_id' } })
  return { bundle: found.bundle, path: found.path }
}
/**
 * Whether an app runs, for `macLauncher`: `{"running":true}` or `{"running":false}`, from the list of running apps
 * by bundle id. Like the lookup it runs in `osascript -l JavaScript`, sends no Apple event to any app and resolves
 * no app, so a bundle id that nothing is filed under is answered as not running, and an answer that is missing or
 * is something else is known to be a check that failed.
 */
const IS_RUNNING = `ObjC.import('AppKit')
function run(argv) {
  const running = ObjC.unwrap($.NSRunningApplication.runningApplicationsWithBundleIdentifier(argv[0]))
  return JSON.stringify({ running: running.length > 0 })
}`
/** Whether the app runs, or the refusal for a check that failed: that is not an app that is not running, and is never said as one. */
async function appRuns(exec: Run, bundle: string): Promise<boolean> {
  const failed = (why: string, retryable: boolean): ScreenRefusal =>
    new ScreenRefusal('unavailable', `could not tell whether ${bundle} is running: ${why}`, { retryable, detail: { reason: 'lookup_failed' } })
  const r = await exec('/usr/bin/osascript', ['-l', 'JavaScript', '-e', IS_RUNNING, '--', bundle])
  if (r.timedOut) throw failed('the check did not answer in time', true)
  if (!r.ok) throw failed(r.stderr.split('\n')[0]!.slice(0, 200) || 'the check could not be run', false)
  let answer: unknown
  try { answer = JSON.parse(r.stdout) } catch { /* not an answer: said below */ }
  if (!isObject(answer) || typeof answer.running !== 'boolean') throw failed('the check gave no answer', false)
  return answer.running
}
/**
 * Whether the screen is locked, for `macLauncher`: `{"locked":true}` or `{"locked":false}`, and `{}` where macOS
 * has no session for this process to read. Like the lookup it runs in `osascript -l JavaScript`, sends no Apple
 * event to any app and draws nothing, so there is nothing to consent to. It takes no argument. It asks what the
 * helper asks when it starts: the session macOS keeps for the person at the screen, for the flag that is set while
 * the screen is locked and for whether this session is the one at the screen, which it is not while another person
 * is switched in. It asks whether the main display is asleep as well, which the helper hears of as it happens.
 *
 * That session is a dictionary, and it holds more than the two: the person's user id and short name are among the
 * keys its header lists. All of it stays in that process. The script reads the two by their names, and one line
 * with the one word leaves. A session that does not say whether it is the one at the screen is no session to read:
 * a screen that cannot be seen is not taken to be unlocked.
 */
const SCREEN_LOCKED = `ObjC.import('CoreGraphics')
function run() {
  const found = $.CGSessionCopyCurrentDictionary(), session = found ? ObjC.castRefToObject(found) : undefined
  if (!session || session.isNil()) return '{}'
  const says = key => { const value = session.objectForKey(key); return value.isNil() ? undefined : !!ObjC.unwrap(value) }
  const atScreen = says('kCGSSessionOnConsoleKey')
  if (atScreen === undefined) return '{}'
  return JSON.stringify({ locked: !atScreen || says('CGSSessionScreenIsLocked') === true || !!$.CGDisplayIsAsleep($.CGMainDisplayID()) })
}`
/** A check of the screen that could not be made. That is not a screen that is unlocked, and it is never said as one. */
const lockUnknown = (why: string, retryable: boolean): ScreenRefusal =>
  new ScreenRefusal('unavailable', `could not tell whether the screen is locked: ${why}`, { retryable, detail: { reason: 'lock_unknown' } })
/**
 * Whether the screen is locked, or the refusal for a check that failed. The one line the check wrote is compared
 * with the three it can be, and nothing else it wrote is read or passed on, on either stream: any other output is
 * a check that gave no answer.
 */
async function screenIsLocked(exec: Run): Promise<boolean> {
  const r = await exec('/usr/bin/osascript', ['-l', 'JavaScript', '-e', SCREEN_LOCKED])
  if (r.timedOut) throw lockUnknown('the check did not answer in time', true)
  if (!r.ok) throw lockUnknown('the check could not be run', false)
  const said = r.stdout.trim()
  if (said === '{"locked":true}') return true
  if (said === '{"locked":false}') return false
  throw lockUnknown(said === '{}' ? 'macOS has no session at the screen for this process to read' : 'the check gave no answer', false)
}
/**
 * Where the apps a person opens by name are installed, each read with the folders inside it (Utilities): what
 * `installed` lists, for the names a refusal suggests. CoreServices holds over a hundred agents nobody opens by
 * name, so only its own Applications folder and the Finder are taken from it. Launch Services itself finds an app
 * wherever it is.
 */
const APP_FOLDERS = ['/Applications', '/System/Applications', join(homedir(), 'Applications')]
const CORE_SERVICES = '/System/Library/CoreServices'

/**
 * Launch Services on this Mac, over a way to run a command (a test hands in its own, to see a lookup fail). Looking
 * an app up does not start it, and nothing here puts a window up or waits for a person.
 */
export function createMacLauncher(exec: Run = commandRunner()): AppLauncher {
  /** What the last lookup found, for the launch that follows it. */
  let lastFound: { app: string; found: FoundApp } | undefined
  return {
    async bundleOf(app) {
      lastFound = undefined
      const found = await findApp(exec, app)
      lastFound = found && { app, found }
      return found?.bundle
    },
    async launch(app, options) {
      // By the path of the bundle the lookup found: the copy policy decided on is the copy that starts, a bundle id
      // starts as a name does, and `open` is never left to find an app by itself.
      const found = lastFound?.app === app ? lastFound.found : await findApp(exec, app)
      lastFound = undefined
      if (!found) throw new ScreenRefusal('unavailable', `could not open ${app}: there is no such app on this Mac`, { detail: { reason: 'no_such_app' } })
      const r = await exec('/usr/bin/open', [...(options.activate ? [] : ['-g']), '-a', found.path])
      if (!r.ok) throw new ScreenRefusal('unavailable', `could not open ${app}: ${r.stderr}`, { detail: { reason: 'launch_failed' } })
    },
    async quit(bundle) {
      // Not waiting for the app's answer: one that stops to ask about unsaved changes would hold this until it timed out.
      // After `--` the bundle id is the script's one argument, never an option of osascript, as for the lookups.
      const r = await exec('/usr/bin/osascript', ['-e', 'on run argv', '-e', 'ignoring application responses', '-e', 'tell application id (item 1 of argv) to quit', '-e', 'end ignoring', '-e', 'end run', '--', bundle])
      if (!r.ok) throw new ScreenRefusal('unavailable', `could not quit ${bundle}: ${r.stderr}`, { detail: { reason: 'quit_failed' } })
    },
    isRunning: bundle => appRuns(exec, bundle),
    locked: () => screenIsLocked(exec),
    async installed() {
      const names = new Set<string>()
      const list = async (folder: string, inside: boolean): Promise<void> => {
        for (const entry of await readdir(folder, { withFileTypes: true }).catch(() => [])) {
          if (/\.app$/i.test(entry.name)) names.add(entry.name.slice(0, -4))
          else if (inside && entry.isDirectory()) await list(join(folder, entry.name), false)
        }
      }
      await Promise.all([...APP_FOLDERS.map(folder => list(folder, true)), list(join(CORE_SERVICES, 'Applications'), false)])
      if (await stat(join(CORE_SERVICES, 'Finder.app')).then(found => found.isDirectory(), () => false)) names.add('Finder')
      return [...names].sort((a, b) => a.localeCompare(b))
    },
  }
}
export const macLauncher: AppLauncher = createMacLauncher()
