import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { main } from '../src/cli.ts'
import { launchEnvironment } from '../../core/src/index.ts'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const mac = join(root, 'packaging/macos')
const release = join(mac, 'release.sh')
const launcher = join(mac, 'clara-screen')
const env = { PATH: process.env.PATH, HOME: process.env.HOME, VERSION: '2.1.0', BUILD_NUMBER: '47' }
const developerID = { APPLE_SIGNING_IDENTITY: 'Developer ID Application: Example', APPLE_NOTARY_PROFILE: 'test-profile' }
const read = (path: string) => readFileSync(path, 'utf8')
const dryRun = (opts: Record<string, string>) => JSON.parse(execFileSync(release, ['--dry-run'], { env: { ...env, ...opts }, encoding: 'utf8' }))

test('release shell syntax, public identifiers and license attribution', () => {
  for (const file of [release, launcher, join(root, 'scripts/package-cli.sh')]) {
    execFileSync('/bin/bash', ['-n', file])
    assert.doesNotMatch(read(file), /com\.(?!opentangle\.)[\w-]+\.clara-screen|\/Users\/|native\/install|launchctl/)
  }
  const notices = read(join(root, 'THIRD_PARTY_NOTICES.md'))
  assert.match(notices, /anomalyco\/hex/)
  assert.match(notices, /Copyright \(c\) 2026 Christopher Langton/)
  assert.match(notices, /Permission is hereby granted/)
})

test('dry run lists both DMG names and a signed-only appcast without logging signing inputs', () => {
  assert.deepEqual(dryRun({}), {
    version: '2.1.0', build: '47', arch: 'arm64', bundleId: 'com.opentangle.clara-screen', signing: 'adhoc',
    artifacts: ['clara-screen-2.1.0-macos-arm64.dmg', 'clara-screen-macos-arm64.dmg', 'clara-screen-2.1.0-macos-arm64.zip', 'SHA256SUMS'],
  })
  const signed = dryRun({ ...developerID, ARCH: 'universal', CLARA_SCREEN_BUNDLE_ID: 'org.example.screen' })
  assert.equal(signed.bundleId, 'org.example.screen')
  assert.equal(signed.signing, 'developer-id')
  assert.deepEqual(signed.artifacts, ['clara-screen-2.1.0-macos-universal.dmg', 'clara-screen-macos-universal.dmg',
    'clara-screen-2.1.0-macos-universal.zip', 'appcast.xml', 'SHA256SUMS'])
  assert.doesNotMatch(JSON.stringify(signed), /Example|test-profile/)
})

test('site and README link directly to the stable Apple silicon release asset', () => {
  const { artifacts } = dryRun(developerID)
  const releases = 'https://github.com/marcus/clara-screen/releases'
  const dmg = 'clara-screen-macos-arm64.dmg'
  assert.ok(artifacts.includes(dmg))
  const download = `${releases}/latest/download/${dmg}`
  const site = read(join(root, 'site/index.html'))
  const readme = read(join(root, 'README.md'))
  const cta = site.match(/<a\b[^>]*class="cta"[^>]*>/)?.[0]
  assert.ok(cta?.includes(`href="${download}"`))
  assert.ok(site.includes(`href="${releases}">All releases on GitHub`))
  assert.ok(readme.includes(`](${download})`))
  assert.ok(readme.includes(`[All releases on GitHub](${releases})`))
})

test('release rejects malformed metadata, incomplete credentials and ad hoc drafts before building', () => {
  for (const invalid of [{ VERSION: '../bad' }, { BUILD_NUMBER: '0' }, { ARCH: 'ppc' }, { CLARA_SCREEN_BUNDLE_ID: 'bad/id' },
    { APPLE_SIGNING_IDENTITY: 'Apple Development: Example' }, { APPLE_SIGNING_IDENTITY: 'Developer ID Application: Example' },
    { SPARKLE_KEYCHAIN_ACCOUNT: 'adhoc' }, { ...developerID, SPARKLE_FEED_URL: 'http://example.org/appcast.xml' },
    { ...developerID, SPARKLE_PUBLIC_ED_KEY: 'bad' }, { ...developerID, SPARKLE_GENERATE_APPCAST: 'missing-tool' }]) {
    assert.equal(spawnSync(release, ['--dry-run'], { env: { ...env, ...invalid } }).status, 2)
  }
  assert.equal(spawnSync(release, ['--draft'], { env }).status, 2)
})

test('macOS manifests preserve the accessory app and isolate JIT to Node', { skip: process.platform !== 'darwin' }, () => {
  const plist = (name: string) => JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', join(mac, name)], { encoding: 'utf8' }))
  const info = plist('Info.plist')
  assert.equal(info.CFBundleIdentifier, 'com.opentangle.clara-screen')
  assert.equal(info.CFBundleExecutable, 'clara-screen')
  assert.equal(info.LSUIElement, true)
  assert.equal(info.LSMinimumSystemVersion, '14.0')
  assert.deepEqual(plist('node.entitlements.plist'), { 'com.apple.security.cs.allow-jit': true, 'com.apple.security.cs.allow-unsigned-executable-memory': true })
})

test('the helper may ask a browser for a window: the entitlement, the sentence macOS shows, and both ways it is built', { skip: process.platform !== 'darwin' }, () => {
  const plist = (name: string) => JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', join(mac, name)], { encoding: 'utf8' }))
  // Under the hardened runtime macOS refuses an Apple event without this entitlement, and never asks the person.
  assert.deepEqual(plist('app.entitlements.plist'), { 'com.apple.security.automation.apple-events': true })
  assert.ok(read(release).includes('codesign "${sign[@]}" --entitlements "$here/app.entitlements.plist" "$app"'), 'the release signs the app with it')
  // Node keeps the entitlements it has and is not given this one: it sends no Apple event.
  assert.equal('com.apple.security.automation.apple-events' in plist('node.entitlements.plist'), false)
  // Without the sentence macOS refuses the request too. It says what the helper itself asks a browser for.
  const sentence = 'Clara Screen opens web pages for agents in a browser window of their own.'
  assert.ok(String(plist('Info.plist').NSAppleEventsUsageDescription).startsWith(sentence))
  // A helper built from source is given the sentence as well. It is not signed for the hardened runtime.
  const install = read(join(root, 'native/install'))
  assert.ok(install.includes(`plutil -insert NSAppleEventsUsageDescription -string "${sentence}" "$dest/Contents/Info.plist"`))
  assert.ok(install.includes('\n  codesign --force -s "$id" -i "$ident" "$dest"\n'), 'signed that way it would need the entitlement too')
})

test('source CLI prefers the system app, honors compact JSON and falls back to the user app', async t => {
  const home = mkdtempSync(join(tmpdir(), 'screen-setup-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const locations = { system: join(home, 'system'), user: join(home, 'user') }
  for (const location of ['user', 'system'] as const) {
    const helper = join(locations[location], 'Clara Screen.app/Contents/MacOS')
    mkdirSync(helper, { recursive: true })
    writeFileSync(join(helper, 'clara-screen'), `#!/bin/sh\nprintf '{\\n  "source": "${location}", "args": "%s"\\n}\\n' "$*"\n`, { mode: 0o755 })
    const output: string[] = []
    for (const args of [['setup', '--json'], ['launch-at-login', 'status']]) {
      assert.equal(await main([...args, '--compact'], line => output.push(line), assert.fail, locations), 0)
      assert.equal(output.pop(), JSON.stringify({ source: location, args: args.join(' ') }))
      // The same line without the flag when the reader is not a terminal, and the indented form on request.
      assert.equal(await main(args, line => output.push(line), assert.fail, locations), 0)
      assert.equal(output.pop(), JSON.stringify({ source: location, args: args.join(' ') }))
      assert.equal(await main([...args, '--pretty'], line => output.push(line), assert.fail, locations), 0)
      assert.equal(output.pop(), JSON.stringify({ source: location, args: args.join(' ') }, null, 2))
    }
  }
})

/** A stand-in for a program of the app's: it says which variables it was started with, by name, on one line. */
const NAMES = "/usr/bin/env | /usr/bin/sed -n 's/^\\([A-Za-z_][A-Za-z0-9_]*\\)=.*/\\1/p' | /usr/bin/sort | /usr/bin/tr '\\n' ' '"
/** What a shell that runs such a stand-in adds by itself. */
const SHELL_ADDS = ['_', 'PWD', 'SHLVL', 'OLDPWD']
/** What a host might carry: a token, the helper's own switch, and a variable that steers a runtime. */
const CARRIED = { FERRY_TIMETABLE_API_TOKEN: 'not-a-real-token', CLARA_SCREEN_NO_PROMPT: '1', NODE_OPTIONS: '--no-deprecation' }

test('setup starts the installed app\'s program with who the person is, and with nothing else that whoever runs the command carries', async t => {
  const home = mkdtempSync(join(tmpdir(), 'screen-setup-env-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const locations = { system: join(home, 'system'), user: join(home, 'user') }
  const helper = join(locations.system, 'Clara Screen.app/Contents/MacOS')
  mkdirSync(helper, { recursive: true })
  writeFileSync(join(helper, 'clara-screen'), `#!/bin/sh\nprintf '{"names":"%s"}\\n' "$(${NAMES})"\n`, { mode: 0o755 })
  // The app's program opens the app when it is not running, and the app keeps what it was started with: these
  // would reach every agent's helper.
  const before = Object.fromEntries(Object.keys(CARRIED).map(name => [name, process.env[name]]))
  Object.assign(process.env, CARRIED)
  t.after(() => { for (const [name, value] of Object.entries(before)) { if (value === undefined) delete process.env[name]; else process.env[name] = value } })
  const named = new Set([...Object.keys(launchEnvironment()), ...SHELL_ADDS])
  for (const args of [['setup', '--json'], ['setup'], ['launch-at-login', 'status']]) {
    const output: string[] = []
    assert.equal(await main([...args, '--compact'], line => output.push(line), assert.fail, locations), 0)
    const names = String(JSON.parse(output.pop()!).names).split(' ').filter(Boolean)
    assert.deepEqual(names.filter(name => !named.has(name)), [], args.join(' '))
    for (const name of Object.keys(CARRIED)) assert.equal(names.includes(name), false, `${args.join(' ')}: ${name}`)
    for (const name of ['HOME', 'USER', 'PATH']) assert.ok(names.includes(name), `${args.join(' ')}: ${name}`)
  }
})

test('the bundled launcher starts the app\'s program with an empty environment, and the command line tool with the one it was started in', { skip: process.platform !== 'darwin' }, t => {
  const home = mkdtempSync(join(tmpdir(), 'screen-bundle-env-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const contents = join(home, 'Clara Screen.app/Contents')
  for (const dir of ['Resources/bin', 'MacOS', 'Helpers']) mkdirSync(join(contents, dir), { recursive: true })
  const executable = join(contents, 'Resources/bin/clara-screen')
  copyFileSync(launcher, executable)
  for (const path of ['MacOS/clara-screen', 'Helpers/clara-screen-node']) writeFileSync(join(contents, path), `#!/bin/sh\n${NAMES}\n`, { mode: 0o755 })
  const carried = { HOME: home, PATH: '/usr/bin:/bin', ...CARRIED }
  const run = (...args: string[]) => execFileSync(executable, args, { env: carried, encoding: 'utf8' }).split(' ').filter(Boolean)
  // Setup, doctor and the login item go to the app's own program, which opens the app when it is not running.
  for (const args of [['setup', '--json'], ['doctor'], ['launch-at-login', 'status']]) {
    assert.deepEqual(run(...args).filter(name => !SHELL_ADDS.includes(name)), [], args.join(' '))
  }
  // Everything else is the command line tool, the caller's own program: it runs with what it was started with.
  const tool = run('mcp', '--caller', 'ferry')
  for (const name of Object.keys(carried)) assert.ok(tool.includes(name), name)
})

test('every process the helper starts is made in one place, which gives it a named environment', () => {
  const sources = join(root, 'native/Sources')
  // A process that is made any other way inherits what the helper was started with. `Process()` and the calls
  // under it, by name, in the helper's two targets.
  const starts = /\bProcess\s*\(\s*\)|\bProcess\.(?:init|run|launchedProcess)\b|\bNSTask\b|(?<![.\w])(?:posix_spawnp?|execv[pe]?|execl[pe]?|fork|vfork|popen|system)\s*\(/
  const made: string[] = []
  for (const target of ['ScreenCore', 'clara-screen']) {
    for (const file of readdirSync(join(sources, target), { recursive: true }) as string[]) {
      if (file.endsWith('.swift') && starts.test(read(join(sources, target, file)))) made.push(`${target}/${file}`)
    }
  }
  assert.deepEqual(made, ['ScreenCore/ChildEnvironment.swift'])
  // The one that is made there has its environment set before it is handed out, and the default is the named one.
  const one = read(join(sources, 'ScreenCore/ChildEnvironment.swift'))
  assert.match(one, /environment: \[String: String\] = named\(\)\) -> Process \{\n\s*let process = Process\(\)\n[\s\S]*?\n\s*process\.environment = environment\n\s*return process\n/)
  assert.equal(one.split('Process()').length - 1, 1)
  // Nothing in it reads the helper's own environment.
  assert.doesNotMatch(one, /ProcessInfo|getenv|environ\b/)
})

test('install-cli refuses translocated copies before creating a link', { skip: process.platform !== 'darwin' }, t => {
  const home = mkdtempSync(join(tmpdir(), 'screen-translocated-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const bin = join(home, 'AppTranslocation/test/d/Clara Screen.app/Contents/Resources/bin')
  mkdirSync(bin, { recursive: true })
  const executable = join(bin, 'clara-screen')
  copyFileSync(launcher, executable)
  const result = spawnSync(executable, ['install-cli'], { env: { HOME: home }, encoding: 'utf8' })
  assert.equal(result.status, 1)
  assert.match(JSON.parse(result.stdout).error, /Move Clara Screen.app to .*Applications first/)
  assert.throws(() => realpathSync(join(home, '.local')), { code: 'ENOENT' })
})

test('bundled launcher resolves paths with spaces, forwards args and preserves an existing tool', { skip: process.platform !== 'darwin' }, t => {
  const home = mkdtempSync(join(tmpdir(), 'screen-bundle-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const contents = join(home, 'Clara Screen.app/Contents')
  for (const dir of ['Resources/bin', 'MacOS', 'Helpers']) mkdirSync(join(contents, dir), { recursive: true })
  const executable = join(contents, 'Resources/bin/clara-screen')
  copyFileSync(launcher, executable)
  for (const path of ['MacOS/clara-screen', 'Helpers/clara-screen-node']) {
    writeFileSync(join(contents, path), '#!/bin/sh\nprintf "%s\\n" "$0" "$@"\n', { mode: 0o755 })
  }
  const run = (file: string, ...args: string[]) => execFileSync(file, args, { env: { HOME: home, PATH: '/usr/bin:/bin' }, encoding: 'utf8' })
  const link = join(home, '.local/bin/clara-screen')
  assert.equal(JSON.parse(run(executable, 'install-cli')).installed, true)
  assert.equal(JSON.parse(run(link, 'install-cli')).alreadyLinked, true)
  const resolved = realpathSync(contents)
  assert.equal(run(link, 'setup', '--json'), resolved + '/MacOS/clara-screen\nsetup\n--json\n')
  assert.equal(run(link, 'mcp', '--caller', 'two words'), resolved + '/Helpers/clara-screen-node\n' + resolved + '/Resources/cli/packages/cli/src/cli.ts\nmcp\n--caller\ntwo words\n')
  unlinkSync(link)
  writeFileSync(link, 'existing')
  assert.equal(spawnSync(executable, ['install-cli'], { env: { HOME: home } }).status, 1)
  assert.equal(read(link), 'existing')
})

test('native/install refuses to overwrite a mismatched bundle ID or LaunchAgent without --migrate', { skip: process.platform !== 'darwin' }, t => {
  const installer = join(root, 'native/install')
  execFileSync('/bin/bash', ['-n', installer])
  const home = mkdtempSync(join(tmpdir(), 'screen-install-guard-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const fakeBin = join(home, 'bin')
  mkdirSync(fakeBin, { recursive: true })
  writeFileSync(join(fakeBin, 'swift'), '#!/bin/sh\necho unexpected-swift-build >&2\nexit 99\n', { mode: 0o755 })
  const guardEnv = { HOME: home, PATH: `${fakeBin}:/usr/bin:/bin` }

  // 1. Existing signed bundle with a different identifier.
  const app = join(home, 'Applications/Clara Screen.app')
  mkdirSync(join(app, 'Contents/MacOS'), { recursive: true })
  writeFileSync(join(app, 'Contents/Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>org.example.existing-screen</string>
  <key>CFBundleExecutable</key><string>clara-screen</string>
  <key>CFBundlePackageType</key><string>APPL</string>
</dict></plist>`)
  writeFileSync(join(app, 'Contents/MacOS/clara-screen'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  execFileSync('/usr/bin/codesign', ['--force', '-s', '-', '-i', 'org.example.existing-screen', app])

  const idMismatch = spawnSync(installer, ['--no-restart'], { env: guardEnv, encoding: 'utf8' })
  assert.equal(idMismatch.status, 1)
  assert.match(idMismatch.stderr, /CLARA_SCREEN_BUNDLE_ID=org\.example\.existing-screen/)
  assert.doesNotMatch(idMismatch.stderr, /unexpected-swift-build/)

  // 2. Competing LaunchAgent pointing at the same app path.
  const agents = join(home, 'Library/LaunchAgents')
  mkdirSync(agents, { recursive: true })
  writeFileSync(join(agents, 'org.example.other-screen.plist'), `<plist><dict><key>Program</key><string>${app}/Contents/MacOS/clara-screen</string></dict></plist>`)

  const agentMismatch = spawnSync(installer, ['--no-restart'], { env: guardEnv, encoding: 'utf8' })
  assert.equal(agentMismatch.status, 1)
  assert.match(agentMismatch.stderr, /CLARA_SCREEN_BUNDLE_ID=org\.example\.other-screen/)
  assert.doesNotMatch(agentMismatch.stderr, /unexpected-swift-build/)

  // 3. Existing Developer ID authority refuses ad-hoc signing without --migrate (requires -dvv for Authority=).
  unlinkSync(join(agents, 'org.example.other-screen.plist'))
  writeFileSync(join(fakeBin, 'codesign'), '#!/bin/sh\nprintf "Identifier=com.opentangle.clara-screen\\n" >&2\n[ "$1" = "-dvv" ] && printf "Authority=Developer ID Application: Example Team (EX12345678)\\n" >&2\n', { mode: 0o755 })
  const authMismatch = spawnSync(installer, ['--no-restart'], { env: guardEnv, encoding: 'utf8' })
  assert.equal(authMismatch.status, 1)
  assert.match(authMismatch.stderr, /CLARA_SCREEN_SIGN_ID="Developer ID Application: Example Team \(EX12345678\)"/)
  assert.doesNotMatch(authMismatch.stderr, /unexpected-swift-build/)
})
