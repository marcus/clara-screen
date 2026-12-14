import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { macLauncher } from '../src/router/index.ts'
import { ScreenRefusal } from '../src/types.ts'

// The real launcher, against the Mac the tests run on. Nothing here starts an app or draws anything: a lookup asks
// Launch Services and reads a bundle, and the only launches tried are of an app that does not exist and of a bundle
// with no executable in it.
const mac = { skip: process.platform === 'darwin' ? false : 'the launcher is for macOS' }
const TEXTEDIT = '/System/Applications/TextEdit.app', CALCULATOR = '/System/Applications/Calculator.app'
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

test('an app that is not installed is undefined at once, by name, by bundle id and by path', mac, async () => {
  // The AppleScript lookup this replaced put a Choose Application panel up for such a name and held the call for
  // 15 seconds. The bound is loose for a busy machine, and far under that.
  for (const app of ['Ferry Timetable Nine', 'org.example.ferry-timetable-nine', '/Applications/Ferry Timetable Nine.app', 'Ferry Timetable Nine.app']) {
    const started = performance.now()
    assert.equal(await macLauncher.bundleOf(app), undefined, app)
    const took = performance.now() - started
    assert.ok(took < 5_000, `${app} took ${Math.round(took)} ms`)
  }
})

test('TextEdit is found by its name in any letter case, by the path of its bundle and by its bundle id', mac, async t => {
  if (!existsSync(TEXTEDIT)) return t.skip('there is no TextEdit on this Mac')
  for (const app of ['TextEdit', 'textedit', 'TEXTEDIT', 'TextEdit.app', TEXTEDIT, TEXTEDIT + '/', 'com.apple.TextEdit', 'COM.APPLE.TEXTEDIT']) {
    assert.equal(await macLauncher.bundleOf(app), 'com.apple.TextEdit', app)
  }
})

test('looking an app up does not start it', mac, async t => {
  // An app that is not running now: TextEdit, or Calculator when somebody has TextEdit open.
  const apps = [['com.apple.TextEdit', TEXTEDIT, 'TextEdit'], ['com.apple.calculator', CALCULATOR, 'Calculator']] as const
  let idle: (typeof apps)[number] | undefined
  for (const app of apps) if (!idle && existsSync(app[1]) && !await macLauncher.isRunning!(app[0])) idle = app
  if (!idle) return t.skip('TextEdit and Calculator are both running')
  const [bundle, path, name] = idle
  for (const app of [name, name.toLowerCase(), path, bundle]) assert.equal(await macLauncher.bundleOf(app), bundle, app)
  // Long enough for a launch to have been registered, had there been one.
  await sleep(300)
  assert.equal(await macLauncher.isRunning!(bundle), false, `${name} was started by a lookup`)
})

test('a bundle outside the usual folders is found by its path, and what is not an app is not', mac, async t => {
  const folder = await mkdtemp(join(tmpdir(), 'cs-launcher-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const app = join(folder, 'Ferry Timetable.app')
  await mkdir(join(app, 'Contents', 'MacOS'), { recursive: true })
  await writeFile(join(app, 'Contents', 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>org.example.ferry-timetable</string>
  <key>CFBundleExecutable</key><string>Ferry Timetable</string>
  <key>CFBundlePackageType</key><string>APPL</string>
</dict></plist>
`)
  await symlink(app, join(folder, 'Linked.app'))
  await mkdir(join(folder, 'Empty.app'))
  await mkdir(join(folder, 'Timetables'))

  for (const path of [app, app + '/', join(folder, 'Linked.app')]) assert.equal(await macLauncher.bundleOf(path), 'org.example.ferry-timetable', path)
  // A plain folder (the AppleScript lookup answered "????" for one), a bundle with nothing in it, the inside of a
  // bundle, a file and a path that is not there.
  for (const path of [join(folder, 'Timetables'), join(folder, 'Empty.app'), join(app, 'Contents'), join(app, 'Contents', 'Info.plist'), join(folder, 'Missing.app')]) {
    assert.equal(await macLauncher.bundleOf(path), undefined, path)
  }
  // A launch hands the bundle to open. This one has no executable in it, so nothing starts and open's words come
  // back: right after its lookup, and again with no lookup before it.
  const failed = (error: unknown) => error instanceof ScreenRefusal && error.code === 'unavailable' && error.detail?.reason === 'launch_failed' && error.message.startsWith(`could not open ${app}: `)
  assert.equal(await macLauncher.bundleOf(app), 'org.example.ferry-timetable')
  await assert.rejects(macLauncher.launch(app, { activate: false }), failed)
  await assert.rejects(macLauncher.launch(app, { activate: true }), failed)
})

test('launching an app that is not installed is refused before anything is handed to open', mac, async () => {
  for (const app of ['Ferry Timetable Nine', 'org.example.ferry-timetable-nine', '-b com.apple.TextEdit']) {
    await assert.rejects(macLauncher.launch(app, { activate: false }), (error: unknown) => error instanceof ScreenRefusal && error.code === 'unavailable' && error.detail?.reason === 'no_such_app', app)
  }
})

test('the installed apps are listed by the names they are opened by', mac, async () => {
  const apps = await macLauncher.installed!()
  assert.deepEqual(apps, [...new Set(apps)].sort((a, b) => a.localeCompare(b)), 'each name once, in order')
  assert.ok(apps.every(name => name && !name.includes('/')))
  for (const [path, name] of [[TEXTEDIT, 'TextEdit'], [CALCULATOR, 'Calculator'], ['/System/Applications/Utilities/Terminal.app', 'Terminal'], ['/System/Library/CoreServices/Finder.app', 'Finder']] as const) {
    if (existsSync(path)) assert.ok(apps.includes(name), name)
  }
})
