import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir, userInfo } from 'node:os'
import { join, relative } from 'node:path'
import { test } from 'node:test'
import * as core from '../src/index.ts'
import { macLauncher } from '../src/router/index.ts'
import { commandRunner, createMacLauncher, launchEnvironment } from '../src/router/session.ts'
import type { Ran, Run } from '../src/router/session.ts'
import { ScreenRefusal } from '../src/types.ts'

// The Mac's own launcher, against the Mac the tests run on. A plain `npm test` looks apps up and no more: a lookup
// asks Launch Services and reads a bundle, which starts nothing and draws nothing, and every test but three uses
// `lookups`, the launcher with nothing to start or stop an app by, or runs a command that starts no app. The three
// marked `launches` hand a scratch bundle of this file's own to Launch Services. One has no executable in it, so
// nothing starts. The others' are shell scripts that sleep: no window, no Dock icon, and each is stopped before
// its test ends. Those three run where `CI` is set, or when asked for with CLARA_SCREEN_TEST_LAUNCH=1, and are
// skipped anywhere else.
const mac = { skip: process.platform === 'darwin' ? false : 'the launcher is for macOS' }
const on = (value: string | undefined): boolean => !!value && !['0', 'false'].includes(value.toLowerCase())
const launches = { skip: mac.skip || (on(process.env.CI) || on(process.env.CLARA_SCREEN_TEST_LAUNCH) ? false : 'it hands an app to Launch Services to start, which is done where CI is set or with CLARA_SCREEN_TEST_LAUNCH=1') }
/**
 * A way to run the launcher's commands that can only ask: the lookup and the question whether an app is running go
 * through, and any other command (`open`, or the one that asks an app to quit) fails the test that got that far.
 */
const asking = (run: Run): Run => (file, args) => file === '/usr/bin/osascript' && args[1] === 'JavaScript'
  ? run(file, args)
  : Promise.reject(new Error(`a test that starts nothing was about to run ${file} ${args.filter(arg => arg.length < 200).join(' ')}`))
const lookups = createMacLauncher(asking(commandRunner()))
const TEXTEDIT = '/System/Applications/TextEdit.app', CALCULATOR = '/System/Applications/Calculator.app'
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

/** A scratch app bundle in `folder`. With `script` it can be started: that is its executable. */
async function scratchApp(folder: string, name: string, keys: Record<string, string | true>, script?: string): Promise<string> {
  const app = join(folder, `${name}.app`), executable = join(app, 'Contents', 'MacOS', name)
  await mkdir(join(app, 'Contents', 'MacOS'), { recursive: true })
  const plist = Object.entries<string | true>({ CFBundleExecutable: name, CFBundlePackageType: 'APPL', ...keys }).map(([key, value]) => `  <key>${key}</key>${value === true ? '<true/>' : `<string>${value}</string>`}`)
  await writeFile(join(app, 'Contents', 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>\n${plist.join('\n')}\n</dict></plist>\n`)
  if (script) { await writeFile(executable, script); await chmod(executable, 0o755) }
  return app
}
const refused = (expected: Record<string, unknown>) => (error: unknown): true => {
  assert.ok(error instanceof ScreenRefusal, String(error))
  assert.deepEqual(error.toJSON(), expected)
  return true
}
const lookupFailed = (message: string, retryable: boolean) => refused({ code: 'unavailable', message, retryable, detail: { reason: 'lookup_failed' } })
const noBundleId = (path: string) => refused({ code: 'unavailable', message: `${path} is an app with no bundle id, so it cannot be opened or quit here`, detail: { reason: 'no_bundle_id' } })

test('an app that is not installed is undefined at once, by name, by bundle id and by path', mac, async () => {
  // The AppleScript lookup this replaced put a Choose Application panel up for such a name and held the call for
  // 15 seconds. The bound is loose for a busy machine, and far under that.
  for (const app of ['Ferry Timetable Nine', 'org.example.ferry-timetable-nine', '/Applications/Ferry Timetable Nine.app', 'Ferry Timetable Nine.app']) {
    const started = performance.now()
    assert.equal(await lookups.bundleOf(app), undefined, app)
    const took = performance.now() - started
    assert.ok(took < 5_000, `${app} took ${Math.round(took)} ms`)
  }
})

test('whether an app runs is answered for a bundle id that nothing is filed under: it does not run, and the check did not fail', mac, async () => {
  // The check asks for the running apps with that bundle id and resolves no app, so an id no app has is an answer.
  for (const bundle of ['org.example.ferry-timetable-nine', 'Ferry Timetable Nine']) assert.equal(await lookups.isRunning!(bundle), false, bundle)
})

test('TextEdit is found by its name in any letter case, by the path of its bundle and by its bundle id', mac, async t => {
  if (!existsSync(TEXTEDIT)) return t.skip('there is no TextEdit on this Mac')
  for (const app of ['TextEdit', 'textedit', 'TEXTEDIT', 'TextEdit.app', TEXTEDIT, TEXTEDIT + '/', 'com.apple.TextEdit', 'COM.APPLE.TEXTEDIT']) {
    assert.equal(await lookups.bundleOf(app), 'com.apple.TextEdit', app)
  }
})

test('looking an app up does not start it', mac, async t => {
  // An app that is not running now: TextEdit, or Calculator when somebody has TextEdit open.
  const apps = [['com.apple.TextEdit', TEXTEDIT, 'TextEdit'], ['com.apple.calculator', CALCULATOR, 'Calculator']] as const
  let idle: (typeof apps)[number] | undefined
  for (const app of apps) if (!idle && existsSync(app[1]) && !await lookups.isRunning!(app[0])) idle = app
  if (!idle) return t.skip('TextEdit and Calculator are both running')
  const [bundle, path, name] = idle
  for (const app of [name, name.toLowerCase(), path, bundle]) assert.equal(await lookups.bundleOf(app), bundle, app)
  // Long enough for a launch to have been registered, had there been one.
  await sleep(300)
  assert.equal(await lookups.isRunning!(bundle), false, `${name} was started by a lookup`)
})

test('a bundle outside the usual folders is found by its full path, and what is not an app is not', mac, async t => {
  const folder = await mkdtemp(join(tmpdir(), 'cs-launcher-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const app = await scratchApp(folder, 'Ferry Timetable', { CFBundleIdentifier: 'org.example.ferry-timetable' })
  await symlink(app, join(folder, 'Linked.app'))
  await mkdir(join(folder, 'Timetables'))

  for (const path of [app, app + '/', join(folder, 'Linked.app')]) assert.equal(await lookups.bundleOf(path), 'org.example.ferry-timetable', path)
  // A plain folder (the AppleScript lookup answered "????" for one), the inside of a bundle, a file and a path that
  // is not there.
  for (const path of [join(folder, 'Timetables'), join(app, 'Contents'), join(app, 'Contents', 'Info.plist'), join(folder, 'Missing.app')]) {
    assert.equal(await lookups.bundleOf(path), undefined, path)
  }
  // A path has to be absolute. The same bundle by a relative path is no app: that would be read from whatever
  // folder this process runs in. `~` is not expanded either.
  const fromHere = relative(process.cwd(), app)
  assert.ok(!fromHere.startsWith('/') && existsSync(fromHere), fromHere)
  for (const path of [fromHere, `./${fromHere}`, `${fromHere}/`, '~/Applications/Ferry Timetable.app']) assert.equal(await lookups.bundleOf(path), undefined, path)
})

test('a launch hands the bundle to open, and what open says of one it cannot start comes back', launches, async t => {
  const folder = await mkdtemp(join(tmpdir(), 'cs-launcher-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  // This bundle has no executable in it, so nothing starts and open's words come back: right after its lookup, and
  // again with no lookup before it.
  const app = await scratchApp(folder, 'Ferry Timetable', { CFBundleIdentifier: 'org.example.ferry-timetable' })
  const failed = (error: unknown) => error instanceof ScreenRefusal && error.code === 'unavailable' && error.detail?.reason === 'launch_failed' && error.message.startsWith(`could not open ${app}: `)
  assert.equal(await macLauncher.bundleOf(app), 'org.example.ferry-timetable')
  await assert.rejects(macLauncher.launch(app, { activate: false }), failed)
  await assert.rejects(macLauncher.launch(app, { activate: true }), failed)
})

test('an app bundle that has no bundle id is said to be one, and is not "no such app"', mac, async t => {
  const folder = await mkdtemp(join(tmpdir(), 'cs-launcher-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  // Windows, policy and quitting all go by the bundle id. A bundle whose Info.plist has none, one whose Info.plist
  // was read and is cut off before its end, and a folder that is only named like an app, are all applications to
  // macOS, and none of them has a bundle id it can read.
  const unnamed = await scratchApp(folder, 'Ferry Timetable', {})
  const cut = await scratchApp(folder, 'Ferry Chart', { CFBundleIdentifier: 'org.example.ferry-chart' })
  await writeFile(join(cut, 'Contents', 'Info.plist'), '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>\n  <key>CFBundleIdentifier</key><string>org.example.ferry-ch')
  await mkdir(join(folder, 'Empty.app'))
  for (const path of [unnamed, cut, join(folder, 'Empty.app')]) {
    await assert.rejects(lookups.bundleOf(path), noBundleId(path), path)
    await assert.rejects(lookups.launch(path, { activate: false }), noBundleId(path), path)
  }
})

test('an app whose Info.plist cannot be read is a lookup that failed, and not an app with no bundle id', mac, async t => {
  if (process.getuid?.() === 0) return t.skip('root reads a file whatever its mode says')
  const folder = await mkdtemp(join(tmpdir(), 'cs-launcher-'))
  const sealed = await scratchApp(folder, 'Ferry Timetable', { CFBundleIdentifier: 'org.example.ferry-timetable' })
  const shut = await scratchApp(folder, 'Ferry Chart', { CFBundleIdentifier: 'org.example.ferry-chart' })
  await symlink(sealed, join(folder, 'Linked.app'))
  t.after(async () => {
    // Readable again, or the folder could not be removed.
    await chmod(join(sealed, 'Contents', 'Info.plist'), 0o644).catch(() => {})
    await chmod(join(shut, 'Contents'), 0o755).catch(() => {})
    await rm(folder, { recursive: true, force: true })
  })
  // Each has a bundle id, and the lookup says it while it can read the file.
  assert.equal(await lookups.bundleOf(sealed), 'org.example.ferry-timetable')
  assert.equal(await lookups.bundleOf(shut), 'org.example.ferry-chart')
  // The file alone closed to reading, and the folder it is in.
  await chmod(join(sealed, 'Contents', 'Info.plist'), 0o000)
  await chmod(join(shut, 'Contents'), 0o000)
  const unread = (asked: string, app: string) => lookupFailed(`could not look up ${asked}: ${join(app, 'Contents', 'Info.plist')} could not be read, so the app's bundle id is not known`, false)
  for (const [asked, app] of [[sealed, sealed], [join(folder, 'Linked.app'), sealed], [shut, shut]] as const) {
    await assert.rejects(lookups.bundleOf(asked), unread(asked, app), asked)
    // Nor is it started on the strength of a lookup that failed.
    await assert.rejects(lookups.launch(asked, { activate: false }), unread(asked, app), asked)
  }
})

test('launching an app that is not installed is refused before anything is handed to open', mac, async () => {
  // `lookups` fails the test at any command but a lookup, so a refusal here is one that came before open.
  for (const app of ['Ferry Timetable Nine', 'org.example.ferry-timetable-nine', '-b com.apple.TextEdit']) {
    await assert.rejects(lookups.launch(app, { activate: false }), (error: unknown) => error instanceof ScreenRefusal && error.code === 'unavailable' && error.detail?.reason === 'no_such_app', app)
  }
})

test('an app that is running is found by the name and the bundle id it runs under, where Launch Services has not filed it', launches, async t => {
  const folder = await mkdtemp(join(tmpdir(), 'cs-launcher-'))
  const pidFile = join(folder, 'pid')
  let pid: number | undefined
  t.after(async () => {
    if (pid) try { process.kill(pid) } catch { /* it has stopped */ }
    await rm(folder, { recursive: true, force: true })
  })
  // A name and a bundle id nothing else has, so that runs side by side do not find each other's. It has no window
  // and no Dock icon: it writes down who it is and sleeps, for half a minute at most if nobody stops it.
  const tag = folder.slice(-6), name = `Ferry Timetable ${tag}`, id = `org.example.ferry-timetable.${tag}`
  const app = await scratchApp(folder, name, { CFBundleIdentifier: id, LSBackgroundOnly: true }, `#!/bin/sh\necho $$ > '${pidFile}'\nexec /bin/sleep 30\n`)
  const within = async (ms: number, asked: string, expected: string | undefined): Promise<string | undefined> => {
    const deadline = Date.now() + ms
    for (;;) {
      const found = await macLauncher.bundleOf(asked)
      if (found === expected || Date.now() >= deadline) return found
      await sleep(100)
    }
  }

  // It is in a folder Launch Services does not look in, so until it runs only its path finds it.
  assert.equal(await macLauncher.bundleOf(name), undefined, 'not found by name before it runs')
  assert.equal(await macLauncher.bundleOf(id), undefined, 'nor by bundle id')
  assert.equal(await macLauncher.bundleOf(app), id)
  assert.equal(await macLauncher.isRunning!(id), false, 'it does not run yet')
  await macLauncher.launch(app, { activate: false })
  for (const deadline = Date.now() + 15_000; !pid && Date.now() < deadline;) {
    pid = Number((await readFile(pidFile, 'utf8').catch(() => '')).trim()) || undefined
    if (!pid) await sleep(50)
  }
  assert.ok(pid, 'the scratch app started')
  // Running, it is found the way its windows would be listed: by name and by bundle id, in any letter case.
  for (const asked of [name, name.toUpperCase(), name.toLowerCase(), id, id.toUpperCase()]) assert.equal(await within(5_000, asked, id), id, asked)
  assert.equal(await macLauncher.isRunning!(id), true, 'it runs, and the check says so')
  // Stopped, it is no app again.
  process.kill(pid)
  pid = undefined
  for (const asked of [name, id]) assert.equal(await within(5_000, asked, undefined), undefined, asked)
  assert.equal(await macLauncher.isRunning!(id), false, 'it has stopped, and the check says so')
})

test('an app the launcher starts is not handed what the host carries', launches, async t => {
  const folder = await mkdtemp(join(tmpdir(), 'cs-launcher-'))
  const pids: number[] = []
  // As a host carries one: a key in its environment, there for every command it runs.
  const carried = 'FERRY_TIMETABLE_API_TOKEN'
  process.env[carried] = 'not-a-real-token'
  t.after(async () => {
    delete process.env[carried]
    for (const pid of pids) try { process.kill(pid) } catch { /* it has stopped */ }
    await rm(folder, { recursive: true, force: true })
  })
  // A scratch app with no window and no Dock icon. It writes down whether it was started with the variable, and the
  // names of the variables it has and none of their values, then sleeps: for half a minute at most if nobody stops it.
  const tag = folder.slice(-6)
  const started = async (label: string, launcher: ReturnType<typeof createMacLauncher>): Promise<{ carried: boolean; names: string[] }> => {
    const said = join(folder, `${label}.txt`)
    const script = [
      '#!/bin/sh',
      `{ echo "pid=$$"; echo "carried=\${${carried}+yes}"; /usr/bin/env | /usr/bin/sed -n 's/^\\([A-Za-z_][A-Za-z0-9_]*\\)=.*/name=\\1/p'; } > '${said}.part'`,
      `/bin/mv '${said}.part' '${said}'`,
      'exec /bin/sleep 30',
    ].join('\n') + '\n'
    const app = await scratchApp(folder, `Ferry Timetable ${label} ${tag}`, { CFBundleIdentifier: `org.example.ferry-timetable.${label}.${tag}`, LSBackgroundOnly: true }, script)
    await launcher.launch(app, { activate: false })
    let text = ''
    for (const deadline = Date.now() + 15_000; !text && Date.now() < deadline;) {
      text = await readFile(said, 'utf8').catch(() => '')
      if (!text) await sleep(50)
    }
    const lines = text.split('\n')
    const pid = Number(lines.find(line => line.startsWith('pid='))?.slice(4))
    if (pid) pids.push(pid)
    assert.ok(pid, `the scratch app started through the ${label} launcher`)
    return { carried: lines.includes('carried=yes'), names: lines.filter(line => line.startsWith('name=')).map(line => line.slice(5)).sort() }
  }

  const own = await started('own', macLauncher)
  assert.equal(own.carried, false, 'the host\'s variable reached the app')
  // It is still an app of the person's: it knows whose it is and where the system's commands are.
  for (const name of ['HOME', 'PATH']) assert.ok(own.names.includes(name), `${name} is missing: ${own.names.join(' ')}`)
  t.diagnostic(`an app the launcher started had these variables: ${own.names.join(' ')}`)

  // What that guards against, on the macOS this runs on: the same launch through a way to run commands that names
  // no environment, as the launcher's was. Said and not asserted: it is macOS that hands the variable on, or does not.
  const whole: Run = (file, args) => new Promise(resolve => {
    execFile(file, args, { timeout: 15_000 }, (error, stdout, stderr) => resolve({ ok: !error, stdout: String(stdout), stderr: String(stderr).trim() || (error?.message ?? '') }))
  })
  const control = await started('control', createMacLauncher(whole))
  t.diagnostic(control.carried
    ? 'started through open with the host\'s whole environment, a scratch app had the host\'s variable'
    : 'started through open with the host\'s whole environment, a scratch app did not have the host\'s variable: on this macOS the row above shows nothing')
})

test('the apps a person opens are listed by the names they are opened by, without the system\'s own agents', mac, async () => {
  const apps = await lookups.installed!()
  assert.deepEqual(apps, [...new Set(apps)].sort((a, b) => a.localeCompare(b)), 'each name once, in order')
  assert.ok(apps.every(name => name && !name.includes('/')))
  for (const [path, name] of [[TEXTEDIT, 'TextEdit'], [CALCULATOR, 'Calculator'], ['/System/Applications/Utilities/Terminal.app', 'Terminal'], ['/System/Library/CoreServices/Finder.app', 'Finder']] as const) {
    if (existsSync(path)) assert.ok(apps.includes(name), name)
  }
  // CoreServices holds over a hundred agents nobody opens by name: of that folder, only the Finder is a suggestion.
  for (const agent of ['Dock', 'loginwindow', 'SystemUIServer']) {
    assert.ok(!apps.includes(agent), `${agent} is a system agent`)
  }
})

// What the launcher makes of the lookup command's answer. These hand it the answer, so they run anywhere.

const answering = (ran: Partial<Ran>) => createMacLauncher(async () => ({ ok: true, stdout: '', stderr: '', ...ran }))

test('what the lookup answers is an app, no app, or a lookup that failed', async () => {
  assert.equal(await answering({ stdout: '{"path":"/Applications/Ferry Timetable.app","bundle":"org.example.ferry-timetable"}\n' }).bundleOf('Ferry Timetable'), 'org.example.ferry-timetable')
  assert.equal(await answering({ stdout: '{}\n' }).bundleOf('Ferry Timetable'), undefined)

  // The command failed: the first line it wrote is why. Before, each of these read "there is no app named
  // Calculator on this Mac", with Calculator itself as the closest name.
  await assert.rejects(answering({ ok: false, stderr: 'osascript: no such component "JavaScript".\nand more' }).bundleOf('Calculator'), lookupFailed('could not look up Calculator: osascript: no such component "JavaScript".', false))
  await assert.rejects(answering({ ok: false }).bundleOf('Calculator'), lookupFailed('could not look up Calculator: the lookup could not be run', false))
  await assert.rejects(answering({ ok: false, stderr: 'x'.repeat(500) }).bundleOf('Calculator'), lookupFailed(`could not look up Calculator: ${'x'.repeat(200)}`, false))
  // It was stopped for taking too long, which another try may not be.
  await assert.rejects(answering({ ok: false, timedOut: true, stderr: 'Command failed' }).bundleOf('Calculator'), lookupFailed('could not look up Calculator: the lookup did not answer in time', true))
  // It ended well and wrote nothing, or something that is not an answer.
  for (const stdout of ['', '\n', 'null', '[]', '"com.apple.calculator"', 'com.apple.calculator', '/System/Applications/Calculator.app', '{"path":']) {
    await assert.rejects(answering({ stdout }).bundleOf('Calculator'), lookupFailed('could not look up Calculator: the lookup gave no answer', false), JSON.stringify(stdout))
  }
  // An app with no bundle id.
  await assert.rejects(answering({ stdout: '{"path":"/Applications/Ferry Timetable.app","bundle":""}' }).bundleOf('Ferry Timetable'), noBundleId('/Applications/Ferry Timetable.app'))
  // An app whose Info.plist is there and could not be read may have one: the lookup failed, and says on which file.
  await assert.rejects(answering({ stdout: '{"path":"/Applications/Ferry Timetable.app","unreadable":"/Applications/Ferry Timetable.app/Contents/Info.plist"}' }).bundleOf('Ferry Timetable'),
    lookupFailed('could not look up Ferry Timetable: /Applications/Ferry Timetable.app/Contents/Info.plist could not be read, so the app\'s bundle id is not known', false))
})

test('what the check of a running app answers is that it runs, that it does not, or a check that failed', async () => {
  const BUNDLE = 'org.example.ferry-timetable'
  assert.equal(await answering({ stdout: '{"running":true}\n' }).isRunning!(BUNDLE), true)
  assert.equal(await answering({ stdout: '{"running":false}\n' }).isRunning!(BUNDLE), false)

  // The command failed, was stopped for taking too long, or wrote something that is no answer. Before, each of
  // these was read as an app that is not running, and a quit of it answered that the app had gone.
  const failed = (why: string, retryable: boolean) => lookupFailed(`could not tell whether ${BUNDLE} is running: ${why}`, retryable)
  await assert.rejects(answering({ ok: false, stderr: 'osascript: no such component "JavaScript".\nand more' }).isRunning!(BUNDLE), failed('osascript: no such component "JavaScript".', false))
  await assert.rejects(answering({ ok: false }).isRunning!(BUNDLE), failed('the check could not be run', false))
  await assert.rejects(answering({ ok: false, timedOut: true, stderr: 'Command failed' }).isRunning!(BUNDLE), failed('the check did not answer in time', true))
  for (const stdout of ['', '\n', 'true', 'false', 'null', '{}', '{"running":"true"}', '{"running":']) {
    await assert.rejects(answering({ stdout }).isRunning!(BUNDLE), failed('the check gave no answer', false), JSON.stringify(stdout))
  }
})

const lockUnknown = (why: string, retryable: boolean) => refused({ code: 'unavailable', message: `could not tell whether the screen is locked: ${why}`, retryable, detail: { reason: 'lock_unknown' } })

test('what the check of the screen lock answers is locked, not locked, or a check that failed: any other output is no answer, and none of it is passed on', async () => {
  assert.equal(await answering({ stdout: '{"locked":true}\n' }).locked!(), true)
  assert.equal(await answering({ stdout: '{"locked":false}\n' }).locked!(), false)
  // macOS handed the check no session: a host outside the session of the person at the screen.
  await assert.rejects(answering({ stdout: '{}\n' }).locked!(), lockUnknown('macOS has no session at the screen for this process to read', false))
  // The command failed, or was stopped for taking too long, which another try may not be. A lookup that failed
  // passes on the first line the command wrote. This check runs beside a person's name, so it passes on nothing:
  // not that line, and not an answer the command wrote before it failed.
  await assert.rejects(answering({ ok: false, stderr: 'execution error: Error: pat is not at the screen (-2700)\nand more' }).locked!(), lockUnknown('the check could not be run', false))
  await assert.rejects(answering({ ok: false, stdout: '{"locked":false}\n' }).locked!(), lockUnknown('the check could not be run', false))
  await assert.rejects(answering({ ok: false, timedOut: true, stdout: '{"locked":false}\n', stderr: 'Command failed' }).locked!(), lockUnknown('the check did not answer in time', true))
  // It ended well and wrote anything but the one line: no word, the word another way, or more than the word. A
  // screen that could not be seen is never said to be unlocked, and nothing of the line is in the refusal.
  for (const stdout of ['', '\n', 'true', 'false', 'null', '[]', '{"locked":"false"}', '{"locked":0}', '{"locked": false}', '{"locked":false,"user":"pat"}', '{"locked":false}\n{"locked":true}', '{"locked":false} pat', 'pat\n{"locked":false}', '{"locked":']) {
    await assert.rejects(answering({ stdout }).locked!(), lockUnknown('the check gave no answer', false), JSON.stringify(stdout))
  }
  // It is asked as the lookup is asked, with no shell, and the script is all there is: it takes no argument.
  const calls: string[][] = []
  await createMacLauncher(async (file, args) => { calls.push([file, ...args]); return { ok: true, stdout: '{"locked":false}\n', stderr: '' } }).locked!()
  assert.deepEqual(calls.map(call => call.slice(0, 4)), [['/usr/bin/osascript', '-l', 'JavaScript', '-e']])
  assert.equal(calls[0]!.length, 5, 'the script, and nothing after it')
})

/**
 * The script the launcher runs for the lock, run here on a stand-in for the bridge it is written for, over a
 * session as macOS keeps one: `undefined` for a call that hands nothing back, `null` for one that hands back
 * nothing to read. What the script asked for is written down. Whether the real bridge hands the session back this
 * way is what the test on a hosted run below is for: this one holds what the script makes of what it reads.
 */
async function lockScriptOn(session: Record<string, unknown> | null | undefined, asleep = false): Promise<{ said: string; read: string[] }> {
  let script = ''
  await createMacLauncher(async (_file, args) => { script = args[3]!; return { ok: true, stdout: '{"locked":false}\n', stderr: '' } }).locked!()
  const read: string[] = []
  const nil = { isNil: () => true }
  const ObjC = {
    import: (framework: string) => { read.push(`import ${framework}`) },
    castRefToObject: (ref: { session: Record<string, unknown> | null }) => ref.session === null ? nil : {
      isNil: () => false,
      objectForKey: (key: string) => { read.push(key); return key in ref.session! ? { isNil: () => false, boxed: ref.session![key] } : nil },
    },
    unwrap: (value: { boxed: unknown }) => value.boxed,
  }
  const $ = {
    CGSessionCopyCurrentDictionary: () => session === undefined ? undefined : { session },
    CGMainDisplayID: () => 7,
    CGDisplayIsAsleep: (display: number) => { read.push(`asleep? ${display}`); return asleep ? 1 : 0 },
  }
  return { said: new Function('ObjC', '$', `${script}\nreturn run()`)(ObjC, $) as string, read }
}

test('the script that checks the screen lock reads two flags of the session by their names and says one word: locked, not locked, or no session to read', async () => {
  // What a session holds besides the two: who the person is. None of it is asked for, and none of it is said.
  const person = { kCGSSessionUserNameKey: 'pat', kCGSSessionUserIDKey: 501, kCGSSessionConsoleSetKey: 1, kCGSessionLoginDoneKey: true }
  const cases: [what: string, session: Record<string, unknown> | null | undefined, asleep: boolean, said: string][] = [
    ['the person at the screen, unlocked', { ...person, kCGSSessionOnConsoleKey: true }, false, '{"locked":false}'],
    ['a lock flag that is there and false', { ...person, kCGSSessionOnConsoleKey: true, CGSSessionScreenIsLocked: false }, false, '{"locked":false}'],
    ['locked', { ...person, kCGSSessionOnConsoleKey: true, CGSSessionScreenIsLocked: true }, false, '{"locked":true}'],
    ['another person is switched in', { ...person, kCGSSessionOnConsoleKey: false }, false, '{"locked":true}'],
    ['the display is asleep', { ...person, kCGSSessionOnConsoleKey: true }, true, '{"locked":true}'],
    // No session, or one that does not say whether it is the one at the screen: no answer, never "not locked".
    ['the call hands nothing back', undefined, false, '{}'],
    ['the call hands back nothing to read', null, false, '{}'],
    ['a session that does not say whether it is at the screen', person, false, '{}'],
    ['such a session with the lock flag clear and the display awake', { ...person, CGSSessionScreenIsLocked: false }, false, '{}'],
  ]
  for (const [what, session, asleep, said] of cases) {
    const ran = await lockScriptOn(session, asleep)
    assert.equal(ran.said, said, what)
    assert.deepEqual(ran.read.filter(asked => !['import CoreGraphics', 'kCGSSessionOnConsoleKey', 'CGSSessionScreenIsLocked', 'asleep? 7'].includes(asked)), [], `${what}: only the two flags and the main display are asked about`)
  }
  // What the launcher makes of each of the three is the test above. Here, that the one the script says for an
  // unlocked screen is the one line the launcher takes for "not locked", to the byte.
  assert.equal(await answering({ stdout: `${(await lockScriptOn({ kCGSSessionOnConsoleKey: true })).said}\n` }).locked!(), false)
})

// The one test that asks the real screen. It runs on a hosted run only, where the variable the runner sets is set:
// there the session is the runner's own and nobody has locked it, so the answer is known. Anywhere else the answer
// is whatever that Mac's screen is doing, so it is skipped.
const hosted = { skip: mac.skip || (on(process.env.GITHUB_ACTIONS) ? false : 'it asks the real screen whether it is locked, which is done on a hosted run only (GITHUB_ACTIONS)') }
/** Asked only when the check's answer on a hosted run is not the expected one: each thing it reads, apart, so that the one run says which. */
const LOCK_APART = `ObjC.import('CoreGraphics')
function run() {
  const apart = {}, step = (name, ask) => { try { apart[name] = ask() } catch (error) { apart[name] = 'failed: ' + error } }
  let session
  step('session', () => { const found = $.CGSessionCopyCurrentDictionary(); session = found ? ObjC.castRefToObject(found) : undefined; return !session ? 'none' : session.isNil() ? 'nil' : 'read' })
  const says = key => { const value = session.objectForKey(key); return value.isNil() ? 'absent' : !!ObjC.unwrap(value) }
  step('atScreen', () => says('kCGSSessionOnConsoleKey'))
  step('lockFlag', () => says('CGSSessionScreenIsLocked'))
  step('asleep', () => !!$.CGDisplayIsAsleep($.CGMainDisplayID()))
  return JSON.stringify(apart)
}`

test('the Mac\'s own check of the screen lock, on a hosted run: the runner\'s screen is not locked, and the check says so', hosted, async () => {
  const run = commandRunner()
  let wrote: Ran | undefined
  const answer = await createMacLauncher(async (file, args) => (wrote = await run(file, args))).locked!().catch((error: unknown) => error)
  const apart = answer === false ? undefined : await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', LOCK_APART])
  assert.equal(answer, false, `the check wrote ${JSON.stringify(wrote)}, and asked apart ${JSON.stringify(apart)}`)
})

test('a launch starts the bundle its lookup found, by path, and looks the app up again only when it has to', async () => {
  const CALC = '{"path":"/System/Applications/Calculator.app","bundle":"com.apple.calculator"}'
  const answers: Record<string, string> = { Calculator: CALC, 'com.apple.calculator': CALC }
  const calls: string[][] = []
  let opens = true
  const launcher = createMacLauncher(async (file, args) => {
    // Without the script, which is the one long argument.
    calls.push([file, ...args.filter(arg => arg.length < 200)])
    if (file === '/usr/bin/open') return { ok: opens, stdout: '', stderr: opens ? '' : 'The application cannot be opened.' }
    return { ok: true, stdout: answers[args.at(-1)!] ?? '{}', stderr: '' }
  })
  // The app is the script's one argument, after `--`: never an option of osascript.
  const lookup = (app: string) => ['/usr/bin/osascript', '-l', 'JavaScript', '-e', '--', app]
  const taken = () => calls.splice(0)

  assert.equal(await launcher.bundleOf('Calculator'), 'com.apple.calculator')
  await launcher.launch('Calculator', { activate: false })
  assert.deepEqual(taken(), [lookup('Calculator'), ['/usr/bin/open', '-g', '-a', '/System/Applications/Calculator.app']])
  // In front when asked. The lookup before was used up, so this launch makes its own.
  await launcher.launch('Calculator', { activate: true })
  assert.deepEqual(taken(), [lookup('Calculator'), ['/usr/bin/open', '-a', '/System/Applications/Calculator.app']])
  // So does a launch of another app than the one looked up last.
  await launcher.bundleOf('Calculator')
  await launcher.bundleOf('Ferry Timetable')
  await launcher.launch('com.apple.calculator', { activate: false })
  assert.deepEqual(taken(), [lookup('Calculator'), lookup('Ferry Timetable'), lookup('com.apple.calculator'), ['/usr/bin/open', '-g', '-a', '/System/Applications/Calculator.app']])
  // An app that is not there is never handed to open, and open's own refusal is passed on in its words.
  await assert.rejects(launcher.launch('Ferry Timetable', { activate: false }), refused({ code: 'unavailable', message: 'could not open Ferry Timetable: there is no such app on this Mac', detail: { reason: 'no_such_app' } }))
  assert.deepEqual(taken(), [lookup('Ferry Timetable')])
  opens = false
  await assert.rejects(launcher.launch('Calculator', { activate: false }), refused({ code: 'unavailable', message: 'could not open Calculator: The application cannot be opened.', detail: { reason: 'launch_failed' } }))
})

test('an app is asked to quit by its bundle id, which is the script\'s one argument and never an option of osascript', async () => {
  const calls: string[][] = []
  let quits = true
  const launcher = createMacLauncher(async (file, args) => {
    calls.push([file, ...args])
    return { ok: quits, stdout: '', stderr: quits ? '' : 'execution error: Application isn’t running. (-600)' }
  })
  // The script is the same for every app. The bundle id comes after `--`, alone and last, so one that begins with a
  // dash is still the app and not an option: without `--`, `-lJavaScript` would choose the script's language.
  const script = ['-e', 'on run argv', '-e', 'ignoring application responses', '-e', 'tell application id (item 1 of argv) to quit', '-e', 'end ignoring', '-e', 'end run']
  for (const bundle of ['org.example.ferry-timetable', '-lJavaScript', '-e', '--', '-']) {
    await launcher.quit!(bundle)
    assert.deepEqual(calls.pop(), ['/usr/bin/osascript', ...script, '--', bundle], bundle)
  }
  // What osascript says of a quit it could not ask for comes back in its words.
  quits = false
  await assert.rejects(launcher.quit!('org.example.ferry-timetable'), refused({ code: 'unavailable', message: 'could not quit org.example.ferry-timetable: execution error: Application isn’t running. (-600)', detail: { reason: 'quit_failed' } }))
})

test('the launcher\'s commands are given who the person is and how text is written, and nothing else of the host\'s', () => {
  const person = userInfo()
  const who = { HOME: person.homedir, USER: person.username, LOGNAME: person.username, ...(person.shell ? { SHELL: person.shell } : {}) }
  // The temporary folder macOS keeps for the person, as macOS itself says it here. Where there is no macOS to ask, none.
  const temporary = process.platform === 'darwin' ? execFileSync('/usr/bin/getconf', ['DARWIN_USER_TEMP_DIR'], { encoding: 'utf8' }).trim() : undefined
  if (process.platform === 'darwin') assert.ok(temporary?.startsWith('/'), 'macOS names the folder')
  const own = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', ...who, ...(temporary ? { TMPDIR: temporary } : {}) }
  // A host as an agent's often is: its own path and home, a key, a proxy, the person's ssh agent, and variables that
  // change how whatever is started with them runs.
  const host = {
    PATH: '/opt/ferry/bin:/usr/bin', HOME: '/tmp/ferry-home', USER: 'ferry', LOGNAME: 'ferry', SHELL: '/opt/ferry/bin/sh', TMPDIR: '/tmp/ferry-scratch/',
    LANG: 'en_GB.UTF-8', LC_CTYPE: 'en_GB.UTF-8', LC_ALL: '', __CF_USER_TEXT_ENCODING: '0x1F5:0x0:0x2',
    FERRY_TIMETABLE_API_TOKEN: 'not-a-real-token', HTTPS_PROXY: 'http://proxy.example:8080', SSH_AUTH_SOCK: '/tmp/ferry-agent.sock',
    NODE_OPTIONS: '--require /tmp/ferry.js', ELECTRON_RUN_AS_NODE: '1', DYLD_INSERT_LIBRARIES: '/tmp/ferry.dylib',
  }
  assert.deepEqual(launchEnvironment(host), { ...own, LANG: 'en_GB.UTF-8', LC_CTYPE: 'en_GB.UTF-8', __CF_USER_TEXT_ENCODING: '0x1F5:0x0:0x2' })
  // The temporary folder is asked of macOS and is never the host's word: not a folder of the host's own, not one
  // that only begins like the person's and leaves it by `..`, not another account's, and no other that looks right.
  for (const folder of ['/tmp/', '/private/tmp/ferry/', '/var/folders/../../tmp/ferry-scratch/', '/private/var/folders/ab/../../../tmp/ferry-scratch/',
    '/var/folders/zz/another-account/T/', '/var/folders/ab/cdefgh/T/', '/private/var/folders/ab/cdefgh/T/', '/opt/var/folders/ab/cdefgh/T/', 'var/folders/ab/cdefgh/T/', '']) {
    assert.equal(launchEnvironment({ TMPDIR: folder }).TMPDIR, temporary, folder)
  }
  // Of the host's variables only how text is written goes along, and only a value that is the name of a locale.
  // `UTF-8` alone is one: macOS has it as a locale for the kind of characters, and a terminal may set it.
  for (const name of ['C', 'POSIX', 'C.UTF-8', 'UTF-8', 'en', 'en_GB', 'en_GB.UTF-8', 'zh_Hant_TW.UTF-8', 'sr_RS.UTF-8@latin', 'de_DE.ISO8859-15']) {
    assert.deepEqual(launchEnvironment({ LANG: name, LC_ALL: name, LC_MESSAGES: name }), { ...own, LANG: name, LC_ALL: name, LC_MESSAGES: name }, name)
  }
  for (const text of ['ferry-token-1234 is no locale', 'not-a-real-token', 'x'.repeat(40), 'en_GB.UTF-8\nFERRY_TIMETABLE_MODE=night', 'en_GB.UTF-8 ', ' en_GB.UTF-8', '/tmp/ferry-home', 'EN_gb', 'en_GB.', 'en_GB@', 'UTF-16', 'utf-8', 'UTF-8.en_GB', 'UTF-8@latin']) {
    assert.deepEqual(launchEnvironment({ LANG: text, LC_ALL: text, LC_MESSAGES: text, LC_TIME: text, __CF_USER_TEXT_ENCODING: text }), own, JSON.stringify(text))
  }
  // The person's text encoding is three numbers, the first of them the user id.
  for (const numbers of ['0x1F5:0x0:0x2', '0x1F5:0:0', '0x0:0x8000100:0x8000100']) assert.equal(launchEnvironment({ __CF_USER_TEXT_ENCODING: numbers }).__CF_USER_TEXT_ENCODING, numbers)
  for (const text of ['0x1F5', '1F5:0:0', '0x1F5:0x0:0x2:0x3', '0x1F5:ferry:0', '0x1F5:0x0:0x2\n']) assert.deepEqual(launchEnvironment({ __CF_USER_TEXT_ENCODING: text }), own, JSON.stringify(text))
  // A variable the list does not have stays behind, whatever it holds and however it is named.
  assert.deepEqual(launchEnvironment({ LC_PAPER: 'en_GB.UTF-8', LC_IDENTIFICATION: 'en_GB.UTF-8', LANGUAGE: 'en_GB' }), own)
  // A host with no variables at all: the commands still know whose they are.
  assert.deepEqual(launchEnvironment({}), own)
})

test('a host that brings a launcher of its own can give its commands what the session\'s launcher gives its own', async () => {
  // The session has no say in what a launcher a host hands it runs its commands with. So what a host needs to keep
  // to the same rule is exported where it imports the session from: the environment, a way to run commands with
  // it, and the launcher over a way to run commands.
  assert.equal(core.launchEnvironment, launchEnvironment)
  assert.equal(core.commandRunner, commandRunner)
  assert.equal(core.createMacLauncher, createMacLauncher)
  assert.equal(core.macLauncher, macLauncher)
  assert.equal('FERRY_TIMETABLE_API_TOKEN' in core.launchEnvironment({ FERRY_TIMETABLE_API_TOKEN: 'not-a-real-token' }), false)
  // The launcher over a host's own way to run commands, by the types a host has for it.
  const ran: string[] = []
  const run: core.Run = async (file): Promise<core.Ran> => { ran.push(file); return { ok: true, stdout: '{}', stderr: '' } }
  const launcher: core.AppLauncher = core.createMacLauncher(run)
  assert.equal(await launcher.bundleOf('Ferry Timetable'), undefined)
  assert.deepEqual(ran, ['/usr/bin/osascript'])
})

test('a command the launcher runs sees none of what the host carries', mac, async t => {
  const carried = { FERRY_TIMETABLE_API_TOKEN: 'not-a-real-token', FERRY_TIMETABLE_MODE: 'night' }
  Object.assign(process.env, carried)
  t.after(() => { for (const name of Object.keys(carried)) delete process.env[name] })
  // env prints the environment it was started with: the one every command of the launcher's gets, open among them.
  const ran = await commandRunner()('/usr/bin/env', [])
  assert.equal(ran.ok, true, ran.stderr)
  const lines = ran.stdout.split('\n').filter(Boolean)
  const names = lines.map(line => line.slice(0, line.indexOf('=')))
  for (const name of Object.keys(carried)) assert.ok(!names.includes(name), `${name} reached the command`)
  assert.deepEqual(Object.fromEntries(lines.map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])), launchEnvironment())
  assert.ok(lines.includes('PATH=/usr/bin:/bin:/usr/sbin:/sbin'), 'the system\'s own path')
})

test('the Mac\'s own lookup command, failing: stopped at its time limit, not startable, and not able to run the script', mac, async () => {
  // A millisecond is not enough for osascript to start, so it is stopped: worth another try.
  await assert.rejects(createMacLauncher(asking(commandRunner(1))).bundleOf('Calculator'), lookupFailed('could not look up Calculator: the lookup did not answer in time', true))
  // An argument with a NUL in it cannot be handed to any command: the command is never started.
  await assert.rejects(lookups.bundleOf('Calc\0ulator'), (error: unknown) => {
    assert.ok(error instanceof ScreenRefusal)
    assert.deepEqual([error.code, error.retryable, error.detail], ['unavailable', false, { reason: 'lookup_failed' }])
    assert.match(error.message, /^could not look up Calc\0ulator: .*null bytes/)
    return true
  })
  // osascript without the language the script is written in, as on a Mac where that component cannot be read.
  const run = commandRunner()
  const noLanguage = asking((file, args) => run(file, ['-l', 'NoSuchLanguage', ...args.slice(2)]))
  await assert.rejects(createMacLauncher(noLanguage).bundleOf('Calculator'), (error: unknown) => {
    assert.ok(error instanceof ScreenRefusal)
    assert.deepEqual([error.code, error.retryable, error.detail], ['unavailable', false, { reason: 'lookup_failed' }])
    assert.match(error.message, /^could not look up Calculator: .*NoSuchLanguage/)
    return true
  })
})
