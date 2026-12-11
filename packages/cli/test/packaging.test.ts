import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const mac = join(root, 'packaging/macos')
const release = join(mac, 'release.sh')
const launcher = join(mac, 'clara-screen')
const env = { PATH: process.env.PATH, HOME: process.env.HOME, VERSION: '2.1.0', BUILD_NUMBER: '47' }
const read = (path: string) => readFileSync(path, 'utf8')

test('release shell syntax, public identifiers and license attribution', () => {
  for (const file of [release, launcher, join(root, 'scripts/package-cli.sh')]) {
    execFileSync('/bin/bash', ['-n', file])
    assert.doesNotMatch(read(file), /com\.marcus\.|\/Users\/|native\/install|launchctl/)
  }
  const notices = read(join(root, 'THIRD_PARTY_NOTICES.md'))
  assert.match(notices, /anomalyco\/hex/)
  assert.match(notices, /Copyright \(c\) 2026 Christopher Langton/)
  assert.match(notices, /Permission is hereby granted/)
})

test('dry run describes both archives and never logs signing inputs', () => {
  const run = (opts: Record<string, string>) => JSON.parse(execFileSync(release, ['--dry-run'], { env: { ...env, ...opts }, encoding: 'utf8' }))
  assert.deepEqual(run({}), {
    version: '2.1.0', build: '47', arch: 'arm64', bundleId: 'com.opentangle.clara-screen', signing: 'adhoc',
    artifacts: ['clara-screen-2.1.0-macos-arm64.dmg', 'clara-screen-2.1.0-macos-arm64.zip', 'SHA256SUMS'],
  })
  const signed = run({ ARCH: 'universal', CLARA_SCREEN_BUNDLE_ID: 'org.example.screen', APPLE_SIGNING_IDENTITY: 'Developer ID Application: Example', APPLE_NOTARY_PROFILE: 'test-profile' })
  assert.equal(signed.bundleId, 'org.example.screen')
  assert.equal(signed.signing, 'developer-id')
  assert.match(signed.artifacts[0], /-universal\.dmg$/)
  assert.doesNotMatch(JSON.stringify(signed), /Example|test-profile/)
})

test('release rejects malformed metadata, incomplete credentials and ad hoc drafts before building', () => {
  for (const invalid of [{ VERSION: '../bad' }, { BUILD_NUMBER: '0' }, { ARCH: 'ppc' }, { CLARA_SCREEN_BUNDLE_ID: 'bad/id' },
    { APPLE_SIGNING_IDENTITY: 'Apple Development: Example' }, { APPLE_SIGNING_IDENTITY: 'Developer ID Application: Example' }]) {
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
  assert.deepEqual(plist('node.entitlements.plist'), { 'com.apple.security.cs.allow-jit': true })
})

test('source CLI forwards setup --json to the installed helper without opening an app', t => {
  const home = mkdtempSync(join(tmpdir(), 'screen-setup-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const helper = join(home, 'Applications/Clara Screen.app/Contents/MacOS')
  mkdirSync(helper, { recursive: true })
  writeFileSync(join(helper, 'clara-screen'), '#!/bin/sh\n[ "$*" = "setup --json" ] || exit 2\necho \'{"ready":true}\'\n', { mode: 0o755 })
  const result = execFileSync(process.execPath, [join(root, 'packages/cli/src/cli.ts'), 'setup', '--json'], { env: { ...env, HOME: home }, encoding: 'utf8' })
  assert.deepEqual(JSON.parse(result), { ready: true })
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
