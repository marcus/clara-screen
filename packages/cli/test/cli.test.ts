import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { connect, createServer as createSocketServer } from 'node:net'
import type { AddressInfo } from 'node:net'
import type { Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { PassThrough, Readable, Writable } from 'node:stream'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { CapabilityRegistry, DesktopSession } from '../../core/src/index.ts'
import type { Runtime } from '../src/mcp.ts'
import { rmSync } from 'node:fs'
import { headlessChrome, needsChrome } from '../../core/test/headless-chrome.ts'
import { readMenuBar } from '../../core/test/menu-bar.ts'
import { pointerModel } from '../../core/test/pointer-model.ts'
import { ACT_KINDS, CdpBackend, INTENT_VERBS, refusalFromHelper, OffHelperPort, ScreenRefusal, VlaBackend, callerColour, decodeVla, encodeVla, openerMark, parseAxText, shown } from '../../core/src/index.ts'
import type { BlockerInfo, HelperEvent, HelperPort, HelperReply, HelperState, Intent } from '../../core/src/index.ts'
import { COMMAND_OPTIONS, main, toolCall } from '../src/cli.ts'
import { installSkill } from '../src/install-skill.ts'
import { MAX_BATCH_REPLY_BYTES, MCP_PROTOCOL_VERSIONS, McpServer, OptionError, RUNTIME_OPTIONS, SERVER_OPTIONS, SERVER_USAGE, TOOLS, TOOL_TABLE, callTool, createRuntime, defaultShotsPath, runtimeOptionsFromArgv, serveStdio, serverOptionsFromArgv, toolFailed } from '../src/mcp.ts'

const here = dirname(fileURLToPath(import.meta.url))
const CLI = join(here, '../src/cli.ts'), MCP = join(here, '../src/mcp.ts')
const scratch = mkdtempSync(join(tmpdir(), 'cs-cli-'))
after(() => rmSync(scratch, { recursive: true, force: true }))
// A policy file of our own, so a real one in the home folder never decides a test.
const POLICY = join(scratch, 'policy.json')
writeFileSync(POLICY, JSON.stringify({ version: 1, bundles: { 'com.apple.Notes': 'look' } }))
const SHOT = join(scratch, 'shot.jpg')
writeFileSync(SHOT, Buffer.from([0xff, 0xd8, 0xff, 0xd9]))
// Shot ids stay in memory unless a test names a file of its own: nothing here writes to the home folder.
process.env.CLARA_SCREEN_SHOTS_FILE = 'off'
// Whoever runs the tests may have told their own server to send the text alone. The servers here send both copies.
delete process.env.CLARA_SCREEN_STRUCTURED_CONTENT
// Or to take a picture after every act. Here a test says so when it wants one.
delete process.env.CLARA_SCREEN_AFTER_SHOT
// Nothing here may reach a real screen: the helper is off for every process we start.
const ENV = { ...process.env, HOME: scratch, CLARA_SCREEN_SOCKET: 'off', CLARA_SCREEN_SHOTS_FILE: 'off', CLARA_SCREEN_POLICY: POLICY, CLARA_SCREEN_VLA_URLS: '', CLARA_SCREEN_CDP_URL: '', CLARA_SCREEN_CALLER: '', CLARA_SCREEN_AUDIT: '' }
const refusedAs = (code: string) => (e: unknown) => e instanceof ScreenRefusal && e.code === code
const OFF = ['--socket', 'off', '--policy', POLICY]

/**
 * Runs a call on a clock the test moves, after `t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })`. What is
 * pending settles, the clock goes on 50 ms, and so on until the call answers: a second of waiting takes no time, and
 * each look of a wait lands on the millisecond it is due.
 */
async function onClock<T>(t: { mock: { timers: { tick(ms: number): void } } }, call: Promise<T>): Promise<T> {
  let done = false
  const settled = call.finally(() => { done = true })
  settled.catch(() => {})
  for (let ms = 0; !done && ms < 120_000; ms += 50) {
    for (let turn = 0; turn < 3; turn++) await new Promise<void>(resolve => setImmediate(resolve))
    if (!done) t.mock.timers.tick(50)
  }
  return settled
}

/** Runs the CLI in this process and collects what it printed. */
async function run(...argv: string[]): Promise<{ code: number; out: string; err: string; json: any }> {
  const out: string[] = [], err: string[] = []
  const code = await main(argv, line => out.push(line), line => err.push(line))
  const text = out.join('\n')
  let json: unknown
  try { json = JSON.parse(text) } catch { json = undefined }
  return { code, out: text, err: err.join('\n'), json }
}

/**
 * Runs a command line that must be refused as it is read, where it can do nothing should that refusal ever be lost:
 * no installed app for `setup` or `launch-at-login` to start, and a surface on which `open` and `quit` have no
 * launcher. On this surface's default they would ask the real one for the app that was named.
 */
async function runRefused(...argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [], err: string[] = [], nowhere = join(scratch, 'no-apps')
  const code = await main([...OFF, '--surface', 'headless-cdp', ...argv], line => out.push(line), line => err.push(line), { system: nowhere, user: nowhere })
  return { code, out: out.join('\n'), err: err.join('\n') }
}

/** Runs the real file with node, the way a person or an agent would. */
function shell(file: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise(resolve => execFile(process.execPath, [file, ...args], { env: ENV, timeout: 20_000 }, (error, stdout, stderr) => resolve({ code: error ? Number((error as { code?: number }).code ?? 1) : 0, stdout, stderr })))
}

test('the CLI exits cleanly when the stdout reader closes early', async () => {
  const child = spawn(process.execPath, [CLI, 'tools'], { env: ENV, timeout: 20_000 })
  // Close before the first write, even when the entire response fits in the pipe buffer.
  child.stdout.destroy()
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
  const code = await new Promise<number | null>((resolve, reject) => {
    child.on('error', reject)
    child.on('close', resolve)
  })
  assert.equal(stderr, '')
  assert.equal(code, 0)
})

class MemoryHelper implements HelperPort {
  allowEvents = false
  calls: { op: string; fields: Record<string, any> }[] = []
  /** Windows that appear later, as an app that was just started would. */
  extraWindows: Record<string, unknown>[] = []
  /** What the helper said when the port connected. It reads `paste: false` on an act, as every one since the field does. */
  hello: Record<string, unknown> = { helper_version: '1.0.0', build_version: 'a123def', grants: { ax: true, screen: true }, armed: true, locked: false, capabilities: { act_no_paste: true } }
  async request(op: string, fields: Record<string, unknown> = {}): Promise<HelperReply> {
    this.calls.push({ op, fields })
    const f = fields as Record<string, any>
    if (op === 'hello') return this.hello
    if (op === 'windows') return { windows: [...this.extraWindows, { window: 11, bundle: 'com.apple.Mail', app: 'Mail', title: 'Inbox', frame: { x: 0, y: 0, width: 800, height: 600 }, onscreen: true }, { window: 12, bundle: 'com.apple.Notes', app: 'Notes', title: 'Notes', frame: { x: 0, y: 0, width: 600, height: 400 }, onscreen: true }] }
    if (op === 'ax_tree') return { text: 'e1 AXWindow "Inbox"\n  e3 AXButton "Save" press', refs: 2, truncated: false, window: f.window, generation: 1 }
    if (op === 'capture') return { path: SHOT, size: { width: 1600, height: 1200 }, scale: 2, frame: { x: 0, y: 0, width: 800, height: 600 }, window: f.target.window, generation: 1 }
    if (op === 'read_text') return { window: f.window, rect: f.rect ?? { x: 0, y: 0, width: 800, height: 600 }, scale: 2, lines: [['Harbour', 20, 30, 64, 16, 1], ['07:40', 120, 30, 40, 16, 0.5]], generation: 1, ms: 12 }
    if (op === 'stream_start') return { stream: 'S', window: f.window, roi: f.roi, frame: { x: 0, y: 0, width: 800, height: 600 }, width: 800, height: 600 }
    if (op === 'stream_frame') return { seq: 1, jpeg_base64: '/9j/2Q==' }
    if (op === 'act') { if (f.method === 'event' && !this.allowEvents) throw new ScreenRefusal('needs_foreground', 'the window is covered', { retryable: true }); return { method_used: f.method ?? 'auto' } }
    return {}
  }
  state(): HelperState { return { connected: true, socket: 'memory', hello: this.hello } }
  onEvent(_listener: (e: HelperEvent) => void): () => void { return () => {} }
  of(op: string): Record<string, any>[] { return this.calls.filter(c => c.op === op).map(c => c.fields) }
}

const runtime = async (extra: object = {}) => {
  const helper = new MemoryHelper()
  return { helper, rt: await createRuntime({ helper, policyPath: POLICY, caller: 'tester', ...extra }) }
}

// CLI

test('help, version and tools need no helper, and a bad command line exits 2', async () => {
  const help = await run('help')
  assert.equal(help.code, 0)
  for (const word of ['install-skill', 'health', 'policy show|profiles|check', 'windows', 'look', 'ax', 'intent', 'vla-check', '--vla-url']) assert.ok(help.out.includes(word), word)
  for (const word of ['intent <click|drag|set_field|menu|scroll_until|choose>', 'intent choose --target "Deck" --text "Upper deck"', 'act action --name choose --text "Upper deck"', 'set_field does not set one']) assert.ok(help.out.includes(word), word)
  // What choose promises is in the help: already means that nothing was sent, a list read in part is not a miss, and one approval covers a route.
  for (const word of ['nothing was sent)', 'error.detail.reason is options_unread', 'not_found with candidates', 'One approval per route covers what the route', 'a focus, the keys, the presses, a click and the Escape']) assert.ok(help.out.includes(word), word)
  // And what an act and an intent say of their input: on the reply, and on a refusal.
  for (const word of ['sent on the reply, and error.sent on a refusal, say whether any input went into the app', 'true or no sent means read the window first']) assert.ok(help.out.includes(word), word)
  // And what false leaves out, which is not input: a caller is not told that the window is as it was.
  for (const word of ['false is about input alone: the window may have come forward', 'None of those is input', 'A write the app answered is input, whether or not the app then shows it']) assert.ok(help.out.includes(word), word)
  assert.equal((await run('--help')).code, 0)
  assert.match((await run('version')).out, /^\d+\.\d+\.\d+$/)
  const tools = await run('tools', '--compact')
  assert.deepEqual(tools.json.tools.map((t: { name: string }) => t.name), TOOLS.map(t => t.name))

  const none = await run()
  assert.deepEqual([none.code, none.out], [2, ''])
  assert.match(none.err, /Usage: clara-screen/)
  const unknown = await run(...OFF, 'teleport')
  assert.equal(unknown.code, 2)
  assert.match(unknown.err, /unknown command teleport/)
  assert.equal((await run(...OFF, 'intent')).code, 2)
  assert.equal((await run(...OFF, 'look', '--window')).code, 2)
  assert.equal((await run(...OFF, 'look', '--window', 'eleven')).code, 2)
  assert.equal((await run(...OFF, 'call', 'desktop_windows', '--args', '{nope')).code, 2)
})

const skillPath = (home: string, harness: string) => join(home, '.' + harness, 'skills', 'clara-screen', 'SKILL.md')
const skillSource = readFileSync(join(here, '../../../skills/clara-screen/SKILL.md'), 'utf8')

test('install-skill lists all paths without writing and detects existing directories or falls back to agents', () => {
  const home = mkdtempSync(join(scratch, 'skill home '))
  const names = ['claude', 'codex', 'cursor', 'agents']
  assert.deepEqual(installSkill({ home, list: true }).results,
    names.map(harness => ({ harness, path: skillPath(home, harness), status: 'missing' })))
  assert.deepEqual(installSkill({ home, dryRun: true }).results, [
    { harness: 'agents', path: skillPath(home, 'agents'), status: 'would-install' },
  ])
  assert.deepEqual(readdirSync(home), [])
  assert.equal(installSkill({ home }).results[0]!.status, 'installed')
  assert.equal(readFileSync(skillPath(home, 'agents'), 'utf8'), skillSource)
  mkdirSync(join(home, '.cursor'))
  writeFileSync(join(home, '.claude'), 'ordinary file')
  assert.deepEqual(installSkill({ home }).results.map(r => [r.harness, r.status]), [
    ['cursor', 'installed'], ['agents', 'unchanged'],
  ])
  assert.equal(existsSync(join(home, '.codex')), false)
})

test('install-skill discovers an in-home harness link and installs into its real directory', () => {
  const home = mkdtempSync(join(scratch, 'skill-'))
  const dotfiles = join(home, 'dotfiles')
  mkdirSync(join(dotfiles, '.claude'), { recursive: true })
  symlinkSync('dotfiles/.claude', join(home, '.claude'))
  const path = skillPath(home, 'claude')
  assert.deepEqual(installSkill({ home, dryRun: true }).results, [{ harness: 'claude', path, status: 'would-install' }])
  assert.equal(existsSync(path), false)
  assert.deepEqual(installSkill({ home }).results, [{ harness: 'claude', path, status: 'installed' }])
  assert.equal(readFileSync(skillPath(dotfiles, 'claude'), 'utf8'), skillSource)
  assert.equal(installSkill({ home, list: true }).results[0]!.status, 'current')
  assert.equal(installSkill({ home }).results[0]!.status, 'unchanged')
})

test('install-skill skips harness links that escape home, even through another link or with --force', () => {
  const home = mkdtempSync(join(scratch, 'skill-'))
  const outside = home + '-outside'
  mkdirSync(outside)
  symlinkSync(outside, join(home, 'dotfiles'))
  symlinkSync('dotfiles', join(home, '.claude'))
  assert.deepEqual(installSkill({ home }).results.map(r => [r.harness, r.status]), [['claude', 'skipped']])
  assert.equal(installSkill({ home, harnesses: ['claude'], force: true }).results[0]!.status, 'skipped')
  assert.equal(installSkill({ home, list: true }).results[0]!.status, 'skipped')
  assert.deepEqual(readdirSync(outside), [])
})

test('install-skill rejects linked receipts even under a valid harness link', () => {
  const home = mkdtempSync(join(scratch, 'skill-'))
  const path = skillPath(home, 'claude')
  mkdirSync(join(home, 'config'))
  symlinkSync('config', join(home, '.claude'))
  mkdirSync(dirname(path), { recursive: true })
  const local = join(home, 'checksum')
  writeFileSync(local, 'local')
  symlinkSync(local, join(dirname(path), '.clara-screen.sha256'))
  assert.equal(installSkill({ home, force: true }).results[0]!.status, 'skipped')
  assert.equal(existsSync(path), false)
  assert.equal(readFileSync(local, 'utf8'), 'local')
})

test('install-skill updates a previous managed version and preserves foreign files and links', () => {
  const home = mkdtempSync(join(scratch, 'skill-'))
  const old = skillPath(home, 'codex'), local = skillPath(home, 'cursor')
  mkdirSync(dirname(old), { recursive: true })
  mkdirSync(dirname(local), { recursive: true })
  writeFileSync(old, 'older version')
  writeFileSync(join(dirname(old), '.clara-screen.sha256'), createHash('sha256').update('older version').digest('hex'))
  writeFileSync(local, 'my own skill')
  mkdirSync(join(home, '.claude'))
  symlinkSync(join(home, '.cursor', 'skills'), join(home, '.claude', 'skills'))
  const link = skillPath(home, 'agents')
  mkdirSync(dirname(link), { recursive: true })
  symlinkSync(local, link)
  assert.deepEqual(installSkill({ home, list: true }).results.map(r => r.status), ['skipped', 'outdated', 'modified', 'skipped'])
  assert.deepEqual(installSkill({ home, all: true }).results.map(r => r.status), ['skipped', 'updated', 'skipped', 'skipped'])
  assert.equal(readFileSync(old, 'utf8'), skillSource)
  assert.equal(readFileSync(local, 'utf8'), 'my own skill')
  assert.deepEqual(installSkill({ home, harnesses: ['claude', 'agents'], force: true }).results.map(r => r.status), ['skipped', 'skipped'])
  assert.equal(readFileSync(local, 'utf8'), 'my own skill')
})

test('install-skill only adopts an identical unmanaged copy on a real install', () => {
  const home = mkdtempSync(join(scratch, 'skill-'))
  const path = skillPath(home, 'codex'), receipt = join(dirname(path), '.clara-screen.sha256')
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, skillSource)
  assert.equal(installSkill({ home, dryRun: true }).results[0]!.status, 'unchanged')
  assert.equal(existsSync(receipt), false)
  assert.equal(installSkill({ home }).results[0]!.status, 'unchanged')
  assert.equal(readFileSync(receipt, 'utf8').trim(), createHash('sha256').update(skillSource).digest('hex'))
})

test('install-skill rejects invalid requests before creating any directories', async () => {
  const home = mkdtempSync(join(scratch, 'skill-'))
  for (const args of [['--harness', 'claude,typo'], ['--harness', ''], ['--all', '--harness', 'agents'],
    ['--list', '--dry-run'], ['--force=0'], ['--socket', '--dry-run'], ['--harnes', 'cursor'], ['cursor']]) {
    const result = await run('install-skill', '--home', home, ...args)
    assert.equal(result.code, 2, args.join(' '))
  }
  assert.deepEqual(readdirSync(home), [])
})

test('install-skill CLI previews, installs selected harnesses or all, and replaces edits only with --force', async () => {
  const home = mkdtempSync(join(scratch, 'skill home '))
  const invoke = async (...args: string[]) => {
    const result = await shell(CLI, ['install-skill', '--home', home, '--compact', ...args])
    assert.equal(result.code, 0, result.stderr)
    const report = JSON.parse(result.stdout)
    assert.equal(report.ok, true)
    return report.results.map((r: { harness: string; status: string }) => [r.harness, r.status])
  }
  const pair = ['--harness', 'claude,codex']
  assert.deepEqual(await invoke(...pair, '--dry-run'), [['claude', 'would-install'], ['codex', 'would-install']])
  assert.deepEqual(readdirSync(home), [])
  assert.deepEqual(await invoke(...pair), [['claude', 'installed'], ['codex', 'installed']])
  assert.deepEqual(await invoke('--list'), [['claude', 'current'], ['codex', 'current'], ['cursor', 'missing'], ['agents', 'missing']])
  assert.deepEqual(await invoke('--all'), [['claude', 'unchanged'], ['codex', 'unchanged'], ['cursor', 'installed'], ['agents', 'installed']])
  for (const name of ['claude', 'codex', 'cursor', 'agents']) assert.equal(readFileSync(skillPath(home, name), 'utf8'), skillSource)
  const path = skillPath(home, 'claude')
  writeFileSync(path, skillSource + 'Local edits\n')
  assert.deepEqual(await invoke(...pair), [['claude', 'skipped'], ['codex', 'unchanged']])
  assert.deepEqual(await invoke('--harness=claude', '--force', '--dry-run'), [['claude', 'would-update']])
  assert.equal(readFileSync(path, 'utf8'), skillSource + 'Local edits\n')
  assert.deepEqual(await invoke('--harness=claude', '--force'), [['claude', 'updated']])
  assert.equal(readFileSync(path, 'utf8'), skillSource)
})

test('policy show, profiles and check print the engine\'s answers as JSON', async () => {
  const profiles = await run(...OFF, 'policy', 'profiles')
  assert.equal(profiles.code, 0)
  assert.deepEqual(profiles.json.profiles.map((p: { name: string }) => p.name), ['readonly', 'supervised', 'concurrent', 'unattended'])
  assert.equal(profiles.json.profiles[2].effects['act.sensitive'], 'prompt')

  const show = await run(...OFF, 'policy', 'show', '--caller', 'agent-7')
  assert.deepEqual([show.json.caller, show.json.profile.name, show.json.source, show.json.file], ['agent-7', 'concurrent', 'default', POLICY])
  assert.deepEqual(show.json.bundles, [{ bundle: 'com.apple.Notes', access: 'look', source: 'set' }], 'the rules in the file')
  // The built-in hidden list by its keys alone: 14 entries in under 500 bytes, where a rule object each took 1,400.
  assert.equal(show.json.builtinHidden.length, 14)
  for (const key of ['com.1password.*', 'com.apple.Passwords', 'com.apple.AuthenticationServices*']) assert.ok(show.json.builtinHidden.includes(key), key)
  assert.ok(JSON.stringify(show.json.builtinHidden).length < 500)
  assert.equal((await run(...OFF, '--profile', 'readonly', 'policy', 'show')).json.profile.name, 'readonly')

  const idle = await run(...OFF, 'policy', 'check', '--class', 'act.foreground', '--bundle', 'com.apple.Mail', '--user-idle', '--compact')
  // Decided on what the command says and with no window: the reply names what that left out.
  assert.deepEqual(idle.json, { effect: 'allow', reason: 'the default profile (concurrent) allows act.foreground', profile: 'concurrent', matchedRule: 'profile:concurrent:act.foreground', requireApproval: false, leftOut: ['window', 'userActivity'] })
  assert.equal(idle.out.includes('\n'), false, '--compact is one line')
  // One line is also what a reader that is not a terminal gets unasked. --pretty asks for the indented form.
  const check = [...OFF, 'policy', 'check', '--class', 'act.foreground', '--bundle', 'com.apple.Mail', '--user-idle']
  const indented = JSON.stringify(idle.json, null, 2)
  assert.equal((await run(...check)).out, idle.out)
  assert.equal((await run(...check, '--pretty')).out, indented)
  assert.equal((await run(...check, '--compact=false')).out, indented, 'an explicit no to --compact is still the indented form')
  assert.equal((await run(...check, '--pretty=false')).out, idle.out)
  // At a terminal the indented form is the default, and --compact means what it always did.
  const atTerminal = async (...argv: string[]) => { const out: string[] = []; assert.equal(await main(argv, line => out.push(line), assert.fail, undefined, true), 0); return out.join('\n') }
  assert.equal(await atTerminal(...check), indented)
  assert.equal(await atTerminal(...check, '--compact'), idle.out)
  assert.equal(await atTerminal(...check, '--pretty=false'), idle.out)
  const both = await run(...check, '--compact', '--pretty')
  assert.deepEqual([both.code, both.out, both.err.split('\n')[0]], [2, '', 'clara-screen: choose --compact or --pretty'])
  const active = await run(...OFF, 'policy', 'check', '--class', 'act.foreground', '--bundle', 'com.apple.Mail', '--user-active')
  assert.deepEqual([active.json.effect, active.json.code], ['deny', 'user_active'])
  const look = await run(...OFF, 'policy', 'check', '--class', 'act.background', '--bundle', 'com.apple.Notes')
  assert.deepEqual([look.json.effect, look.json.code], ['deny', 'look_only'])
  const hidden = await run(...OFF, 'policy', 'check', '--class', 'observe.pixels', '--bundle', 'com.1password.1password')
  assert.equal(hidden.json.code, 'hidden_app')
  const readonly = await run(...OFF, '--profile', 'readonly', 'policy', 'check', '--class', 'act.background', '--bundle', 'com.apple.Mail')
  assert.equal(readonly.json.code, 'policy_denied')
  // A preview decides as the act would: any act class on a consent, password or Gatekeeper prompt is act.sensitive. Reads are not.
  for (const actionClass of ['act.background', 'act.foreground']) {
    const prompt = await run(...OFF, 'policy', 'check', '--class', actionClass, '--bundle', 'com.apple.UserNotificationCenter', '--user-idle')
    assert.deepEqual([prompt.json.effect, prompt.json.matchedRule, prompt.json.requireApproval], ['prompt', 'profile:concurrent:act.sensitive', true], actionClass)
  }
  assert.equal((await run(...OFF, 'policy', 'check', '--class', 'observe.ax', '--bundle', 'com.apple.UserNotificationCenter')).json.matchedRule, 'profile:concurrent:observe.ax')
  assert.equal((await run(...OFF, '--profile', 'unattended', 'policy', 'check', '--class', 'act.background', '--bundle', 'com.apple.coreservices.uiagent')).json.matchedRule, 'profile:unattended:act.sensitive')

  const bad = await run(...OFF, 'policy', 'check', '--class', 'act.everything')
  assert.deepEqual([bad.code, bad.json.error.code], [1, 'bad_request'])
  const noProfile = await run(...OFF, '--profile', 'cowboy', 'policy', 'show')
  assert.deepEqual([noProfile.code, noProfile.json.error.code], [1, 'bad_config'])
})

test('a policy check for a window is decided as a call on that window is, and a check without one says what it left out', async () => {
  const { helper, rt } = await runtime()
  const check = async (args: object) => await callTool(rt, 'desktop_policy', { action: 'check', ...args }) as Record<string, unknown>
  // Notes is look-only in the policy file. A check that names no app says allow for a read, and what it went without.
  const bare = await check({ actionClass: 'observe.pixels' })
  assert.deepEqual([bare.effect, bare.leftOut], ['allow', ['app', 'window']])
  // For the window the answer is the call's: the act is refused there, and nothing was left out.
  const notes = await check({ actionClass: 'act.background', window: 12 })
  assert.deepEqual([notes.effect, notes.code, notes.matchedRule, 'leftOut' in notes], ['deny', 'look_only', 'bundle:com.apple.Notes:look', false])
  await assert.rejects(callTool(rt, 'desktop_act', { act: 'press', window: 12, target: { ref: 'e3' } }), refusedAs('look_only'))
  // The foreground: this server's helper asks the person itself, so policy lets the act through to it. Named by
  // its app alone, the check goes by what it is told of the person, which is nothing here, and says so.
  const front = await check({ actionClass: 'act.foreground', window: 11 })
  assert.deepEqual([front.effect, front.matchedRule, 'leftOut' in front], ['allow', 'profile:concurrent:act.foreground', false])
  const named = await check({ actionClass: 'act.foreground', bundle: 'com.apple.Mail' })
  assert.deepEqual([named.effect, named.code, named.leftOut], ['deny', 'user_active', ['window', 'userActivity']])
  // A window takes neither beside it, and one that is not there is refused as a call on it is.
  await assert.rejects(check({ actionClass: 'act.background', window: 12, bundle: 'com.apple.Notes' }), /leave out bundle and userActive, or leave out window/)
  await assert.rejects(check({ actionClass: 'act.foreground', window: 11, userActive: false }), refusedAs('bad_request'))
  await assert.rejects(check({ actionClass: 'act.background', window: 99 }), refusedAs('no_window'))
  await assert.rejects(check({ actionClass: 'act.background', window: 'front' }), refusedAs('bad_request'))
  // Nothing was sent and nothing is held for a check.
  assert.deepEqual([helper.of('act').length, helper.of('lease_set').length], [0, 0])
  rt.session.close()

  // From the command line the window goes to the tool as a number, and no word stands in for one.
  assert.deepEqual(toolCall(['policy', 'check'], { class: 'act.background', window: '12' }), { name: 'desktop_policy', args: { action: 'check', actionClass: 'act.background', window: 12 } })
  const worded = await run(...OFF, 'policy', 'check', '--class', 'act.background', '--window', 'foreground')
  assert.deepEqual([worded.code, worded.out, worded.err.split('\n')[0]], [2, '', 'clara-screen: --window must be a number'])
  // With no helper a window cannot be read, and the check says so as a call on it does.
  const off = await run(...OFF, 'policy', 'check', '--class', 'act.background', '--window', '12')
  assert.deepEqual([off.code, off.json.error.code], [1, 'unavailable'])
})

test('a policy file with an app rule that cannot be read answers no check, where it used to answer allow', async () => {
  const path = join(scratch, 'unreadable-rule.json')
  writeFileSync(path, JSON.stringify({ version: 1, bundles: { 'com.*.vault': 'hidden' } }))
  const check = await run('--socket', 'off', '--policy', path, 'policy', 'check', '--class', 'observe.pixels', '--bundle', 'com.example.vault')
  assert.deepEqual([check.code, check.json.error.code, check.json.effect], [1, 'bad_config', undefined])
  assert.equal(check.json.error.message, 'app rule "com.*.vault" cannot be read: a * goes once, at the end of a bundle id')
  assert.equal((await run('--socket', 'off', '--policy', path, 'policy', 'show')).json.error.code, 'bad_config')
})

test('a rule for an app whose id has an underscore is read from the file, shown, checked and stated to the helper', async () => {
  const path = join(scratch, 'underscore.json')
  writeFileSync(path, JSON.stringify({ version: 1, bundles: { 'com.example.some_app': 'hidden', 'com.example.tools_*': 'hidden', 'com.example.tools_grep': 'look' } }))
  const at = ['--socket', 'off', '--policy', path]
  const show = await run(...at, 'policy', 'show')
  assert.deepEqual([show.code, show.json.warnings], [0, undefined])
  assert.deepEqual(show.json.bundles, [
    { bundle: 'com.example.some_app', access: 'hidden', source: 'set' }, { bundle: 'com.example.tools_*', access: 'hidden', source: 'set' },
    { bundle: 'com.example.tools_grep', access: 'look', source: 'set' },
  ])
  // The underscore names itself: the rule is for that app, and for no app that has another character there.
  const answers: Record<string, string> = {}
  for (const bundle of ['com.example.some_app', 'COM.Example.Some_App', 'com.example.someXapp', 'com.example.some-app', 'com.example.tools_sort', 'com.example.tools_grep', 'com.example.toolsXsort']) {
    const check = await run(...at, 'policy', 'check', '--class', 'observe.pixels', '--bundle', bundle)
    answers[bundle] = check.json.code ?? check.json.effect
  }
  assert.deepEqual(answers, {
    'com.example.some_app': 'hidden_app', 'COM.Example.Some_App': 'hidden_app', 'com.example.someXapp': 'allow', 'com.example.some-app': 'allow',
    'com.example.tools_sort': 'hidden_app', 'com.example.tools_grep': 'allow', 'com.example.toolsXsort': 'allow',
  })

  const { helper, rt } = await runtime({ policyPath: path })
  const frame = { x: 0, y: 0, width: 400, height: 300 }
  helper.extraWindows = [
    { window: 21, bundle: 'com.example.some_app', app: 'Some App', title: 'One', frame, onscreen: true }, { window: 22, bundle: 'com.example.someXapp', app: 'Other', title: 'Two', frame, onscreen: true },
    { window: 23, bundle: 'com.example.tools_sort', app: 'Sort', title: 'Three', frame, onscreen: true }, { window: 24, bundle: 'com.example.tools_grep', app: 'Grep', title: 'Four', frame, onscreen: true },
  ]
  const listed = await callTool(rt, 'desktop_windows') as { windows: { window: number }[] }
  assert.deepEqual(listed.windows.map(w => w.window), [22, 24, 11, 12])
  const sent = helper.of('windows')[0]!
  for (const rule of ['com.example.some_app', 'com.example.tools_*']) assert.ok(sent.hidden_bundles.includes(rule), rule)
  assert.deepEqual(sent.visible_bundles, ['com.example.tools_grep'])
  rt.session.close()

  // A space is still no part of a key: read as an id it would name no app, so the file stops.
  writeFileSync(path, JSON.stringify({ version: 1, bundles: { 'Some App': 'hidden' } }))
  const space = await run(...at, 'policy', 'show')
  assert.deepEqual([space.code, space.json.error.code], [1, 'bad_config'])
  assert.equal(space.json.error.message, 'app rule "Some App" cannot be read: a bundle id is up to 255 ASCII letters, digits, ".", "-" and "_", and starts with a letter or digit')
})

test('with no helper, health still answers and screen commands fail with a structured refusal', async () => {
  const health = await run(...OFF, 'health')
  assert.equal(health.code, 0)
  assert.deepEqual(Object.keys(health.json.backends), ['ax', 'window_event', 'foreground_event', 'cdp', 'vla'])
  assert.ok(Object.values(health.json.backends).every(b => (b as { available: boolean }).available === false))
  assert.deepEqual([health.json.backends.vla.reason, health.json.backends.cdp.reason, health.json.profile, health.json.vla.configured], ['unconfigured', 'unconfigured', 'concurrent', false])

  const windows = await run(...OFF, 'windows')
  assert.deepEqual([windows.code, windows.json.error.code], [1, 'unavailable'])
  const intent = await run(...OFF, 'intent', 'click', '--window', '11', '--target', 'Save')
  assert.deepEqual([intent.code, intent.json.ok, intent.json.error.code, intent.json.triedBackends], [1, false, 'unavailable', []])
  // An act and an intent that were refused say that nothing was sent, where a command prints them.
  const act = await run(...OFF, 'act', 'press', '--window', '11', '--target', 'e3')
  assert.deepEqual([act.code, act.json.error.code, act.json.error.sent, intent.json.sent, 'sent' in windows.json.error], [1, 'unavailable', false, false, false])
  const vla = await run(...OFF, 'vla', '--window', '11', '--instruction', 'Click "Save"')
  assert.equal(vla.code, 1)
})

test('command lines become the same tool calls MCP makes', () => {
  assert.deepEqual(toolCall(['intent', 'click'], { window: '11', target: 'Save', strategy: 'ax', button: 'right', count: '2' }), { name: 'desktop_intent', args: { verb: 'click', window: 11, target: 'Save', strategy: 'ax', button: 'right', count: 2 } })
  assert.deepEqual(toolCall(['intent', 'drag'], { window: '11', from: 'text:Buy milk', to: 'selector:#done', hint: 'Drag the card' }).args, { verb: 'drag', window: 11, from: { text: 'Buy milk' }, to: { selector: '#done' }, hint: 'Drag the card' })
  assert.deepEqual(toolCall(['intent', 'set-field'], { window: '11', target: '{"role":"textfield","name":"Subject"}', text: 'Hello', submit: true }).args, { verb: 'set_field', window: 11, target: { role: 'textfield', name: 'Subject' }, text: 'Hello', submit: true })
  assert.deepEqual(toolCall(['intent', 'choose'], { window: '11', target: 'Deck', text: 'Upper deck' }).args, { verb: 'choose', window: 11, target: 'Deck', text: 'Upper deck' })
  assert.deepEqual(toolCall(['act', 'action'], { window: '11', target: 'e9', name: 'choose', text: 'Upper deck', method: 'foreground' }).args, { act: 'action', window: 11, target: { ref: 'e9' }, name: 'choose', text: 'Upper deck', method: 'foreground' })
  assert.deepEqual(toolCall(['intent', 'menu'], { window: '11', path: 'File > Export > PNG' }).args, { verb: 'menu', window: 11, path: ['File', 'Export', 'PNG'] })
  assert.deepEqual(toolCall(['intent', 'scroll_until'], { window: '-1', 'target-text': 'Chapter 9', container: 'ref:e7', 'max-steps': '10' }).args, { verb: 'scroll_until', window: -1, targetText: 'Chapter 9', container: { ref: 'e7' }, maxSteps: 10 })
  assert.deepEqual(toolCall(['intent', 'click'], { window: '11', target: 'point:120,40' }).args.target, { point: { x: 120, y: 40 } })
  assert.deepEqual(toolCall(['act', 'drag'], { window: '11', target: '10,20', to: 'point:300,40', method: 'foreground' }), { name: 'desktop_act', args: { act: 'drag', window: 11, target: { point: { x: 10, y: 20 } }, to: { point: { x: 300, y: 40 } }, method: 'foreground' } })
  assert.deepEqual(toolCall(['act', 'keys'], { window: '11', keys: 'cmd+s, return' }).args, { act: 'keys', window: 11, keys: ['cmd+s', 'return'] })
  assert.deepEqual(toolCall(['act', 'press'], { window: '11', target: 'e3' }).args.target, { ref: 'e3' })
  assert.deepEqual(toolCall(['ax'], { window: '11', query: 'save', menubar: true }), { name: 'desktop_ax', args: { window: 11, query: 'save', menubar: true } })
  assert.deepEqual(toolCall(['look'], { window: '11', out: '/tmp/a.jpg', annotate: true }), { name: 'desktop_look', args: { window: 11, out: '/tmp/a.jpg', annotate: true } })
  assert.deepEqual(toolCall(['vla'], { window: '11', instruction: 'Click "Save"', 'end-rule': 'status', foreground: true }).args, { window: 11, instruction: 'Click "Save"', endRule: 'status', foreground: true })
  assert.deepEqual(toolCall(['cdp'], { window: '-1', method: 'Page.navigate', params: '{"url":"https://example.com"}' }).args, { window: -1, method: 'Page.navigate', params: { url: 'https://example.com' } })
  assert.deepEqual(toolCall(['lease', 'release'], { window: 'foreground' }).args, { action: 'release', window: 'foreground' })
  assert.deepEqual(toolCall(['health'], { force: true }), { name: 'desktop_health', args: { force: true } })
  assert.deepEqual(toolCall(['call', 'desktop_windows'], {}), { name: 'desktop_windows', args: {} })
  assert.deepEqual(runtimeOptionsFromArgv(['--vla-url', 'ws://a/ws,ws://b/ws', 'health', '--vla-url=ws://c/ws', '--socket=off', '--cdp-window', '42', '--profile', 'supervised']), { vlaUrls: ['ws://a/ws', 'ws://b/ws', 'ws://c/ws'], socket: 'off', cdpWindow: 42, profile: 'supervised' })
  assert.deepEqual([runtimeOptionsFromArgv(['windows', '--colour', '#36c']), runtimeOptionsFromArgv(['--color=2F6FD0', 'windows'])], [{ colour: '#36c' }, { colour: '2F6FD0' }])
  // A colour that cannot be read is refused where the command line is read, so the server's own entry refuses it too.
  for (const argv of [['--colour', 'teal'], ['--color=teal'], ['--caller', 'tester', '--colour', '#12345'], ['--colour=']]) {
    assert.throws(() => runtimeOptionsFromArgv(argv), (e: unknown) => e instanceof OptionError && e.message === (argv[0] === '--colour=' ? '--colour needs a value' : '--colour takes a hex colour such as #2f6fd0'), argv.join(' '))
  }
  assert.deepEqual(runtimeOptionsFromArgv(['type', '--text', '--colour', 'teal']), {}, 'a literal value is not an option')
})

test('a caller has a cursor colour: the one given, else one fixed by its id', async () => {
  const saved = { CLARA_SCREEN_COLOUR: process.env.CLARA_SCREEN_COLOUR, CLARA_SCREEN_COLOR: process.env.CLARA_SCREEN_COLOR }
  const withEnv = (vars: Record<string, string>) => { delete process.env.CLARA_SCREEN_COLOUR; delete process.env.CLARA_SCREEN_COLOR; Object.assign(process.env, vars) }
  /** What the helper is told about the caller, and what the runtime warned about. */
  const sent = async (extra: object = {}, vars: Record<string, string> = {}) => {
    withEnv(vars)
    const { helper, rt } = await runtime(extra)
    await callTool(rt, 'desktop_windows')
    await rt.session.close()
    return { agent: helper.of('windows')[0]!.agent, warnings: rt.warnings }
  }
  try {
    assert.deepEqual(await sent(), { agent: { id: 'tester', name: 'tester', colour: callerColour('tester') }, warnings: [] })
    assert.deepEqual((await sent({ caller: 'agent-7' })).agent, { id: 'agent-7', name: 'agent-7', colour: callerColour('agent-7') })
    assert.notEqual(callerColour('tester'), callerColour('agent-7'))
    // Agents numbered in a row each get their own.
    const numbered = [(await sent({ caller: 'agent-4' })).agent.colour, (await sent({ caller: 'agent-5' })).agent.colour, (await sent({ caller: 'agent-6' })).agent.colour]
    assert.equal(new Set(numbered).size, 3, numbered.join(' '))
    // Given, as an option or in the environment under either spelling. The option wins.
    assert.equal((await sent({ colour: '#36C' })).agent.colour, '#3366cc')
    assert.equal((await sent({}, { CLARA_SCREEN_COLOUR: '#AA5500' })).agent.colour, '#aa5500')
    assert.equal((await sent({}, { CLARA_SCREEN_COLOR: '0af' })).agent.colour, '#00aaff')
    assert.equal((await sent({ colour: '#36c' }, { CLARA_SCREEN_COLOUR: '#aa5500' })).agent.colour, '#3366cc')
    // A value that is not a colour never reaches the helper, which would draw it pink without a word.
    assert.deepEqual(await sent({}, { CLARA_SCREEN_COLOUR: 'teal' }), { agent: { id: 'tester', name: 'tester', colour: callerColour('tester') }, warnings: ['colour: teal is not a hex colour such as #2f6fd0; using the one for this caller id'] })
    assert.equal((await sent({ colour: 'rgb(1,2,3)' })).agent.colour, callerColour('tester'))
  } finally { withEnv(Object.fromEntries(Object.entries(saved).filter((pair): pair is [string, string] => pair[1] !== undefined))) }
  // On the command line it is a mistake like any other: nothing runs.
  assert.equal((await run('version', '--colour=')).code, 2)
  assert.equal((await run(...OFF, 'windows', '--app', '--colour=teal')).code, 1, 'a literal app filter is not a colour option')
  const wrong = await run(...OFF, 'policy', 'show', '--colour', 'teal')
  assert.deepEqual([wrong.code, wrong.out, wrong.err.split('\n')[0]], [2, '', 'clara-screen: --colour takes a hex colour such as #2f6fd0'])
  assert.equal((await run(...OFF, 'policy', 'show', '--color', '36c')).code, 0)
  // Given twice, both have to be readable: the second does not excuse the first.
  const twice = await run(...OFF, 'policy', 'show', '--colour', 'teal', '--colour', '#36c')
  assert.deepEqual([twice.code, twice.out, twice.err.split('\n')[0]], [2, '', 'clara-screen: --colour takes a hex colour such as #2f6fd0'])
  // The server refuses it the same way under both of its names, before it answers anything.
  const served = await run(...OFF, 'mcp', '--caller', 'tester', '--colour', 'teal')
  assert.deepEqual([served.code, served.out, served.err.split('\n')[0]], [2, '', 'clara-screen: --colour takes a hex colour such as #2f6fd0'])
  assert.deepEqual(await shell(MCP, ['--socket', 'off', '--caller', 'tester', '--colour', 'teal']), { code: 2, stdout: '', stderr: 'clara-screen-mcp: --colour takes a hex colour such as #2f6fd0\n' })
  assert.deepEqual(await shell(MCP, ['--socket', 'off', '--color=teal']), { code: 2, stdout: '', stderr: 'clara-screen-mcp: --colour takes a hex colour such as #2f6fd0\n' })
})

test('act --keys is split as the helper splits a sequence: a comma straight after a plus is the comma key', async () => {
  const keys = (value: string) => toolCall(['act', 'keys'], { window: '11', keys: value }).args.keys
  assert.deepEqual(keys('cmd+,'), ['cmd+,'], 'Settings: not cmd+ and an empty key')
  assert.deepEqual(keys('cmd+a,cmd+c'), ['cmd+a', 'cmd+c'])
  assert.deepEqual(keys('cmd+,,return'), ['cmd+,', 'return'], 'the comma after the key separates')
  assert.deepEqual(keys('shift+cmd+, , escape'), ['shift+cmd+,', 'escape'])
  assert.deepEqual(keys(','), [','], 'alone it is the key')
  assert.deepEqual(keys('cmd+a delete'), ['cmd+a', 'delete'], 'spaces separate too')
  assert.deepEqual(keys('down, down,,return,'), ['down', 'down', 'return'], 'an empty place is no key')
  // What was typed is what the helper is sent.
  const { helper, rt } = await runtime()
  const settings = toolCall(['act', 'keys'], { window: '11', keys: 'cmd+,' })
  await callTool(rt, settings.name, settings.args)
  assert.deepEqual(helper.of('act').at(-1)!.keys, ['cmd+,'])
  await rt.session.close()
  assert.match((await run('help')).out, /--keys takes combinations separated by commas or spaces.*"cmd\+,"/)
})

test('the tool table drives a desktop: windows, ax, look, intent, act and leases', async () => {
  const { helper, rt } = await runtime()
  assert.equal(rt.caller.id, 'tester')
  const windows = await callTool(rt, 'desktop_windows') as { windows: { window: number }[] }
  assert.deepEqual(windows.windows.map(w => w.window), [11, 12])
  assert.match((await callTool(rt, 'desktop_ax', { window: 11, query: 'Save' }) as { text: string }).text, /e3 AXButton "Save"/)
  const look = await callTool(rt, 'desktop_look', { window: '11' }) as { shot: string; path: string }
  assert.deepEqual([look.path, typeof look.shot], [SHOT, 'string'])

  const click = await callTool(rt, 'desktop_intent', { verb: 'click', window: 11, target: { name: 'Save', role: 'button' } }) as { ok: boolean; backendUsed: string; triedBackends: string[] }
  assert.deepEqual([click.ok, click.backendUsed, click.triedBackends], [true, 'ax', ['ax']])
  // The pointer model is not configured: asking for it by name says so, and auto would have gone around it.
  const pinned = await callTool(rt, 'desktop_intent', { verb: 'click', window: 11, target: 'Save', strategy: 'vla' }) as { ok: boolean; error: { code: string } }
  assert.deepEqual([pinned.ok, pinned.error.code], [false, 'vla_unavailable'])
  await assert.rejects(callTool(rt, 'desktop_vla', { window: 11, instruction: 'Click "Save"' }), (e: unknown) => e instanceof ScreenRefusal && e.code === 'vla_unavailable')

  const act = await callTool(rt, 'desktop_act', { act: 'click', window: 11, target: { shot: look.shot, x: 400, y: 300 }, method: 'foreground' }) as { methodUsed: string }
  assert.equal(act.methodUsed, 'foreground')
  assert.deepEqual(helper.of('act').at(-1)!.target, { point: { x: 200, y: 150 } })
  await assert.rejects(callTool(rt, 'desktop_act', { act: 'click', window: 11, target: { ref: 'e3' }, method: 'event' }), (e: unknown) => e instanceof ScreenRefusal && e.code === 'needs_foreground')
  // The policy file makes Notes look-only.
  await assert.rejects(callTool(rt, 'desktop_act', { act: 'press', window: 12, target: { ref: 'e3' } }), (e: unknown) => e instanceof ScreenRefusal && e.code === 'look_only')

  const leases = await callTool(rt, 'desktop_lease') as { leases: { key: number; caller: string }[] }
  assert.deepEqual(leases.leases.map(l => [l.key, l.caller]), [[11, 'tester']])
  assert.deepEqual(await callTool(rt, 'desktop_lease', { action: 'release', window: 11 }), { released: true, key: 11 })
  // A look-only window is not held either: a hold keeps others out of a window its holder could not act in.
  await assert.rejects(callTool(rt, 'desktop_lease', { action: 'hold', window: 12 }), (e: unknown) => e instanceof ScreenRefusal && e.code === 'look_only')
  assert.equal((await callTool(rt, 'desktop_lease', { action: 'hold', window: 11 }) as { held: boolean }).held, true)
  const health = await callTool(rt, 'desktop_health') as { backends: Record<string, { available: boolean }>; leases: unknown[] }
  assert.deepEqual([health.backends.ax!.available, health.backends.vla!.available, health.leases.length], [true, false, 1])

  for (const [name, args] of [['desktop_intent', { verb: 'fly', window: 11 }], ['desktop_intent', { verb: 'click', window: 11, target: 'x', strategy: 'magic' }], ['desktop_act', { act: 'smash', window: 11 }], ['desktop_look', {}], ['desktop_cdp', { window: 11 }], ['desktop_nope', {}]] as const) {
    await assert.rejects(callTool(rt, name, args), (e: unknown) => e instanceof ScreenRefusal && e.code === 'bad_request', name)
  }
  rt.session.close()
})

test('a page attached with --cdp and no window answers to the browser rules in the policy file, through every tool that reaches it', async () => {
  // Nothing listens on the discard port, so nobody can say which browser this is: the strictest browser rule in the file applies.
  const under = async (bundles: Record<string, string> | undefined) => {
    const file = bundles ? join(scratch, `browser-${Object.values(bundles).join('-')}.json`) : POLICY
    if (bundles) writeFileSync(file, JSON.stringify({ version: 1, bundles }))
    const rt = await createRuntime({ socket: 'off', cdpUrl: 'ws://127.0.0.1:9/devtools/page/x', policyPath: file, caller: 'tester' })
    // The lookup of the browser has its answer before the first call, which would wait for it only so long.
    await rt.registry.cdpFor(-1)!.browser()
    const code = (call: Promise<unknown>): Promise<string> => call.then(
      result => { const r = result as { ok?: boolean; error?: { code: string } }; return r?.ok === false ? r.error!.code : 'ok' },
      error => error instanceof ScreenRefusal ? error.code : `threw ${String(error)}`)
    const answers: Record<string, string> = {}
    for (const [tool, args] of [
      ['desktop_intent', { verb: 'click', target: 'selector:#save' }], ['desktop_act', { act: 'click', target: 'point:5,5' }], ['desktop_ax', {}], ['desktop_look', {}],
      ['desktop_cdp', { method: 'Runtime.evaluate', params: { expression: 'document.title' } }],
    ] as const) answers[tool] = await code(callTool(rt, tool, { window: -1, ...args }))
    const { windows } = await callTool(rt, 'desktop_windows') as { windows: { window: number; bundle?: string; detail?: { heldAs: string; unidentified: string } }[] }
    const said = await callTool(rt, 'desktop_cdp', { window: -1, method: 'Runtime.evaluate', params: { expression: 'document.title' } }).then(() => undefined, error => error instanceof ScreenRefusal ? error.message : String(error))
    await rt.session.close()
    // Nobody could say which browser this is, so each line says whose rule the page is held to, and that this is why.
    for (const w of windows) assert.deepEqual(w.detail, { heldAs: w.bundle, unidentified: 'no process of this user listens on the port' })
    return { answers, windows: windows.map(w => [w.window, w.bundle]), said }
  }
  const held = (app: string, verdict: string) => `the browser that serves this page could not be identified (no process of this user listens on the port), so the page is held to the rule for ${app}, which ${verdict}`
  const all = (answer: string) => ({ desktop_intent: answer, desktop_act: answer, desktop_ax: answer, desktop_look: answer, desktop_cdp: answer })
  const acts = (answer: string) => ({ ...all('unavailable'), desktop_intent: answer, desktop_act: answer, desktop_cdp: answer })

  // The page is not there to be reached, so `unavailable` is what a call that policy let through comes back with.
  const gone = 'the DevTools target at ws://127.0.0.1:9/devtools/page/x is not reachable'
  const under2 = async (bundles: Record<string, string> | undefined) => { const { said, ...rest } = await under(bundles); return { ...rest, said: said?.startsWith(gone) ? gone : said } }
  assert.deepEqual(await under2({ 'com.google.Chrome': 'look' }), { answers: acts('look_only'), windows: [[-1, 'com.google.Chrome']], said: held('com.google.Chrome', 'is look-only') })
  assert.deepEqual(await under2({ 'com.google.Chrome': 'look', 'com.microsoft.edgemac': 'hidden' }), { answers: all('hidden_app'), windows: [], said: held('com.microsoft.edgemac', 'is hidden from agents') })
  assert.deepEqual(await under2({ 'com.google.Chrome': 'prompt' }), { answers: acts('approval_unavailable'), windows: [[-1, 'com.google.Chrome']], said: `${held('com.google.Chrome', 'needs approval before it is driven')}, and nothing is set up to ask` })
  assert.deepEqual(await under2({ 'com.google.Chrome': 'drive' }), { answers: all('unavailable'), windows: [[-1, 'org.chromium.Chromium']], said: gone })
  // A policy with no browser rule at all behaves exactly as before.
  assert.deepEqual(await under2(undefined), { answers: all('unavailable'), windows: [[-1, 'org.chromium.Chromium']], said: gone })
})

type PageCall = { id: number; method: string; params: Record<string, any> }

/**
 * Just enough of a page's DevTools socket for a command to drive. Every call is answered with nothing in it, unless
 * `drop` picks it: then the connection goes as the call arrives. What each connection was sent is kept.
 */
async function pageServer(drop: (call: PageCall) => boolean): Promise<{ url: string; connections: PageCall[][]; close(): Promise<void> }> {
  const connections: PageCall[][] = [], open = new Set<{ destroy(): void }>()
  const server = createServer((_req, res) => { res.statusCode = 404; res.end() })
  server.on('upgrade', (req, socket) => {
    const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    socket.on('error', () => {})
    open.add(socket)
    const calls: PageCall[] = []
    connections.push(calls)
    let unread = Buffer.alloc(0)
    socket.on('data', chunk => {
      unread = Buffer.concat([unread, chunk])
      // Several frames can arrive at once, and one can arrive in pieces.
      for (;;) {
        if (unread.length < 2) return
        let length = unread[1]! & 0x7f, offset = 2
        if (length === 126) { if (unread.length < 4) return; length = unread.readUInt16BE(2); offset = 4 }
        else if (length === 127) { if (unread.length < 10) return; length = Number(unread.readBigUInt64BE(2)); offset = 10 }
        if (unread.length < offset + 4 + length) return
        const opcode = unread[0]! & 0x0f, mask = unread.subarray(offset, offset + 4), payload = Buffer.from(unread.subarray(offset + 4, offset + 4 + length))
        unread = unread.subarray(offset + 4 + length)
        if (opcode === 8) { socket.end(Buffer.from([0x88, 0])); return }
        if (opcode !== 1) continue
        for (let i = 0; i < payload.length; i++) payload[i]! ^= mask[i % 4]!
        const call = JSON.parse(payload.toString('utf8')) as PageCall
        calls.push(call)
        if (drop(call)) { socket.destroy(); return }
        const reply = Buffer.from(JSON.stringify({ id: call.id, result: {} }))
        socket.write(Buffer.concat([Buffer.from([0x81, reply.length]), reply]))
      }
    })
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  return {
    url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/devtools/page/1`, connections,
    close: () => new Promise(r => { for (const socket of open) socket.destroy(); server.closeAllConnections(); server.close(() => r()) }),
  }
}

test('keys and text that a page takes only part of end a batch at that step, and a command prints the same refusal: not to be sent again, with what went out', async () => {
  const keyEvent = (nth: number) => { let seen = 0; return (call: PageCall) => call.method === 'Input.dispatchKeyEvent' && ++seen === nth }
  const keys = (calls: PageCall[]) => calls.filter(c => c.method === 'Input.dispatchKeyEvent').map(c => `${c.params.type === 'keyUp' ? 'up' : 'down'} ${c.params.key}`)
  const partWay = (error: { code: string; message: string; retryable?: boolean; detail?: unknown } | undefined, sent: object): void => {
    assert.deepEqual([error?.code, error?.retryable, error?.detail], ['unavailable', false, { reason: 'delivery_unknown', method: 'Input.dispatchKeyEvent', ...sent }])
    assert.match(error!.message, /The input may have reached the page: read the page again before sending it again$/)
  }

  // The page goes as the s of cmd+s arrives. The step after it never runs, and the keys are let go on a new connection.
  const first = await pageServer(keyEvent(2))
  try {
    const rt = await createRuntime({ socket: 'off', cdpUrl: first.url, policyPath: POLICY, caller: 'tester' })
    const batch = await callTool(rt, 'desktop_batch', { steps: [
      { tool: 'desktop_act', args: { act: 'keys', window: -1, keys: ['cmd+s', 'tab'] } }, { tool: 'desktop_act', args: { act: 'type', window: -1, text: 'after' } },
    ] }) as { ok: boolean; completed: number; failedAt: number; stopped: boolean; results: { ok: boolean; error?: { code: string; message: string; retryable?: boolean; detail?: unknown } }[] }
    assert.deepEqual([batch.ok, batch.completed, batch.failedAt, batch.stopped, batch.results.length], [false, 0, 0, true, 1])
    partWay(batch.results[0]!.error, { combosSent: 1 })
    assert.equal(toolFailed('desktop_batch', batch), true)
    assert.deepEqual(first.connections.map(keys), [['down Meta', 'down s'], ['up s', 'up Meta']])
    await rt.session.close()
  } finally { await first.close() }

  // The same from a command, which exits 1 with the refusal on its output.
  const second = await pageServer(keyEvent(2))
  try {
    const chord = await run(...OFF, '--cdp-url', second.url, 'act', 'keys', '--window', '-1', '--keys', 'cmd+s,tab')
    assert.equal(chord.code, 1, chord.out)
    partWay(chord.json.error, { combosSent: 1 })
    assert.deepEqual(second.connections.map(keys), [['down Meta', 'down s'], ['up s', 'up Meta']])
  } finally { await second.close() }
  const third = await pageServer(keyEvent(9))
  try {
    const text = await run(...OFF, '--cdp-url', third.url, 'act', 'type', '--window', '-1', '--text', 'north pier')
    assert.equal(text.code, 1, text.out)
    partWay(text.json.error, { typedChars: 5 })
    assert.deepEqual(third.connections.map(keys), [['down n', 'up n', 'down o', 'up o', 'down r', 'up r', 'down t', 'up t', 'down h'], ['up h']])
  } finally { await third.close() }
})

test('batch runs tool calls in order on one session and one lease, and stops at the first failure unless told to go on', async () => {
  assert.deepEqual(toolCall(['batch'], { steps: '[{"tool":"desktop_windows"},{"tool":"desktop_act","args":{"act":"type","window":11,"text":"12"}}]', 'continue-on-error': true }), {
    name: 'desktop_batch',
    args: { steps: [{ tool: 'desktop_windows' }, { tool: 'desktop_act', args: { act: 'type', window: 11, text: '12' } }], continueOnError: true },
  })
  const file = join(scratch, 'steps.json')
  writeFileSync(file, JSON.stringify([{ tool: 'desktop_health' }]))
  assert.deepEqual(toolCall(['batch'], { steps: `@${file}` }).args, { steps: [{ tool: 'desktop_health' }] })
  for (const flags of [{}, { steps: '{"tool":"desktop_windows"}' }, { steps: 'not json' }, { steps: `@${join(scratch, 'missing.json')}` }] as Record<string, string>[]) assert.throws(() => toolCall(['batch'], flags), /steps/)

  // A spreadsheet row: three cells typed and confirmed, then read back. One lease is told to the helper, once.
  const { helper, rt } = await runtime()
  const cell = (text: string) => ({ tool: 'desktop_act', args: { act: 'type', window: 11, text, confirm: true } })
  const done = await callTool(rt, 'desktop_batch', { steps: [cell('Q1'), cell('1200'), cell('=B1*2'), { tool: 'desktop_ax', args: { window: 11, query: 'Save' } }] }) as { ok: boolean; completed: number; total: number; results: { tool: string; ok: boolean; ms: number; result?: any }[] }
  assert.deepEqual([done.ok, done.completed, done.total, toolFailed('desktop_batch', done)], [true, 4, 4, false])
  assert.deepEqual(done.results.map(r => [r.tool, r.ok, typeof r.ms]), [['desktop_act', true, 'number'], ['desktop_act', true, 'number'], ['desktop_act', true, 'number'], ['desktop_ax', true, 'number']])
  assert.match(done.results[3]!.result.text, /Save/)
  assert.deepEqual(helper.of('act').map(a => a.text), ['Q1', '1200', '=B1*2'])
  assert.equal(new Set(helper.of('act').map(a => a.lease)).size, 1, 'every step used the same lease')
  assert.equal(helper.of('lease_set').length, 1, 'which the helper was told about once, so its cursor never left the window')
  assert.equal(helper.of('hello').length <= 1, true)

  // The second step is refused (the fake helper has no background events): the third never runs.
  helper.calls = []
  const steps = [{ tool: 'desktop_act', args: { act: 'press', window: 11, target: { ref: 'e3' } } }, { tool: 'desktop_act', args: { act: 'click', window: 11, target: { ref: 'e3' }, method: 'event' } }, { tool: 'desktop_act', args: { act: 'type', window: 11, target: { ref: 'e3' }, text: 'after' } }]
  const halted = await callTool(rt, 'desktop_batch', { steps }) as { ok: boolean; completed: number; failedAt: number; stopped: boolean; results: { ok: boolean; error?: { code: string; retryable?: boolean } }[] }
  assert.deepEqual([halted.ok, halted.completed, halted.failedAt, halted.stopped, halted.results.length], [false, 1, 1, true, 2])
  assert.deepEqual([halted.results[1]!.error!.code, halted.results[1]!.error!.retryable], ['needs_foreground', true])
  assert.equal(toolFailed('desktop_batch', halted), true)
  assert.deepEqual(helper.of('act').map(a => a.act), ['press', 'click'])
  // Told to go on, it runs the rest and still reports the batch as failed, naming the first failure. The text
  // names its element: text that names none is held back for a click that failed, whatever the batch was told.
  const through = await callTool(rt, 'desktop_batch', { steps: [...steps, { tool: 'desktop_intent', args: { verb: 'click', window: 11, target: 'Nowhere', strategy: 'ax' } }], continueOnError: true }) as { ok: boolean; completed: number; failedAt: number; stopped?: boolean; results: { ok: boolean; result?: { ok: boolean } }[] }
  assert.deepEqual([through.ok, through.completed, through.failedAt, through.stopped, through.results.map(r => r.ok)], [false, 2, 1, undefined, [true, false, true, false]])
  assert.equal(through.results[3]!.result!.ok, false, 'an intent that did not succeed fails its step without throwing')

  // The list is checked whole before anything runs.
  helper.calls = []
  for (const bad of [{}, { steps: [] }, { steps: 'x' }, { steps: [{ tool: 'desktop_act', args: { act: 'press', window: 11, target: { ref: 'e3' } } }, { tool: 'desktop_nope' }] }, { steps: [{ tool: 'desktop_batch', args: { steps: [] } }] }, { steps: [{ args: {} }] }, { steps: [{ tool: 'desktop_windows', args: [] }] }]) {
    await assert.rejects(callTool(rt, 'desktop_batch', bad), (e: unknown) => e instanceof ScreenRefusal && e.code === 'bad_request', JSON.stringify(bad))
  }
  assert.equal(helper.of('act').length, 0, 'a typo in a later step leaves the earlier ones undone')
  rt.session.close()

  // From the command line: JSON out, exit 1 for a failed batch, 2 for a bad command line.
  const offline = await run('batch', '--steps', '[{"tool":"desktop_policy"},{"tool":"desktop_windows"}]', '--compact', ...OFF)
  assert.deepEqual([offline.code, offline.json.ok, offline.json.failedAt, offline.json.results[1].error.code], [1, false, 1, 'unavailable'])
  assert.equal((await run('batch', ...OFF)).code, 2)
  // Over MCP a failed batch is an error result with the per-step detail in it.
  const { rt: rt2 } = await runtime()
  const server = new McpServer(rt2)
  const reply = await server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'desktop_batch', arguments: { steps: [{ tool: 'desktop_act', args: { act: 'click', window: 11, target: { ref: 'e3' }, method: 'event' } }] } } })
  assert.deepEqual([(reply!.result as any).isError, (reply!.result as any).structuredContent.failedAt], [true, 0])
  rt2.session.close()
})

/**
 * A helper on a real unix socket that takes an act or a clipboard request and loses the reply: the connection drops
 * before it answers. The real port then decides what the caller is told. `took` is what it was sent, in order.
 */
async function lossyHelper(lose: (m: { op: string; act?: string }) => boolean = () => true): Promise<{ path: string; took: string[]; close(): Promise<void> }> {
  const path = join(scratch, `lossy-${Math.random().toString(36).slice(2, 8)}.sock`)
  const sockets = new Set<Socket>(), took: string[] = []
  const window = { window: 11, pid: 1, bundle: 'com.example.timetable', app: 'Timetable', title: 'Sailings', frame: { x: 0, y: 0, width: 800, height: 600 }, onscreen: true }
  const server = createSocketServer(socket => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket)).on('error', () => {})
    let buffer = ''
    socket.setEncoding('utf8').on('data', chunk => {
      buffer += chunk
      for (let nl = buffer.indexOf('\n'); nl >= 0; nl = buffer.indexOf('\n')) {
        const m = JSON.parse(buffer.slice(0, nl)); buffer = buffer.slice(nl + 1)
        if (m.op === 'act' || m.op === 'clipboard') { took.push(`${m.op} ${m.text ?? m.act}`); if (lose(m)) { socket.destroy(); return } }
        const reply = m.op === 'act' ? { method_used: m.method ?? 'event', effect: 'changed' }
          : m.op === 'hello' ? { helper_version: '1.0.0', grants: { ax: true, screen: true }, armed: true, locked: false }
          : m.op === 'windows' ? { windows: [window] } : m.op === 'window_info' ? (m.window === 999 ? { ok: false, error: 'no_window', detail: 'gone' } : { window })
          : m.op === 'ax_tree' ? { text: 'e1 AXWindow "Sailings"\n  e3 AXButton "Book" press 10,20 80x24', refs: 2, truncated: false, window: 11, generation: 1 } : {}
        socket.write(JSON.stringify({ id: m.id, ok: true, ...reply }) + '\n')
      }
    })
  })
  await new Promise<void>(r => server.listen(path, r))
  return { path, took, close: () => new Promise(r => { for (const s of sockets) s.destroy(); server.close(() => r()) }) }
}

test('an act whose reply was lost comes out of the CLI, of MCP and of a batch step as not safe to send again', async () => {
  const helper = await lossyHelper()
  const lost = { code: 'unavailable', message: 'Clara Screen went away: closed. The act may have taken effect: read the window again before sending it again', retryable: false, sent: true, detail: { reason: 'delivery_unknown', op: 'act' } }
  const socket = ['--socket', helper.path, '--policy', POLICY]
  try {
    const act = await run(...socket, 'act', 'type', '--window', '11', '--text', 'Harbour Island', '--compact')
    assert.deepEqual([act.code, act.json], [1, { error: lost }])
    assert.deepEqual(helper.took, ['act Harbour Island'], 'the text went out once')

    // A batch stops at that step and says the same in the step's error: the next step is not typed on top of it.
    const steps = [{ tool: 'desktop_act', args: { act: 'type', window: 11, text: 'Gull Rock' } }, { tool: 'desktop_act', args: { act: 'type', window: 11, text: 'after' } }]
    const batch = await run(...socket, 'batch', '--steps', JSON.stringify(steps), '--compact')
    assert.deepEqual([batch.code, batch.json.ok, batch.json.completed, batch.json.failedAt, batch.json.stopped, batch.json.results.length], [1, false, 0, 0, true, 1])
    assert.deepEqual(batch.json.results[0].error, lost)
    assert.deepEqual(helper.took, ['act Harbour Island', 'act Gull Rock'])

    // Over MCP the same refusal is the error result of the call.
    const rt = await createRuntime({ socket: helper.path, policyPath: POLICY, caller: 'tester' })
    try {
      const reply = await new McpServer(rt).handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'desktop_act', arguments: { act: 'type', window: 11, text: 'Tern Bank' } } })
      assert.deepEqual([(reply!.result as any).isError, (reply!.result as any).structuredContent], [true, { error: lost }])
      assert.equal(helper.took.length, 3)
    } finally { await rt.session.close() }
    // A scroll says the same words and is not retryable either, but names no reason: it moved the view and pressed nothing.
    const scroll = await run(...socket, 'act', 'scroll', '--window', '11', '--target', 'point:400,300', '--dy', '5', '--compact')
    assert.deepEqual([scroll.code, scroll.json], [1, { error: { ...lost, detail: { op: 'act' } } }])
  } finally { await helper.close() }
})

test('a batch ends at a step whose delivery is unknown, even when told to go on', async () => {
  const helper = await lossyHelper()
  const socket = ['--socket', helper.path, '--policy', POLICY]
  const type = (text: string) => ({ tool: 'desktop_act', args: { act: 'type', window: 11, text } })
  type Batch = { ok: boolean; completed: number; failedAt: number; stopped?: boolean; results: { ok: boolean; error?: any; result?: any }[] }
  try {
    // continueOnError is for a step that did nothing. This one may have typed, and the step after it was planned
    // for a field that may now hold the text. Its error says what to read first.
    const typed = await run(...socket, 'batch', '--steps', JSON.stringify([{ tool: 'desktop_windows' }, type('Gull Rock'), type('after')]), '--continue-on-error', '--compact')
    const batch = typed.json as Batch
    assert.deepEqual([typed.code, batch.ok, batch.completed, batch.failedAt, batch.stopped, batch.results.map(r => r.ok)], [1, false, 1, 1, true, [true, false]])
    assert.deepEqual([batch.results[1]!.error.retryable, batch.results[1]!.error.detail.reason], [false, 'delivery_unknown'])
    assert.deepEqual(helper.took, ['act Gull Rock'], 'the step after it was not sent')

    // An intent fails its step without throwing and carries the reason in its result: the batch ends there as well.
    const rt = await createRuntime({ socket: helper.path, policyPath: POLICY, caller: 'tester' })
    try {
      const steps = [{ tool: 'desktop_intent', args: { verb: 'click', window: 11, target: 'Book' } }, type('after')]
      const clicked = await callTool(rt, 'desktop_batch', { steps, continueOnError: true }) as Batch
      assert.deepEqual([clicked.ok, clicked.failedAt, clicked.stopped, clicked.results.length], [false, 0, true, 1])
      assert.deepEqual([clicked.results[0]!.result.error.retryable, clicked.results[0]!.result.error.detail.reason], [false, 'delivery_unknown'])
      assert.deepEqual(helper.took, ['act Gull Rock', 'act press'])

      // A step that certainly did nothing still lets the batch go on.
      await assert.rejects(callTool(rt, 'desktop_batch', { steps: [{ tool: 'desktop_look', args: {} }], continueOnError: true }), /steps\[0\]: window must be a window number/)
      const onward = await callTool(rt, 'desktop_batch', { steps: [{ tool: 'desktop_look', args: { window: 999 } }, { tool: 'desktop_windows' }], continueOnError: true }) as Batch
      assert.deepEqual([onward.ok, onward.failedAt, onward.stopped, onward.results.map(r => r.ok), onward.results[0]!.error.code], [false, 0, undefined, [false, true], 'no_window'])
    } finally { await rt.session.close() }
  } finally { await helper.close() }

  // A scroll is the one exception. It moved the view and pressed nothing, and whoever scrolls reads before the next
  // step: its lost reply names no reason, so a batch told to go on goes on. One that was not told ends at the step.
  const wheel = await lossyHelper(m => m.act === 'scroll')
  try {
    const rt = await createRuntime({ socket: wheel.path, policyPath: POLICY, caller: 'tester' })
    try {
      const scroll = { tool: 'desktop_act', args: { act: 'scroll', window: 11, target: 'point:400,300', dy: 5 } }
      const onward = await callTool(rt, 'desktop_batch', { steps: [scroll, type('after')], continueOnError: true }) as Batch
      assert.deepEqual([onward.ok, onward.failedAt, onward.stopped, onward.results.map(r => r.ok)], [false, 0, undefined, [false, true]])
      const lost = onward.results[0]!.error
      assert.deepEqual([lost.code, lost.retryable, lost.detail], ['unavailable', false, { op: 'act' }])
      assert.match(lost.message, /The act may have taken effect: read the window again before sending it again$/)
      assert.deepEqual(wheel.took, ['act scroll', 'act after'])
      const halted = await callTool(rt, 'desktop_batch', { steps: [scroll, type('never')] }) as Batch
      assert.deepEqual([halted.ok, halted.failedAt, halted.results.length, wheel.took.length], [false, 0, 1, 3])
    } finally { await rt.session.close() }
  } finally { await wheel.close() }
})

test('open starts an app in the background, waits for its window, and only comes forward when asked', async () => {
  assert.deepEqual(toolCall(['open'], { app: 'Numbers' }), { name: 'desktop_open', args: { app: 'Numbers' } })
  assert.deepEqual(toolCall(['open', 'Numbers'], { activate: true, 'timeout-ms': '800' }), { name: 'desktop_open', args: { app: 'Numbers', activate: true, timeoutMs: 800 } })

  const launches: { app: string; activate: boolean }[] = []
  const helper = new MemoryHelper()
  const numbers = { window: 31, bundle: 'com.apple.iWork.Numbers', app: 'Numbers', title: 'Untitled', frame: { x: 0, y: 0, width: 900, height: 600 }, onscreen: true }
  const IDS: Record<string, string> = { numbers: 'com.apple.iWork.Numbers', ghost: 'com.example.ghost', notes: 'com.apple.Notes', '1password': 'com.1password.1password', 'system settings': 'com.apple.systempreferences' }
  const launcher = {
    asked: [] as string[],
    bundleOf: async (app: string) => { launcher.asked.push(app); return IDS[app.split('/').pop()!.replace(/\.app$/, '').toLowerCase()] },
    // The window shows up a little after the launch returns, as a real one does.
    launch: async (app: string, options: { activate: boolean }) => { launches.push({ app, ...options }); setTimeout(() => { if (/numbers/i.test(app)) helper.extraWindows = [numbers] }, 60) },
  }
  const rt = await createRuntime({ helper, policyPath: POLICY, caller: 'tester', launcher })

  const opened = await callTool(rt, 'desktop_open', { app: 'Numbers' }) as { app: string; bundle: string; activated: boolean; windows: { window: number; bundle: string }[]; timedOut?: boolean; waitedMs: number }
  assert.deepEqual(launches, [{ app: 'Numbers', activate: false }], 'in the background unless asked otherwise')
  assert.deepEqual([opened.app, opened.bundle, opened.activated, opened.timedOut, opened.windows.map(w => [w.window, w.bundle])], ['Numbers', 'com.apple.iWork.Numbers', false, undefined, [[31, 'com.apple.iWork.Numbers']]])
  assert.ok(helper.of('windows').length >= 2, 'the window list was polled until the app showed up')
  // The window it returns is ready for the next tool, in the same batch.
  const chained = await callTool(rt, 'desktop_batch', { steps: [{ tool: 'desktop_open', args: { app: '/Applications/Numbers.app', activate: true } }, { tool: 'desktop_act', args: { act: 'type', window: 31, text: 'Q1' } }] }) as { ok: boolean; results: { result: any }[] }
  assert.equal(chained.ok, true)
  assert.deepEqual(launches[1], { app: '/Applications/Numbers.app', activate: true })
  assert.deepEqual(chained.results[0]!.result.windows.map((w: { window: number }) => w.window), [31], 'a bundle path names the same app')

  // An app that never shows a window is not an error: the caller is told it timed out and decides.
  const none = await callTool(rt, 'desktop_open', { app: 'Ghost', timeoutMs: 120 }) as { windows: unknown[]; timedOut?: boolean }
  assert.deepEqual([none.windows, none.timedOut], [[], true])
  assert.equal(launches.length, 3)

  // Policy decides on the app's bundle id before it runs: look-only, hidden by default, and unknown apps start nothing.
  await assert.rejects(callTool(rt, 'desktop_open', { app: 'Notes' }), refusedAs('look_only'))
  await assert.rejects(callTool(rt, 'desktop_open', { app: '1Password' }), refusedAs('hidden_app'))
  await assert.rejects(callTool(rt, 'desktop_open', { app: 'Nope' }), (e: unknown) => refusedAs('unavailable')(e) && (e as ScreenRefusal).detail?.reason === 'no_such_app')
  for (const bad of [{}, { app: '' }, { app: '   ' }, { app: '-b com.apple.Terminal' }]) await assert.rejects(callTool(rt, 'desktop_open', bad), refusedAs('bad_request'), JSON.stringify(bad))
  assert.equal(launches.length, 3, 'none of those started anything')
  assert.equal(launcher.asked.includes('-b com.apple.Terminal'), false, 'an option-like name never reaches a command line')
  // System Settings starts like any app, with nobody to ask: a launch is not a sensitive act.
  const settings = await callTool(rt, 'desktop_open', { app: 'System Settings', timeoutMs: 60 }) as { bundle: string; timedOut?: boolean }
  assert.deepEqual([settings.bundle, settings.timedOut, launches.at(-1)], ['com.apple.systempreferences', true, { app: 'System Settings', activate: false }])
  rt.session.close()

  // The readonly profile denies the launch, and a launch that fails is a refusal the caller can read.
  const readonly = await createRuntime({ helper: new MemoryHelper(), policyPath: POLICY, caller: 'tester', profile: 'readonly', launcher })
  await assert.rejects(callTool(readonly, 'desktop_open', { app: 'Numbers' }), refusedAs('policy_denied'))
  assert.equal(launches.length, 4)
  readonly.session.close()
  const broken = await createRuntime({ helper: new MemoryHelper(), policyPath: POLICY, caller: 'tester', launcher: { bundleOf: launcher.bundleOf, launch: async app => { throw new ScreenRefusal('unavailable', `could not open ${app}: LSOpenURLsWithRole() failed`) } } })
  await assert.rejects(callTool(broken, 'desktop_open', { app: 'Numbers' }), (e: unknown) => refusedAs('unavailable')(e) && /LSOpenURLsWithRole/.test((e as Error).message))
  broken.session.close()
  // A host with no desktop of its own has nothing to open an app on.
  const headless = await createRuntime({ socket: 'off', cdpUrl: 'ws://127.0.0.1:9/devtools/page/x', policyPath: POLICY })
  await assert.rejects(callTool(headless, 'desktop_open', { app: 'Numbers' }), refusedAs('unavailable'))
  headless.session.close()
})

/** A helper that opens pages: what it says of a browser, the windows callers opened in it, and what it was asked. */
class PageHelper extends MemoryHelper {
  override hello = { ...new MemoryHelper().hello, capabilities: { act_no_paste: true, open_url: true } }
  next = 70
  override async request(op: string, fields: Record<string, unknown> = {}): Promise<HelperReply> {
    const f = fields as Record<string, any>
    if (op === 'browser_info') {
      this.calls.push({ op, fields })
      if (f.bundle !== 'com.apple.Safari') throw refusalFromHelper({ error: 'failed', detail: `a page can be opened in Safari and Safari Technology Preview, and of the Chromium family Google Chrome, Chromium, Microsoft Edge and Brave. ${f.bundle} is none of them, so nothing was sent to it`, reason: 'browser_unsupported', retryable: false })
      return { bundle: f.bundle, family: 'safari', running: true, pid: 9, launched: true }
    }
    if (op === 'open_url') {
      this.calls.push({ op, fields })
      // The list carries a mark of the agent that opened a window, never its id.
      const mine = this.extraWindows.filter(w => w.opened_by === openerMark(f.agent.id))
      if (f.reuse !== false && mine.length) return { window: mine.at(-1), reused: true, family: 'safari' }
      if (mine.length >= f.cap) throw refusalFromHelper({ error: 'failed', detail: `this caller has ${f.cap} windows of its own open already (${mine.map(w => w.window).join(', ')}), which is as many as it may have. Nothing was sent: close one of them first`, reason: 'window_cap', windows: mine.map(w => w.window), count: f.cap, retryable: false })
      const window = { window: this.next++, pid: 9, bundle: 'com.apple.Safari', app: 'Safari', title: 'Example Domain', frame: { x: 40, y: 60, width: 800, height: 600 }, onscreen: true, front: false, opened_by: openerMark(f.agent.id) }
      this.extraWindows.push(window)
      return { window, reused: false, family: 'safari', front_restored: true }
    }
    return super.request(op, fields)
  }
}

test('open with a url opens a page in a browser window of the caller\'s own, from the command line and over MCP', async () => {
  // The command line: --url, --no-reuse, and the browser by --app or the word after open.
  assert.deepEqual(toolCall(['open'], { url: 'https://example.com/a' }), { name: 'desktop_open', args: { url: 'https://example.com/a' } })
  assert.deepEqual(toolCall(['open', 'Safari'], { url: 'https://example.com/a', 'no-reuse': true, activate: true, 'timeout-ms': '900' }),
    { name: 'desktop_open', args: { app: 'Safari', url: 'https://example.com/a', reuse: false, activate: true, timeoutMs: 900 } })
  const help = (await run('help')).out
  for (const word of ['open --url https://example.com/page [--app "Safari"] [--no-reuse] [--activate]', 'CLARA_SCREEN_OWN_WINDOWS', 'reason no_automation', 'reason open_url_unconfirmed', 'protectedHosts']) assert.ok(help.includes(word), word)
  const tool = TOOLS.find(t => t.name === 'desktop_open')!
  assert.equal(tool.inputSchema.required, undefined, 'a page needs no app, so the tool says which of the two it was given')
  for (const word of ['With url', 'reason browser_unsupported', 'user_active', 'reason window_cap', 'url_scheme_refused', 'url_host_refused', 'reason no_automation', 'reason open_url_unconfirmed', 'Do not open the page again']) assert.ok(tool.description.includes(word), word)

  const helper = new PageHelper()
  const IDS: Record<string, string> = { Safari: 'com.apple.Safari', Notes: 'com.apple.Notes', Almanac: 'com.example.almanac' }
  const launcher = { asked: [] as string[], started: [] as string[], bundleOf: async (app: string) => { launcher.asked.push(app); return IDS[app] }, launch: async (app: string) => { launcher.started.push(app) } }
  // This machine as the address check is told of it, so no test asks a real resolver.
  const resolved: string[] = []
  const addressProbe = { addresses: () => ['192.0.2.10'], names: () => ['harbor-mac.local'], resolve: async (name: string) => { resolved.push(name); if (name === 'inside.example') return ['10.4.0.9']; if (name.endsWith('example.com')) return ['198.51.100.7']; throw new Error('ENOTFOUND') } }
  const policy = join(scratch, 'hosts-policy.json')
  writeFileSync(policy, JSON.stringify({ version: 1, bundles: { 'com.apple.Notes': 'look' }, protectedHosts: ['intranet.example', '10.0.0.0/8'] }))
  const rt = await createRuntime({ helper, policyPath: policy, caller: 'tester', launcher, addressProbe, ownWindows: 2 })

  type Opened = { app: string; bundle: string; window: number; url: string; reused: boolean; activated: boolean; windows: { window: number; own?: boolean }[] }
  const opened = await callTool(rt, 'desktop_open', { url: 'HTTPS://Example.com/a?b=1' }) as Opened
  assert.deepEqual([opened.app, opened.bundle, opened.window, opened.url, opened.reused, opened.activated, opened.windows.map(w => [w.window, w.own])], ['Safari', 'com.apple.Safari', 70, 'https://example.com/a?b=1', false, false, [[70, true]]])
  assert.deepEqual([launcher.asked, launcher.started, resolved], [['Safari'], [], ['example.com']], 'Safari when no browser is named, found and not started')
  assert.deepEqual(helper.of('open_url').map(f => [f.bundle, f.url, f.agent.id, f.cap, f.reuse]), [['com.apple.Safari', 'https://example.com/a?b=1', 'tester', 2, true]])
  // The list marks the window for the caller that opened it, as a field and as a word on its line.
  const listed = await callTool(rt, 'desktop_windows', { app: 'Safari' }) as { windows: { window: number; own?: boolean }[] }
  assert.deepEqual(listed.windows.map(w => [w.window, w.own]), [[70, true]])
  const lines = await callTool(rt, 'desktop_windows', { lines: true }) as { lines: string[] }
  assert.deepEqual(lines.lines.map(line => / own\b/.test(line)), [true, false, false])
  assert.equal(JSON.stringify([listed, lines]).includes(openerMark('tester')), false, 'the mark the helper lists is not passed on')
  // The next page goes into that window; a new one is asked for, and one more than the host allows is refused.
  const again = await callTool(rt, 'desktop_open', { url: 'https://example.com/b', app: 'Safari' }) as Opened
  assert.deepEqual([again.window, again.reused], [70, true])
  assert.equal((await callTool(rt, 'desktop_open', { url: 'https://example.com/c', reuse: false }) as Opened).window, 71)
  const full = await refusal(callTool(rt, 'desktop_open', { url: 'https://example.com/d', reuse: false }))
  assert.deepEqual([full.code, full.retryable, full.detail?.reason, full.detail?.windows, full.detail?.count], ['unavailable', false, 'window_cap', [70, 71], 2])

  // What is not opened, each before the helper is asked for a page.
  const before = helper.of('open_url').length
  const said = async (args: Record<string, unknown>) => { const e = await refusal(callTool(rt, 'desktop_open', args)); return [e.code, e.detail?.reason ?? e.message] }
  assert.deepEqual(await said({ url: 'file:///etc/hosts' }), ['bad_request', 'url_scheme_refused'])
  assert.deepEqual(await said({ url: 'https://user:pw@example.com/' }), ['bad_request', 'url_scheme_refused'])
  assert.deepEqual(await said({ url: 'example.com' }), ['bad_request', 'url is not an address a browser can open: give all of it, such as https://example.com/page'])
  assert.deepEqual(await said({ url: 'http://localhost:3000/' }), ['policy_denied', 'url_host_refused'])
  assert.deepEqual(await said({ url: 'http://harbor-mac.local/' }), ['policy_denied', 'url_host_refused'])
  assert.deepEqual(await said({ url: 'https://wiki.intranet.example/page' }), ['policy_denied', 'url_host_refused'])
  assert.deepEqual(await said({ url: 'http://inside.example/' }), ['policy_denied', 'url_host_refused'])
  assert.deepEqual(await said({ url: 'https://example.com/', app: 'Almanac' }), ['unavailable', 'browser_unsupported'])
  assert.equal((await refusal(callTool(rt, 'desktop_open', { url: 'https://example.com/', app: 'Notes' }))).code, 'look_only')
  assert.deepEqual(await said({ url: 'https://example.com/', app: 'Nope' }), ['unavailable', 'no_such_app'])
  // A value of the wrong kind, and a key that belongs to a page given without one.
  assert.deepEqual(await said({ url: 42 }), ['bad_request', 'url is a string, not 42'])
  assert.deepEqual(await said({ url: 'https://example.com/', reuse: 'no' }), ['bad_request', 'reuse is true or false, not "no"'])
  assert.deepEqual(await said({ url: 'https://example.com/', app: '  ' }), ['bad_request', 'app is the browser to open the page in, such as "Safari"'])
  assert.deepEqual(await said({ app: 'Safari', reuse: false }), ['bad_request', 'reuse goes with url: it says whether a page may go into a window the caller has already'])
  assert.deepEqual(await said({ url: null }), ['bad_request', 'app is an app name such as "Numbers"'], 'null is not given: this is an open with no app')
  assert.deepEqual([helper.of('open_url').length, launcher.started], [before, []])
  // A browser that takes a person's yes: this runtime sets up nothing to ask, so nobody can approve the call, and
  // policy refuses it before the name of its host is asked for.
  const lookups = resolved.length
  const asking = join(scratch, 'asking-policy.json')
  writeFileSync(asking, JSON.stringify({ version: 1, bundles: { 'com.apple.Safari': 'prompt' } }))
  const unasked = await createRuntime({ helper: new PageHelper(), policyPath: asking, caller: 'tester', launcher, addressProbe })
  assert.equal((await refusal(callTool(unasked, 'desktop_open', { url: 'https://www.example.com/' }))).code, 'approval_unavailable')
  assert.deepEqual(resolved.slice(lookups), [])
  await unasked.session.close()

  // The hosts the file protects are shown with the rules, and a file that protects none says nothing of them.
  const rules = await callTool(rt, 'desktop_policy', {}) as { protectedHosts?: string[] }
  assert.deepEqual(rules.protectedHosts, ['intranet.example', '10.0.0.0/8'])
  await rt.session.close()
  const plain = await runtime()
  assert.equal('protectedHosts' in (await callTool(plain.rt, 'desktop_policy', {}) as object), false)
  // A helper from before the op cannot open a page, and says so before anything is looked up.
  const cached = await refusal(callTool(plain.rt, 'desktop_open', { url: 'https://example.com/' }))
  assert.deepEqual([cached.code, cached.detail?.reason, cached.detail?.helperVersion, plain.helper.calls], ['unavailable', 'open_url_unsupported', '1.0.0', []])
  // Without the cached greeting, only the handshake may reach an older helper.
  plain.helper.state = () => ({ connected: true, socket: 'memory' })
  const old = await refusal(callTool(plain.rt, 'desktop_open', { url: 'https://example.com/' }))
  assert.deepEqual([old.code, old.detail?.reason, old.detail?.helperVersion, plain.helper.calls.map(c => c.op)], ['unavailable', 'open_url_unsupported', '1.0.0', ['hello']])
  await plain.rt.session.close()

  // How many windows a caller may have is the host's to say, from 1 to 64: anything else is said and not used.
  for (const [given, sent, warned] of [['1', 1, false], ['64', 64, false], ['0', 3, true], ['65', 3, true], ['two', 3, true], ['2.5', 3, true]] as const) {
    process.env.CLARA_SCREEN_OWN_WINDOWS = given
    try {
      const pages = new PageHelper()
      const set = await createRuntime({ helper: pages, policyPath: POLICY, caller: 'tester', launcher, addressProbe })
      await callTool(set, 'desktop_open', { url: 'https://example.com/' })
      assert.deepEqual([pages.of('open_url')[0]!.cap, set.warnings.some(w => /CLARA_SCREEN_OWN_WINDOWS is a whole number from 1 to 64; using 3/.test(w))], [sent, warned], given)
      await set.session.close()
    } finally { delete process.env.CLARA_SCREEN_OWN_WINDOWS }
  }

  // A surface with no desktop of its own has no browser to open a page in. An address that is not opened is
  // refused there as anywhere, before the surface is looked at.
  const headless = await createRuntime({ socket: 'off', cdpUrl: 'ws://127.0.0.1:9/devtools/page/x', policyPath: POLICY })
  const nowhere = await refusal(callTool(headless, 'desktop_open', { url: 'https://example.com/' }))
  assert.deepEqual([nowhere.code, /cannot be opened in a browser on the headless-cdp surface/.test(nowhere.message)], ['unavailable', true])
  const scheme = await refusal(callTool(headless, 'desktop_open', { url: 'ftp://example.com/file' }))
  assert.deepEqual([scheme.code, scheme.detail?.reason], ['bad_request', 'url_scheme_refused'])
  await headless.session.close()
})

test('quit asks an app to stop from the command line and over MCP, and the help says how', async () => {
  assert.deepEqual(toolCall(['quit'], { app: 'TextEdit' }), { name: 'desktop_quit', args: { app: 'TextEdit' } })
  assert.deepEqual(toolCall(['quit', 'TextEdit'], { 'timeout-ms': '800' }), { name: 'desktop_quit', args: { app: 'TextEdit', timeoutMs: 800 } })
  assert.deepEqual(toolCall(['quit', 'Preview'], { app: 'TextEdit' }).args, { app: 'TextEdit' }, 'the flag wins over the positional')
  const tool = TOOLS.find(t => t.name === 'desktop_quit')!
  assert.deepEqual((tool.inputSchema as { required: string[] }).required, ['app'])

  const IDS: Record<string, string> = { textedit: 'com.apple.TextEdit', notes: 'com.apple.Notes', '1password': 'com.1password.1password' }
  const doc = { window: 51, bundle: 'com.apple.TextEdit', app: 'TextEdit', title: 'Untitled', frame: { x: 0, y: 0, width: 600, height: 400 }, onscreen: true }
  const sheet = { window: 52, bundle: 'com.apple.appkit.xpc.openAndSavePanelService', app: 'Open and Save Panel Service', panel_for: 'TextEdit', title: 'Save', frame: { x: 0, y: 0, width: 400, height: 300 }, onscreen: true }
  const helper = new MemoryHelper()
  helper.extraWindows = [doc]
  const app = { running: true, quits: [] as string[], saves: false }
  const launcher = {
    bundleOf: async (name: string) => IDS[name.toLowerCase()],
    launch: async () => {},
    isRunning: async () => app.running,
    quit: async (bundle: string) => { app.quits.push(bundle); setTimeout(() => { if (app.saves) helper.extraWindows = [doc, sheet]; else { app.running = false; helper.extraWindows = [] } }, 40) },
  }
  const rt = await createRuntime({ helper, policyPath: POLICY, caller: 'tester', launcher })
  const done = await callTool(rt, 'desktop_quit', { app: 'TextEdit' }) as { app: string; bundle: string; quit: boolean; running?: boolean; windows: unknown[]; timedOut?: boolean; waitedMs: number }
  assert.deepEqual([done.app, done.bundle, done.quit, done.running, done.windows, done.timedOut], ['TextEdit', 'com.apple.TextEdit', true, false, [], undefined])
  assert.deepEqual([app.quits, toolFailed('desktop_quit', done)], [['com.apple.TextEdit'], false])
  // Already stopped: nothing more is asked of it.
  const again = await callTool(rt, 'desktop_quit', { app: 'TextEdit' }) as { quit: boolean; running?: boolean }
  assert.deepEqual([again.quit, again.running, app.quits.length], [true, false, 1])
  // Unsaved changes: it is still there with its sheet, which the next tool can act on.
  Object.assign(app, { running: true, saves: true })
  helper.extraWindows = [doc]
  const held = await callTool(rt, 'desktop_quit', { app: 'TextEdit', timeoutMs: 300 }) as { quit: boolean; running?: boolean; timedOut?: boolean; windows: { window: number }[] }
  assert.deepEqual([held.quit, held.running, held.timedOut, held.windows.map(w => w.window)], [false, true, true, [51, 52]])
  // Policy and bad arguments, as for open.
  await assert.rejects(callTool(rt, 'desktop_quit', { app: 'Notes' }), refusedAs('look_only'))
  await assert.rejects(callTool(rt, 'desktop_quit', { app: '1Password' }), refusedAs('hidden_app'))
  await assert.rejects(callTool(rt, 'desktop_quit', { app: 'Nope' }), (e: unknown) => refusedAs('unavailable')(e) && (e as ScreenRefusal).detail?.reason === 'no_such_app')
  for (const bad of [{}, { app: '' }, { app: '   ' }, { app: '-e quit' }]) await assert.rejects(callTool(rt, 'desktop_quit', bad), refusedAs('bad_request'), JSON.stringify(bad))
  assert.equal(app.quits.length, 2)
  rt.session.close()
  // Over MCP it is one more tool in the same table.
  const server = new McpServer(await createRuntime({ helper, policyPath: POLICY, caller: 'tester', launcher }))
  const listed = await server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) as { result: { tools: { name: string }[] } }
  assert.ok(listed.result.tools.some(t => t.name === 'desktop_quit'))

  // The command line: a missing app is refused as JSON, and the help names the command and the flags that were undocumented.
  const offline = await run('quit', '--compact', ...OFF)
  assert.equal(offline.code, 1)
  assert.equal(JSON.parse(offline.out).error.code, 'bad_request')
  const help = (await run('help')).out
  for (const words of ['quit --app "TextEdit" [--timeout-ms n]', '--exact-name', '--skeleton', '--fresh', '--max-bytes']) assert.ok(help.includes(words), words)
  // The batch example is a real batch: it parses, and each act step names its act.
  const example = /batch --steps '(\[.*\])' \[--continue-on-error\]/.exec(help)
  assert.ok(example, 'the help shows a batch')
  const parsed = toolCall(['batch'], { steps: example[1]! })
  const steps = parsed.args.steps as { tool: string; args: Record<string, unknown>; requireEffect?: boolean }[]
  assert.deepEqual(steps.map(s => [s.tool, s.args.act, s.args.window]), [['desktop_act', 'click', 123], ['desktop_act', 'type', 123]])
  assert.equal(steps[0]!.requireEffect, true)
  const ran = await callTool((await runtime()).rt, 'desktop_batch', { steps: steps.map(s => ({ ...s, args: { ...s.args, window: 11 } })) }) as { ok: boolean; completed: number }
  assert.deepEqual([ran.ok, ran.completed], [true, 2], 'and its steps are ones the tools accept')
})

test('open and quit take a bundle id, and refuse an app that is not installed with the closest installed names', async () => {
  const numbers = { window: 31, bundle: 'com.apple.iWork.Numbers', app: 'Numbers', title: 'Untitled', frame: { x: 0, y: 0, width: 900, height: 600 }, onscreen: true }
  const IDS: Record<string, string> = { numbers: 'com.apple.iWork.Numbers', 'com.apple.iwork.numbers': 'com.apple.iWork.Numbers', calculator: 'com.apple.calculator' }
  const helper = new MemoryHelper()
  const app = { running: false, launches: [] as string[], quits: [] as string[] }
  const launcher = {
    bundleOf: async (name: string) => IDS[name.toLowerCase()],
    launch: async (name: string) => { app.launches.push(name); app.running = true; helper.extraWindows = [numbers] },
    isRunning: async () => app.running,
    quit: async (bundle: string) => { app.quits.push(bundle); app.running = false; helper.extraWindows = [] },
    installed: async () => ['Calculator', 'Numbers', 'TextEdit'],
  }
  const rt = await createRuntime({ helper, policyPath: POLICY, caller: 'tester', launcher, openSettleMs: 0 })

  // The bundle id a window is listed with names its app to open and quit, from the command line too.
  assert.deepEqual(toolCall(['open'], { app: 'com.apple.iWork.Numbers' }), { name: 'desktop_open', args: { app: 'com.apple.iWork.Numbers' } })
  const opened = await callTool(rt, 'desktop_open', { app: 'com.apple.iWork.Numbers' }) as { app: string; bundle: string; windows: { window: number }[] }
  assert.deepEqual([opened.app, opened.bundle, opened.windows.map(w => w.window), app.launches], ['com.apple.iWork.Numbers', 'com.apple.iWork.Numbers', [31], ['com.apple.iWork.Numbers']])
  const quit = await callTool(rt, 'desktop_quit', { app: 'com.apple.iWork.Numbers' }) as { bundle: string; quit: boolean }
  assert.deepEqual([quit.bundle, quit.quit, app.quits], ['com.apple.iWork.Numbers', true, ['com.apple.iWork.Numbers']])

  // An app that is not installed: the same refusal from either tool, as a failed step in a batch, and over MCP.
  const refused = { code: 'unavailable', message: 'no app named Calculater was found on this Mac. Did you mean Calculator? An app outside the Applications folders may be found only by the full path of its bundle', detail: { reason: 'no_such_app', closest: ['Calculator'] } }
  for (const tool of ['desktop_open', 'desktop_quit']) {
    await assert.rejects(callTool(rt, tool, { app: 'Calculater' }), (e: unknown) => { assert.deepEqual((e as ScreenRefusal).toJSON(), refused); return true }, tool)
  }
  const batch = await callTool(rt, 'desktop_batch', { steps: [{ tool: 'desktop_open', args: { app: 'Calculater' } }, { tool: 'desktop_act', args: { act: 'type', window: 31, text: 'Q1' } }] }) as { ok: boolean; completed: number; results: { ok: boolean; error?: unknown }[] }
  assert.deepEqual([batch.ok, batch.completed, batch.results[0]!.error], [false, 0, refused])
  const reply = await new McpServer(rt).handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'desktop_quit', arguments: { app: 'Calculater' } } })
  assert.deepEqual([(reply!.result as any).isError, (reply!.result as any).structuredContent], [true, { error: refused }])
  // A path is the full one: a relative path, or one under ~, is a bad request from either tool.
  for (const [tool, path] of [['desktop_open', 'Numbers.app/'], ['desktop_quit', '~/Applications/Numbers.app']] as const) {
    await assert.rejects(callTool(rt, tool, { app: path }), (e: unknown) => refusedAs('bad_request')(e) && /has to be absolute, starting with \//.test((e as ScreenRefusal).message), tool)
  }
  assert.deepEqual([app.launches.length, app.quits.length], [1, 1], 'none of those started or stopped anything')
  rt.session.close()

  // The tools and the help say what an app can be named by.
  for (const name of ['desktop_open', 'desktop_quit']) {
    const described = TOOLS.find(t => t.name === name)!.inputSchema.properties.app as { description: string }
    assert.match(described.description, /its bundle id or the full path of its bundle/, name)
  }
  const help = (await run('help')).out
  for (const words of ['--app is a name, a bundle id (com.apple.TextEdit) or the full path of the .app, for quit too', 'an app that is not installed is refused at once']) assert.ok(help.includes(words), words)
})

/** A helper whose windows, captures and act replies a test sets. */
class ScriptedHelper extends MemoryHelper {
  tree?: (fields: Record<string, any>) => HelperReply
  capture: Record<string, unknown> = {}
  act: (fields: Record<string, any>) => HelperReply = f => ({ method_used: f.method ?? 'auto' })
  override async request(op: string, fields: Record<string, unknown> = {}): Promise<HelperReply> {
    const reply = await super.request(op, op === 'act' ? { ...fields, method: undefined } : fields)
    if (op === 'ax_tree' && this.tree) return this.tree(fields)
    if (op === 'capture') return { ...reply, ...this.capture }
    if (op === 'act') return this.act(fields as Record<string, any>)
    return reply
  }
}

test('each step of a batch places its own point in a bound page, and a step whose point cannot be placed stops the batch', async () => {
  // A page over DevTools that answers what the registry asks of it and notes each press it is sent.
  const presses: string[] = []
  const listeners: Record<string, ((event: any) => void)[]> = {}
  const emit = (type: string, event: unknown) => { for (const l of listeners[type] ?? []) l(event) }
  const socket = {
    addEventListener(type: string, listener: (event: any) => void) { (listeners[type] ??= []).push(listener); if (type === 'open') queueMicrotask(() => emit('open', {})) },
    send(data: string) {
      const m = JSON.parse(data) as { id: number; method: string; params: Record<string, any> }
      if (m.method === 'Input.dispatchMouseEvent' && m.params.type === 'mousePressed') presses.push(`${m.params.x},${m.params.y}`)
      const result = m.method === 'Page.getLayoutMetrics' ? { cssVisualViewport: { scale: 1, zoom: 1 } }
        : m.method === 'Runtime.evaluate' ? { result: { value: [800, bar ? 451 : 479, 'visible', 'Tide table'] } } : {}
      queueMicrotask(() => emit('message', { data: JSON.stringify({ id: m.id, result }) }))
    },
    close() { queueMicrotask(() => emit('close', {})) },
  }
  // The browser's window, 800 by 600: tabs and toolbar take 121 points, and a bookmarks bar 28 more once it shows.
  let bar = false
  const helper = new ScriptedHelper()
  helper.extraWindows = [{ window: 40, bundle: 'org.chromium.Chromium', app: 'Chromium', title: 'Tide table', frame: { x: 50, y: 60, width: 800, height: 600 }, onscreen: true, generation: 1 }]
  helper.tree = fields => ({ text: `e1 AXWebArea "Tide table" menu @0,${bar ? 149 : 121} 800×${bar ? 451 : 479} in Group "Tide table - Chromium"`, refs: 1, truncated: false, window: fields.window, generation: 1 })
  helper.act = fields => { bar = true; return { method_used: fields.method ?? 'auto' } }
  const rt = await createRuntime({ helper, policyPath: POLICY, caller: 'tester', shotsPath: 'off' })
  rt.registry.attachCdp(new CdpBackend({ wsUrl: 'ws://page/1', bundle: 'org.chromium.Chromium', webSocket: () => socket }), { window: 40 })
  const click = (target: string, method: string) => ({ tool: 'desktop_act', args: { act: 'click', window: 40, target, method } })

  // Three steps: a point in the page, a press on the toolbar that shows the bookmarks bar, the same point again.
  const moved = await callTool(rt, 'desktop_batch', { steps: [click('point:300,300', 'cdp'), click('point:300,40', 'event'), click('point:300,300', 'cdp')] }) as { ok: boolean; completed: number }
  assert.deepEqual([moved.ok, moved.completed], [true, 3])
  assert.deepEqual(presses, ['300,179', '300,151'], 'the page moved down between the steps, and the second point was placed where the page then was')
  assert.deepEqual(helper.of('ax_tree').map(read => [read.role, read.fresh, read.max_depth]), [['AXWebArea', true, 2], ['AXWebArea', true, 2]], 'one read of the tree for each pointed step')

  // A step whose point is over the toolbar is refused before anything is sent, and the steps after it do not run.
  const stopped = await callTool(rt, 'desktop_batch', { steps: [click('point:300,300', 'cdp'), click('point:300,40', 'cdp'), click('point:300,400', 'cdp')] }) as { ok: boolean; completed: number; failedAt: number; results: { ok: boolean; error?: { code: string; detail?: { reason?: string } } }[] }
  assert.deepEqual([stopped.ok, stopped.completed, stopped.failedAt, stopped.results[1]!.error?.code, stopped.results[1]!.error?.detail?.reason], [false, 1, 1, 'bad_point', 'outside_page'])
  assert.deepEqual(presses.slice(2), ['300,151'])
  rt.session.close()
})

test('desktop_cdp and a page act say when the browser took the front, beside what they said before', async () => {
  // A page over DevTools that answers what the registry asks of it.
  const listeners: Record<string, ((event: any) => void)[]> = {}
  const emit = (type: string, event: unknown) => { for (const l of listeners[type] ?? []) l(event) }
  const socket = {
    addEventListener(type: string, listener: (event: any) => void) { (listeners[type] ??= []).push(listener); if (type === 'open') queueMicrotask(() => emit('open', {})) },
    send(data: string) {
      const m = JSON.parse(data) as { id: number; method: string; params: Record<string, any> }
      const result = m.method === 'Page.getLayoutMetrics' ? { cssVisualViewport: { scale: 1, zoom: 1 } }
        : m.method === 'Runtime.evaluate' ? { result: { value: [800, 479, 'visible', 'Tide table'] } } : {}
      queueMicrotask(() => emit('message', { data: JSON.stringify({ id: m.id, result }) }))
    },
    close() { queueMicrotask(() => emit('close', {})) },
  }
  /** A helper that keeps a watch on the front and answers each read of one with `found`. */
  class WatchingHelper extends ScriptedHelper {
    found: HelperReply = {}
    override state(): HelperState { return { connected: true, socket: 'memory', hello: { helper_version: '1.0.0', armed: true, capabilities: { watch_front: true, watch_front_window: true } } } }
    override async request(op: string, fields: Record<string, unknown> = {}): Promise<HelperReply> {
      const reply = await super.request(op, fields)
      return op === 'watch_front' && fields.window === undefined && fields.renew !== true ? this.found : reply
    }
  }
  const helper = new WatchingHelper()
  helper.extraWindows = [{ window: 40, bundle: 'org.chromium.Chromium', app: 'Chromium', title: 'Tide table', frame: { x: 50, y: 60, width: 800, height: 600 }, onscreen: true, generation: 1 }]
  helper.tree = fields => ({ text: 'e1 AXWebArea "Tide table" menu @0,121 800×479 in Group "Tide table - Chromium"', refs: 1, truncated: false, window: fields.window, generation: 1 })
  const rt = await createRuntime({ helper, policyPath: POLICY, caller: 'tester', shotsPath: 'off' })
  rt.registry.attachCdp(new CdpBackend({ wsUrl: 'ws://page/1', bundle: 'org.chromium.Chromium', webSocket: () => socket }), { window: 40 })
  const raw = () => callTool(rt, 'desktop_cdp', { window: 40, method: 'Runtime.evaluate', params: { expression: 'document.title' } }) as Promise<Record<string, unknown>>
  const click = () => callTool(rt, 'desktop_act', { act: 'click', window: 40, target: 'point:300,300', method: 'cdp' }) as Promise<Record<string, unknown>>

  // The browser stayed behind: each reply is what it was.
  const before = await raw()
  assert.deepEqual([Object.keys(before), 'tookFocus' in await click()], [['result'], false])
  // It came forward for the call and the helper put the person's app back: both replies say so.
  helper.found = { took_focus: true, focus_restored: true }
  const taken = await raw()
  assert.deepEqual([taken.result, taken.tookFocus, taken.focusRestored], [before.result, true, true])
  const clicked = await click()
  assert.deepEqual([clicked.tookFocus, clicked.focusRestored], [true, true])
  // Or could not put it back.
  helper.found = { took_focus: true, focus_restored: false }
  assert.deepEqual([(await raw()).focusRestored, (await click()).focusRestored], [false, false])
  // Or left it in front on purpose, and both replies say why in the helper's words.
  helper.found = { took_focus: true, focus_restored: false, focus_note: 'left where the person may have brought it' }
  assert.deepEqual([(await raw()).focusNote, (await click()).focusNote], ['left where the person may have brought it', 'left where the person may have brought it'])
  // The watch is asked for by the act's window: the helper watches the process that owns it, and no other of its bundle id.
  assert.deepEqual(helper.of('watch_front').filter(w => w.window !== undefined).map(w => [w.window, w.bundle, typeof w.agent?.id, typeof w.watch]).slice(0, 1), [[40, undefined, 'string', 'string']])
  rt.session.close()
})

test('a shot taken by one invocation resolves in the next through the shots file, and expired or stale ones are refused', async () => {
  const dir = mkdtempSync(join(scratch, 'shots-'))
  const file = join(dir, 'nested', 'shots.json')
  // The flag and the variable name the file; a test helper without either keeps shots in memory.
  assert.deepEqual(runtimeOptionsFromArgv(['look', '--window', '11', '--shots-file', file]), { shotsPath: file })
  assert.match(defaultShotsPath(), /Library\/Caches\/clara-screen\/shots\.json$/)
  assert.equal((await runtime()).rt.session.shots.file, undefined)
  const sheet = (generation: number) => ({ window: 40, bundle: 'com.apple.iWork.Numbers', app: 'Numbers', title: 'Blank', frame: { x: 50, y: 60, width: 800, height: 600 }, onscreen: true, generation })
  const invocation = async (generation = 1) => {
    const helper = new ScriptedHelper()
    helper.extraWindows = [sheet(generation)]
    return { helper, rt: await createRuntime({ helper, policyPath: POLICY, caller: 'tester', shotsPath: file }) }
  }

  // clara-screen look --window 40
  const first = await invocation()
  const look = await callTool(first.rt, 'desktop_look', { window: 40 }) as { shot: string }
  first.rt.session.close()
  const saved = JSON.parse(readFileSync(file, 'utf8')) as { version: number; shots: Record<string, unknown>[] }
  assert.deepEqual(saved.shots, [{ id: look.shot, caller: 'tester', kind: 'window', window: 40, frame: { x: 0, y: 0, width: 800, height: 600 }, width: 1600, height: 1200, scale: 2, generation: 1, at: saved.shots[0]!.at }])
  assert.deepEqual(readdirSync(join(dir, 'nested')), ['shots.json'], 'written whole and renamed: no temp file is left')

  // clara-screen act click --window 40 --target shot:<id>:100,185, in a process that never took the shot.
  const call = toolCall(['act', 'click'], { window: '40', target: `shot:${look.shot}:100,185` })
  const second = await invocation()
  assert.equal(second.rt.session.shots.size, 0)
  await callTool(second.rt, call.name, call.args)
  assert.deepEqual(second.helper.of('act').map(a => a.target), [{ point: { x: 50, y: 92.5 } }], 'shot pixels became window points')
  // A batch in a third process, and a second look there, share the file.
  const third = await invocation()
  const batch = await callTool(third.rt, 'desktop_batch', { steps: [{ tool: 'desktop_act', args: { act: 'click', window: 40, target: `shot:${look.shot}:200,100` } }] }) as { ok: boolean }
  assert.equal(batch.ok, true)
  const again = await callTool(third.rt, 'desktop_look', { window: 40 }) as { shot: string }
  assert.deepEqual((JSON.parse(readFileSync(file, 'utf8')) as typeof saved).shots.map(s => s.id), [look.shot, again.shot])
  third.rt.session.close()
  second.rt.session.close()

  // The window's content changed since the shot: its pixels mean nothing now.
  const changed = await invocation(2)
  await assert.rejects(callTool(changed.rt, call.name, call.args), refusedAs('stale_shot'))
  assert.equal(changed.helper.of('act').length, 0)
  changed.rt.session.close()
  // A shot of another window is not a point in this one, and an id nobody took is no shot.
  const other = await invocation()
  await assert.rejects(callTool(other.rt, 'desktop_act', { act: 'click', window: 11, target: `shot:${look.shot}:100,185` }), refusedAs('bad_point'))
  await assert.rejects(callTool(other.rt, 'desktop_act', { act: 'click', window: 40, target: 'shot:shot_nope:1,1' }), refusedAs('no_shot'))
  other.rt.session.close()

  // Thirty-one minutes later the shot has expired, and the next look drops it from the file.
  writeFileSync(file, JSON.stringify({ version: 1, shots: saved.shots.map(s => ({ ...s, at: Date.now() - 31 * 60_000 })) }))
  const late = await invocation()
  await assert.rejects(callTool(late.rt, call.name, call.args), refusedAs('no_shot'))
  const fresh = await callTool(late.rt, 'desktop_look', { window: 40 }) as { shot: string }
  assert.deepEqual((JSON.parse(readFileSync(file, 'utf8')) as typeof saved).shots.map(s => s.id), [fresh.shot])
  // A damaged file is no shots, and the next look replaces it.
  writeFileSync(file, '{"shots": [{"id": 7}, "x"')
  await assert.rejects(callTool(late.rt, call.name, call.args), refusedAs('no_shot'))
  const healed = await callTool(late.rt, 'desktop_look', { window: 40 }) as { shot: string }
  assert.deepEqual((JSON.parse(readFileSync(file, 'utf8')) as typeof saved).shots.map(s => s.id), [healed.shot])
  late.rt.session.close()

  // With the file off, a shot another process took is unknown, and the refusal says why.
  const memory = await createRuntime({ helper: new ScriptedHelper(), policyPath: POLICY, caller: 'tester', shotsPath: 'off' })
  await assert.rejects(callTool(memory, 'desktop_act', { act: 'click', window: 11, target: `shot:${healed.shot}:1,1` }), (e: unknown) => refusedAs('no_shot')(e) && /another process/.test((e as Error).message))
  memory.session.close()
  assert.equal(existsSync(join(scratch, 'shots.json')), false)
})

test('the owner using a window makes its pictures stale over MCP and in a batch, and a bare point that may be a pixel is told so', async () => {
  // Events can be raised on this helper, as the app raises user_input for a window an agent holds.
  class WatchedHelper extends ScriptedHelper {
    private listeners = new Set<(e: HelperEvent) => void>()
    override onEvent(listener: (e: HelperEvent) => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
    async used(window: number): Promise<void> {
      // The clock is the real one here, so the input is given a later millisecond than the picture.
      await new Promise(r => setTimeout(r, 5))
      for (const listener of this.listeners) listener({ event: 'user_input', kind: 'scroll', window, pid: 1 })
    }
  }
  const helper = new WatchedHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY, caller: 'tester' })
  const server = new McpServer(rt)
  const call = async (name: string, args: object) => (await server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }))!.result as { isError: boolean; structuredContent: any }
  const look = async (): Promise<string> => (await call('desktop_look', { window: 11, image: false })).structuredContent.shot
  const first = await look()
  const click = { act: 'click', window: 11, target: `shot:${first}:400,300`, method: 'event' }
  assert.equal((await call('desktop_act', click)).isError, false)
  await helper.used(11)
  const stale = await call('desktop_act', click)
  assert.deepEqual([stale.isError, stale.structuredContent.error.code, stale.structuredContent.error.retryable], [true, 'stale_shot', true])
  assert.match(stale.structuredContent.error.message, /^the user used window 11 after shot shot_[\w-]+; look again$/)
  // A batch stops at the stale step: what follows it was planned on the same picture.
  const batch = await call('desktop_batch', { steps: [{ tool: 'desktop_act', args: click }, { tool: 'desktop_act', args: { act: 'type', window: 11, text: 'Harbour' } }] })
  assert.deepEqual([batch.isError, batch.structuredContent.failedAt, batch.structuredContent.results.length, batch.structuredContent.results[0].error.code], [true, 0, 1, 'stale_shot'])
  assert.equal(helper.of('act').length, 1)
  // Looking again is how a caller carries on. The fake's picture is 1600 by 1200 pixels of a window 800 by 600 points.
  const second = await look()
  assert.equal((await call('desktop_act', { ...click, target: { shot: second, x: 400, y: 300 } })).isError, false)
  assert.deepEqual(helper.of('act').at(-1)!.target, { point: { x: 200, y: 150 } })

  // A bare point after that look, inside the window: sent as given, with both readings in the reply, once for this window.
  const said = (shot: string, x: number, y: number) => `point ${x},${y} was sent as window points. If the numbers were read off your last look at this window, they are pixels of that picture, which has 2 pixels a point: write shot:${shot}:${x},${y} for that`
  const bare = await call('desktop_act', { act: 'click', window: 11, target: 'point:412,96', method: 'event' })
  assert.deepEqual([bare.isError, bare.structuredContent.hint, helper.of('act').at(-1)!.target], [false, said(second, 412, 96), { point: { x: 412, y: 96 } }])
  assert.equal('hint' in (await call('desktop_act', { act: 'click', window: 11, target: 'point:412,96', method: 'event' })).structuredContent, false)
  await look()
  assert.equal('hint' in (await call('desktop_intent', { verb: 'click', window: 11, target: 'point:30,40', strategy: 'event' })).structuredContent, false)
  // One outside the window that fits the picture is a pixel that was sent as a point: refused, every time, with the way to send it.
  const third = await look()
  for (const target of ['point:1400,900', { point: { x: 1400, y: 900 } }]) {
    const misread = await call('desktop_act', { act: 'click', window: 11, target, method: 'event' })
    assert.deepEqual([misread.isError, misread.structuredContent.error.code, misread.structuredContent.error.message], [true, 'bad_point',
      `point 1400,900 is outside window 11, which is 800x600 points. The numbers fit your last look at it, ${third} (1600x1200 pixels): for a pixel of that picture write shot:${third}:1400,900`])
  }
  const sent = helper.of('act').length
  assert.equal((await call('desktop_act', { act: 'click', window: 11, target: `shot:${third}:1400,900`, method: 'event' })).isError, false)
  assert.deepEqual([helper.of('act').length, helper.of('act').at(-1)!.target], [sent + 1, { point: { x: 700, y: 450 } }])
  await rt.session.close()

  // A look and a point planned in one batch: the point was written before the picture existed, so nothing is said.
  const planner = new ScriptedHelper()
  const planned = await createRuntime({ helper: planner, policyPath: POLICY, caller: 'tester' })
  const plan = await new McpServer(planned).handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'desktop_batch', arguments: { compact: true, steps: [
    { tool: 'desktop_look', args: { window: 11, image: false } }, { tool: 'desktop_act', args: { act: 'click', window: 11, target: 'point:412,96', method: 'event' } },
  ] } } })
  const steps = (plan!.result as { structuredContent: { ok: boolean; results: { result: Record<string, unknown> }[] } }).structuredContent
  assert.deepEqual([steps.ok, 'hint' in steps.results[1]!.result, planner.of('act').at(-1)!.target], [true, false, { point: { x: 412, y: 96 } }])
  // The next call is made with the picture in hand, and a compact batch receipt keeps the hint.
  const receipt = await callTool(planned, 'desktop_batch', { compact: true, steps: [{ tool: 'desktop_act', args: { act: 'click', window: 11, target: { point: { x: 30, y: 40 } }, method: 'event' } }] }) as { results: { result: { hint?: string } }[] }
  assert.match(receipt.results[0]!.result.hint ?? '', /^point 30,40 was sent as window points\. .* write shot:shot_[\w-]+:30,40 for that$/)
  await planned.session.close()

  // The command line: a look in one invocation, a bare point in the next, through the shots file.
  const file = join(mkdtempSync(join(scratch, 'hint-')), 'shots.json')
  const invocation = async () => {
    const scripted = new ScriptedHelper()
    return { helper: scripted, rt: await createRuntime({ helper: scripted, policyPath: POLICY, caller: 'tester', shotsPath: file }) }
  }
  const one = await invocation()
  const seen = await callTool(one.rt, 'desktop_look', { window: 11 }) as { shot: string }
  await one.rt.session.close()
  const point = toolCall(['act', 'click'], { window: '11', target: 'point:412,96', method: 'event' })
  const two = await invocation()
  assert.equal((await callTool(two.rt, point.name, point.args) as { hint?: string }).hint, said(seen.shot, 412, 96))
  assert.deepEqual(two.helper.of('act').at(-1)!.target, { point: { x: 412, y: 96 } })
  await two.rt.session.close()
  // Said once, also to the next invocation and after the next look. The picture still resolves.
  const three = await invocation()
  assert.equal('hint' in (await callTool(three.rt, point.name, point.args) as object), false)
  await callTool(three.rt, 'desktop_act', { act: 'click', window: 11, target: `shot:${seen.shot}:412,96`, method: 'event' })
  assert.deepEqual(three.helper.of('act').at(-1)!.target, { point: { x: 206, y: 48 } })
  await callTool(three.rt, 'desktop_look', { window: 11 })
  await three.rt.session.close()
  const four = await invocation()
  assert.equal('hint' in (await callTool(four.rt, point.name, point.args) as object), false)
  // The refusal for a pixel sent as a point has no such limit.
  await assert.rejects(callTool(four.rt, 'desktop_act', { act: 'click', window: 11, target: 'point:1400,900', method: 'event' }), refusedAs('bad_point'))
  await four.rt.session.close()
})

test('a scroll the caller sent makes its pictures of that window stale: over MCP, in a batch, and from one command to the next', async () => {
  const helper = new ScriptedHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY, caller: 'tester' })
  const server = new McpServer(rt)
  const call = async (name: string, args: object) => (await server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }))!.result as { isError: boolean; structuredContent: any }
  const look = async (): Promise<string> => (await call('desktop_look', { window: 11, image: false })).structuredContent.shot
  const click = (shot: string) => ({ act: 'click', window: 11, target: `shot:${shot}:400,300`, method: 'event' })
  const scroll = { act: 'scroll', window: 11, target: 'point:400,300', dy: -5, method: 'event' }
  const first = await look()
  assert.equal((await call('desktop_act', click(first))).isError, false)
  assert.equal((await call('desktop_act', scroll)).isError, false)
  const stale = (await call('desktop_act', click(first))).structuredContent.error
  assert.deepEqual([stale.code, stale.retryable, stale.detail], ['stale_shot', true, { window: 11, reason: 'scrolled' }])
  assert.match(stale.message, /^your own scroll moved the content of window 11 after shot shot_[\w-]+; look again$/)
  // A batch that scrolls and then clicks by a picture from before stops at the click.
  const second = await look()
  const batch = await call('desktop_batch', { steps: [{ tool: 'desktop_act', args: scroll }, { tool: 'desktop_act', args: click(second) }, { tool: 'desktop_act', args: { act: 'type', window: 11, text: 'Harbour' } }] })
  assert.deepEqual([batch.isError, batch.structuredContent.failedAt, batch.structuredContent.results.length, batch.structuredContent.results[1].error.code], [true, 1, 2, 'stale_shot'])
  // Scroll, look, click is the order that works.
  const third = await look()
  assert.equal((await call('desktop_act', click(third))).isError, false)
  await rt.session.close()

  // The command line: the look, the scroll and the click are three processes. The mark is in the shots file.
  const file = join(mkdtempSync(join(scratch, 'scrolled-')), 'shots.json')
  const invocation = async () => {
    const scripted = new ScriptedHelper()
    return { helper: scripted, rt: await createRuntime({ helper: scripted, policyPath: POLICY, caller: 'tester', shotsPath: file }) }
  }
  const run = async (argv: string[], options: Record<string, string>) => {
    const { helper: scripted, rt: runtime } = await invocation()
    const { name, args } = toolCall(argv, options)
    try { return { result: await callTool(runtime, name, args) as any, sent: scripted.of('act').length } } finally { await runtime.session.close() }
  }
  const seen = (await run(['look'], { window: '11' })).result.shot as string
  const target = `shot:${seen}:400,300`
  assert.equal((await run(['act', 'click'], { window: '11', target, method: 'event' })).sent, 1)
  await run(['act', 'scroll'], { window: '11', target: 'point:400,300', dy: '-5', method: 'event' })
  await assert.rejects(run(['act', 'click'], { window: '11', target, method: 'event' }), (e: unknown) => refusedAs('stale_shot')(e) && /^your own scroll moved the content of window 11/.test((e as Error).message))
  const marked = (JSON.parse(readFileSync(file, 'utf8')) as { shots: { id: string; scrolled?: string }[] }).shots
  assert.deepEqual(marked.map(s => [s.id, s.scrolled]), [[seen, 'tester']])
  const again = (await run(['look'], { window: '11' })).result.shot as string
  assert.equal((await run(['act', 'click'], { window: '11', target: `shot:${again}:400,300`, method: 'event' })).sent, 1)
})

test('CLI and MCP look preserve occlusion alongside the image, including for a covered crop', async () => {
  const helper = new ScriptedHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY })
  for (const mode of ['partial', 'whole', 'crop']) {
    const crop: Record<string, string> = mode === 'crop' ? { crop: '10,20,300,40' } : {}
    const call = toolCall(['look'], { window: '11', ...crop })
    const warning = mode === 'partial' ? {} : { occluded: true, occludedBy: [12] }
    helper.capture = { ...warning, rect: call.args.crop }
    const cli = await callTool(rt, call.name, call.args) as any
    const response = await new McpServer(rt).handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: call.name, arguments: call.args } })
    const { isError, content, structuredContent } = response!.result as any
    assert.equal(isError, false)
    assert.equal(content[1].type, 'image')
    for (const look of [cli, structuredContent, JSON.parse(content[0].text)]) {
      assert.deepEqual([look.occluded, look.occludedBy], [warning.occluded, warning.occludedBy])
      assert.equal(look.crop?.applied, mode === 'crop' ? true : undefined)
      assert.ok(look.shot)
    }
  }
  await rt.session.close()
})

test('look takes --edge and --crop, and the reply says what the helper did with them', async () => {
  assert.deepEqual(toolCall(['look'], { window: '11', edge: '3008', crop: '10,20,300,40', quality: '0.9' }), { name: 'desktop_look', args: { window: 11, edge: 3008, crop: { x: 10, y: 20, width: 300, height: 40 }, quality: 0.9 } })
  assert.deepEqual(toolCall(['look'], { window: '11', crop: '{"x":1,"y":2,"w":30,"h":4}' }).args.crop, { x: 1, y: 2, width: 30, height: 4 })
  for (const bad of ['1,2,3', '1,2,0,4', 'a,b,c,d', '1,2,3,4,5', '-1,2,3,4', '{"x":1}']) {
    const wrong = await run('look', '--window', '11', '--crop', bad, ...OFF)
    assert.deepEqual([wrong.code, /--crop is \{x, y, width, height\} or "x,y,w,h"/.test(wrong.err)], [2, true], bad)
  }
  assert.equal((await run('look', '--window', '11', '--edge', 'big', ...OFF)).code, 2)
  const help = (await run('help')).out
  for (const word of ['--edge 1920', '--crop x,y,w,h', '--shots-file', 'requireEffect', 'no_effect', 'focusRestored', 'front what happened']) assert.ok(help.includes(word), word)
  const schema = TOOLS.find(t => t.name === 'desktop_look')!.inputSchema.properties
  assert.ok(schema.edge && schema.crop)

  // This helper holds the long side at 1600 pixels and cannot crop: both are said, and the shot is of the whole window.
  const helper = new ScriptedHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY, caller: 'tester' })
  const capped = await callTool(rt, 'desktop_look', { window: 11, edge: 3008, crop: '10,20,300,40' }) as { shot: string; edge: unknown; crop: unknown }
  assert.deepEqual([helper.of('capture')[0]!.edge, helper.of('capture')[0]!.rect], [3008, { x: 10, y: 20, width: 300, height: 40 }])
  assert.deepEqual([capped.edge, capped.crop], [{ requested: 3008, longest: 1600, clamped: true }, { requested: { x: 10, y: 20, width: 300, height: 40 }, applied: false }])
  await callTool(rt, 'desktop_act', { act: 'click', window: 11, target: `shot:${capped.shot}:100,40` })
  assert.deepEqual(helper.of('act').at(-1)!.target, { point: { x: 50, y: 20 } })

  // A helper that crops says so, and names its ceiling: shot pixels then start at the crop's corner.
  helper.capture = { size: { width: 600, height: 80 }, frame: { x: 10, y: 20, width: 300, height: 40 }, window_frame: { x: 0, y: 0, width: 800, height: 600 }, rect: { x: 10, y: 20, width: 300, height: 40 }, edge: 1920, clamped: false }
  const cut = await callTool(rt, 'desktop_look', { window: 11, edge: 600, crop: { x: 10, y: 20, width: 300, height: 40 } }) as { shot: string; size: unknown; edge: unknown; crop: unknown }
  assert.deepEqual([cut.size, cut.edge, cut.crop], [{ width: 600, height: 80 }, { requested: 600, longest: 600, clamped: false, max: 1920 }, { requested: { x: 10, y: 20, width: 300, height: 40 }, applied: true, rect: { x: 10, y: 20, width: 300, height: 40 } }])
  await callTool(rt, 'desktop_act', { act: 'click', window: 11, target: `shot:${cut.shot}:100,40` })
  assert.deepEqual(helper.of('act').at(-1)!.target, { point: { x: 60, y: 40 } })

  for (const bad of [{ crop: [1, 2, 3, 4] }, { crop: { x: 0, y: 0, width: 0, height: 5 } }, { edge: 0 }, { edge: 'wide' }]) await assert.rejects(callTool(rt, 'desktop_look', { window: 11, ...bad }), refusedAs('bad_request'), JSON.stringify(bad))
  rt.session.close()
})

test('a compact batch step keeps what a type did for its focus, and a batch stops on a type that was refused or missed', async () => {
  const helper = new ScriptedHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY, caller: 'tester' })
  type Batch = { ok: boolean; completed: number; failedAt?: number; stopped?: boolean; results: { ok: boolean; result?: any; error?: { code: string; message: string; retryable?: boolean; detail?: any } }[] }
  const field = { tool: 'desktop_act', args: { act: 'type', window: 11, text: 'Hello', target: { ref: 'e3' } } }
  const after = { tool: 'desktop_act', args: { act: 'type', window: 11, text: 'after' } }
  const typed = (): string[] => helper.of('act').map(a => a.text)

  // The field was clicked once, the app did not name it, and the caret was put at the end: a step without `raw` says so.
  helper.act = f => f.target ? { method_used: 'event', effect: 'changed', focus_click: true, focus_confirmed: false, caret_at_end: true } : { method_used: 'event', effect: 'changed' }
  const compact = await callTool(rt, 'desktop_batch', { steps: [field, after], compact: true }) as Batch
  assert.deepEqual([compact.ok, compact.completed], [true, 2])
  const [first, second] = compact.results.map(r => r.result)
  assert.deepEqual(['raw' in first, first.focusClick, first.focusConfirmed, first.caretAtEnd], [false, true, false, true])
  assert.deepEqual(['focusClick' in second, 'focusConfirmed' in second, 'caretAtEnd' in second], [false, false, false])

  // The app kept its keyboard focus on another element: nothing was typed, and the step after it never runs.
  for (const refused of [
    { error: 'needs_foreground', retryable: false, reason: 'focus_elsewhere', focus_click: true, detail: 'Mail kept its keyboard focus on textField "Search", not on textField "Subject", which was clicked once, so nothing was typed' },
    { error: 'failed', retryable: true, reason: 'focus_unknown', detail: 'Mail did not answer which element has its keyboard focus, so nothing was typed into textField "Subject"' },
    { error: 'failed', retryable: false, reason: 'delivery_unknown', typed_chars: 5, detail: 'the keys were sent and the field reads as it did before' },
    { error: 'failed', retryable: false, reason: 'value_mismatch', expected_length: 9, actual_length: 8, typed_length: 5, typed_chars: 5, detail: 'the field changed and does not hold the typed text (8 chars now, 5 typed)' },
  ]) {
    helper.calls = []
    helper.act = f => { if (f.target) throw refusalFromHelper(refused); return { method_used: 'event', effect: 'changed' } }
    const halted = await callTool(rt, 'desktop_batch', { steps: [field, after] }) as Batch
    assert.deepEqual([halted.ok, halted.completed, halted.failedAt, halted.stopped, halted.results.length], [false, 0, 0, true, 1], refused.reason)
    const error = halted.results[0]!.error!
    assert.deepEqual([error.code, error.retryable, error.detail.reason], [refused.error === 'failed' ? 'unavailable' : refused.error, refused.retryable, refused.reason])
    assert.equal(error.detail.focusClick, refused.focus_click, 'a click that went is named, and only then')
    assert.deepEqual(typed(), ['Hello'], 'nothing was typed after it')
  }
  rt.session.close()
})

test('a batch told to go on ends at a step that names the keys it sent before it was refused, and at a password stop', async () => {
  const helper = new ScriptedHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY, caller: 'tester' })
  type Batch = { ok: boolean; completed: number; failedAt?: number; stopped?: boolean; results: { ok: boolean; result?: any; error?: { code: string; retryable?: boolean; detail?: any } }[] }
  const set = { tool: 'desktop_act', args: { act: 'set_value', window: 11, text: 'Pier 9', target: { ref: 'e3' } } }
  // The step after it names its own element. Text that names none is held back for a set_value that failed,
  // whatever it sent and whatever the batch was told: that is another rule, with tests of its own.
  const after = { tool: 'desktop_act', args: { act: 'type', window: 11, target: { ref: 'e5' }, text: 'after' } }
  const sent = (): string[] => helper.of('act').map(a => a.text)
  const go = async (first: object, refused: Record<string, unknown>, continueOnError = true) => {
    helper.calls = []
    helper.act = f => { if (f.act === 'set_value') throw refusalFromHelper(refused); return { method_used: 'event', effect: 'changed' } }
    return await callTool(rt, 'desktop_batch', { steps: [first, after], ...(continueOnError ? { continueOnError } : {}) }) as Batch
  }

  // continueOnError is for a step that did nothing. Each of these sent keys that did something else than the step
  // was for, or stopped at a password field, and the step after it would type into a window the steps were not
  // planned for.
  const ends: Record<string, unknown>[] = [
    // Select All went and selected what another element holds: the next key would replace it.
    { error: 'failed', retryable: false, reason: 'selection_unconfirmed', combos_sent: 1, detail: 'after Select All Mail has its keyboard focus on textArea "Logbook", not on textField "Cabin note", so nothing was typed; read the window before sending anything more' },
    // The keyboard left the window while the keys went.
    { error: 'failed', retryable: false, reason: 'focus_changed', detail: 'keyboard focus left window 11 during input, so the remaining keys were not sent' },
    // Part of a text went, whatever the reason reads: the field holds something else than was sent.
    { error: 'failed', retryable: false, reason: 'value_mismatch', typed_chars: 3, expected_length: 6, actual_length: 2, detail: 'the field value did not match expected text (2 chars vs 6 expected)' },
    // A password field has the page's focus, where the value would go.
    { error: 'failed', retryable: false, reason: 'secure_field', detail: 'Mail has its keyboard focus in a password field, where a value written to textField "Cabin note" in a web page would go; nothing was written' },
  ]
  for (const refused of ends) {
    const batch = await go(set, refused)
    assert.deepEqual([batch.ok, batch.completed, batch.failedAt, batch.stopped, batch.results.length], [false, 0, 0, true, 1], String(refused.reason))
    assert.equal(batch.results[0]!.error!.detail.reason, refused.reason)
    assert.deepEqual(sent(), ['Pier 9'], `${refused.reason}: the step after it was not sent`)
  }
  // An intent returns its refusal in its result: the batch ends there as well.
  const intent = { tool: 'desktop_intent', args: { verb: 'set_field', window: 11, target: { ref: 'e3' }, text: 'Pier 9', strategy: 'ax' } }
  const within = await go(intent, ends[0]!)
  assert.deepEqual([within.ok, within.failedAt, within.stopped, within.results.length, within.results[0]!.result.error.detail.reason, within.results[0]!.result.error.detail.combosSent],
    [false, 0, true, 1, 'selection_unconfirmed', 1])
  assert.deepEqual(sent(), ['Pier 9'], 'the step after it was not sent')

  // A step that sent nothing lets the batch go on, as before: the field ignored the write, no Select All went, or
  // there was none to press.
  const nothing: Record<string, unknown>[] = [
    { error: 'failed', retryable: false, reason: 'write_ignored', detail: 'textField "Cabin note" did not take the value: it reads as it did before, and nothing else was sent' },
    { error: 'failed', retryable: false, reason: 'selection_unconfirmed', detail: 'textField "Cabin note" reports no text selection that would show it, so no Select All was pressed and nothing was typed' },
    { error: 'needs_foreground', retryable: true, detail: 'Mail has no Select All to press in the background, so the text in textField "Cabin note" could not be replaced; nothing was typed' },
  ]
  for (const refused of nothing) {
    const batch = await go(set, refused)
    assert.deepEqual([batch.ok, batch.failedAt, batch.stopped, batch.results.map(r => r.ok)], [false, 0, undefined, [false, true]], String(refused.detail))
    assert.deepEqual(sent(), ['Pier 9', 'after'], String(refused.detail))
  }
  // A batch that was not told to go on ends at any of them.
  const halted = await go(set, nothing[0]!, false)
  assert.deepEqual([halted.ok, halted.failedAt, halted.stopped, sent()], [false, 0, true, ['Pier 9']])
  rt.session.close()
})

test('a crop is also given in the pixels of an earlier look: look at the whole window, zoom in twice, click what the last picture shows', async () => {
  // Both spellings, as a shot point has them.
  assert.deepEqual(toolCall(['look'], { window: '11', crop: 'shot:shot_ab12:10,20,300,40' }).args.crop, { shot: 'shot_ab12', x: 10, y: 20, width: 300, height: 40 })
  assert.deepEqual(toolCall(['look'], { window: '11', crop: '{"shot":"shot_ab12","x":1,"y":2,"w":30,"h":4}' }).args.crop, { shot: 'shot_ab12', x: 1, y: 2, width: 30, height: 4 })
  for (const bad of ['shot:shot_ab12:1,2', 'shot:shot_ab12:1,2,3', 'shot:1,2,3,4', 'shot::1,2,3,4', 'shot:shot_ab12:1,2,0,4', 'shot:shot_ab12:-1,2,3,4', 'shot:shot_ab12:a,b,c,d', '{"shot":7,"x":1,"y":2,"width":3,"height":4}', '{"shot":"","x":1,"y":2,"width":3,"height":4}']) {
    const wrong = await run('look', '--window', '11', '--crop', bad, ...OFF)
    assert.deepEqual([wrong.code, wrong.err.includes('--crop is {x, y, width, height} or "x,y,w,h" in window points, or {shot, x, y, width, height} or "shot:<id>:x,y,w,h" in the pixels of an earlier look, with a width and height above zero')], [2, true], bad)
  }
  assert.ok((await run('help')).out.includes('--crop shot:<id>:x,y,w,h'))
  assert.match((TOOLS.find(t => t.name === 'desktop_look')!.inputSchema.properties.crop as { description: string }).description, /\{shot, x, y, width, height\} or "shot:<id>:x,y,w,h"/)

  // A window 1600 points wide, looked at whole: the picture is 1280 pixels wide, 0.8 pixels a point.
  const helper = new ScriptedHelper()
  const frame = { x: 50, y: 60, width: 1600, height: 1000 }
  helper.extraWindows = [{ window: 40, bundle: 'com.example.ledger', app: 'Ledger', title: 'Fares', frame, onscreen: true }]
  const rt = await createRuntime({ helper, policyPath: POLICY, caller: 'tester' })
  helper.capture = { size: { width: 1280, height: 800 }, scale: 0.8, frame }
  const whole = await callTool(rt, 'desktop_look', { window: 40 }) as { shot: string }
  // The rows wanted are at 640,400 in that picture, 320 pixels by 160. In window points that is 800,500, 400 by 200.
  const cut = toolCall(['look'], { window: '40', crop: `shot:${whole.shot}:640,400,320,160`, edge: '1600' })
  helper.capture = { size: { width: 1600, height: 800 }, scale: 4, frame: { x: 850, y: 560, width: 400, height: 200 }, window_frame: frame, rect: { x: 800, y: 500, width: 400, height: 200 } }
  const zoom = await callTool(rt, cut.name, cut.args) as { shot: string; crop: object }
  assert.deepEqual(helper.of('capture').at(-1)!.rect, { x: 800, y: 500, width: 400, height: 200 })
  assert.deepEqual(zoom.crop, { requested: { x: 800, y: 500, width: 400, height: 200 }, applied: true, rect: { x: 800, y: 500, width: 400, height: 200 } })
  // A crop inside that crop, over MCP, as an object: the first crop's corner and scale are the tool's to apply.
  helper.capture = { size: { width: 800, height: 400 }, scale: 8, frame: { x: 900, y: 585, width: 100, height: 50 }, window_frame: frame, rect: { x: 850, y: 525, width: 100, height: 50 } }
  const server = new McpServer(rt)
  const call = async (args: object) => (await server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'desktop_look', arguments: args } }))!.result as { isError: boolean; structuredContent: any }
  const closer = await call({ window: 40, crop: { shot: zoom.shot, x: 200, y: 100, width: 400, height: 200 } })
  assert.deepEqual([closer.isError, helper.of('capture').at(-1)!.rect, closer.structuredContent.crop.requested], [false, { x: 850, y: 525, width: 100, height: 50 }, { x: 850, y: 525, width: 100, height: 50 }])
  // A click on what the closest picture shows lands where that pixel is in the window.
  await callTool(rt, 'desktop_act', { act: 'click', window: 40, target: `shot:${closer.structuredContent.shot}:400,200` })
  assert.deepEqual(helper.of('act').at(-1)!.target, { point: { x: 900, y: 550 } })
  // In a batch too: the keys are settled before step one, the rectangle when its step runs.
  const batch = await callTool(rt, 'desktop_batch', { steps: [{ tool: 'desktop_look', args: { window: 40, crop: { shot: whole.shot, x: 0, y: 0, w: 320, h: 160 } } }] }) as { ok: boolean }
  assert.deepEqual([batch.ok, helper.of('capture').at(-1)!.rect], [true, { x: 0, y: 0, width: 400, height: 200 }])
  // A rectangle that runs past the picture's corner is cut there, and the reply says so.
  const over = await call({ window: 40, crop: `shot:${whole.shot}:1180,700,400,400` })
  assert.deepEqual([helper.of('capture').at(-1)!.rect, over.structuredContent.crop.requested, over.structuredContent.crop.cut], [{ x: 1475, y: 875, width: 125, height: 125 }, { x: 1475, y: 875, width: 125, height: 125 }, true])
  assert.equal('cut' in zoom.crop!, false)

  // Refused as a shot point is, and nothing is captured: no such shot, a rectangle outside it, a shot of another window.
  const taken = helper.of('capture').length
  assert.equal((await call({ window: 40, crop: 'shot:shot_nope:0,0,10,10' })).structuredContent.error.code, 'no_shot')
  assert.equal((await call({ window: 40, crop: { shot: whole.shot, x: 1280, y: 0, width: 10, height: 10 } })).structuredContent.error.code, 'bad_point')
  assert.equal((await call({ window: 11, crop: `shot:${whole.shot}:0,0,10,10` })).structuredContent.error.code, 'bad_point')
  // Two pixels of the first zoom are half a point: too small a crop, and the refusal says how small and how many pixels a point is.
  const sliver = (await call({ window: 40, crop: `shot:${zoom.shot}:10,10,2,2` })).structuredContent.error
  assert.deepEqual([sliver.code, sliver.message], ['bad_request', `crop is 0.5x0.5 points inside window 40: it needs at least 1 point each way, which is 4 px in shot ${zoom.shot}`])
  assert.equal(helper.of('capture').length, taken)
  await rt.session.close()
})

// Reading drawn text

const TIMETABLE = [['Harbour', 20, 30, 64, 16], ['07:40', 120, 30, 40, 16]]

test('read-text gives the CLI, MCP, the API and a batch step the same lines, and the audit trail never holds the text', async t => {
  assert.deepEqual(toolCall(['read-text'], { window: '11', crop: '10,20,300,40' }), { name: 'desktop_read_text', args: { window: 11, crop: { x: 10, y: 20, width: 300, height: 40 } } })
  // A crop is spelled as a look's is, in window points or with the id of the shot whose pixels it is in.
  assert.deepEqual(toolCall(['read-text'], { window: '11', crop: '{"x":1,"y":2,"w":30,"h":4}' }).args, { window: 11, crop: { x: 1, y: 2, width: 30, height: 4 } })
  assert.deepEqual(toolCall(['read-text'], { window: '11', crop: 'shot:shot_a1:1,2,30,4' }).args, { window: 11, crop: { shot: 'shot_a1', x: 1, y: 2, width: 30, height: 4 } })
  assert.deepEqual(toolCall(['read-text'], { window: '11', crop: '{"shot":"shot_a1","x":1,"y":2,"width":30,"height":4}' }).args, toolCall(['look'], { window: '11', crop: 'shot:shot_a1:1,2,30,4' }).args)
  const wrong = await run('read-text', '--window', '11', '--crop', '1,2,3', ...OFF)
  assert.deepEqual([wrong.code, /--crop is \{x, y, width, height\} or "x,y,w,h" in window points, or \{shot, x, y, width, height\} or "shot:<id>:x,y,w,h" in the pixels of an earlier look/.test(wrong.err)], [2, true])
  for (const crop of ['shot:shot_a1:1,2,0,4', 'shot::1,2,3,4', '{"shot":"","x":1,"y":2,"width":3,"height":4}']) assert.equal((await run('read-text', '--window', '11', '--crop', crop, ...OFF)).code, 2, crop)
  // The shot rides in the crop: there is no flag or argument of its own to forget or to give without one.
  const flag = await run('read-text', '--window', '11', '--shot', 'shot_a1', ...OFF)
  assert.deepEqual([flag.code, /--shot/.test(flag.err)], [2, true])
  assert.ok((await run('help')).out.includes('read-text --window N [--crop x,y,w,h] [--languages ja-JP,ko-KR]\n'))
  // Languages are a list of names, and a flag without one is said, not skipped.
  assert.deepEqual(toolCall(['read-text'], { window: '11', languages: 'ja-JP, ko-KR' }).args, { window: 11, languages: ['ja-JP', 'ko-KR'] })
  for (const names of [',', '', ' , ']) {
    const none = await run('read-text', '--window', '11', '--languages', names, ...OFF)
    assert.deepEqual([none.code, /--languages needs language names such as ja-JP,ko-KR/.test(none.err)], [2, true], JSON.stringify(names))
  }

  const auditPath = join(scratch, 'read-text-audit')
  const { helper, rt } = await runtime({ auditPath })
  t.after(() => rt.session.close())
  const whole = { window: 11, unit: 'window points', region: { x: 0, y: 0, width: 800, height: 600 }, scale: 2, columns: ['text', 'x', 'y', 'width', 'height'], lines: TIMETABLE, generation: 1, ms: 12 }
  const reply = await new McpServer(rt).handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'desktop_read_text', arguments: { window: 11 } } })
  assert.deepEqual((reply!.result as any).structuredContent, whole)
  assert.deepEqual((reply!.result as any).content.map((c: { type: string }) => c.type), ['text'], 'words, never the picture they were read from')
  assert.deepEqual(await rt.session.readText(rt.caller, { window: 11 }), whole)
  // A crop reaches the helper as it was given. Nothing names a file: the picture is never written anywhere.
  const cut = await callTool(rt, 'desktop_read_text', { window: 11, crop: '10,20,300,40' }) as { region: unknown }
  assert.deepEqual(cut.region, { x: 10, y: 20, width: 300, height: 40 })
  const asked = helper.of('read_text').at(-1)!
  assert.deepEqual([asked.window, asked.rect, asked.agent.id, asked.out, asked.path], [11, { x: 10, y: 20, width: 300, height: 40 }, 'tester', undefined, undefined])
  const batch = await callTool(rt, 'desktop_batch', { steps: [{ tool: 'desktop_read_text', args: { window: 11, crop: { x: 0, y: 0, w: 400, h: 60 } } }] }) as { ok: boolean; results: { ok: boolean; result: { lines: unknown } }[] }
  assert.deepEqual([batch.ok, batch.results[0]!.result.lines], [true, TIMETABLE])
  assert.deepEqual([helper.of('read_text').length, helper.of('capture').length], [4, 0])
  assert.equal('languages' in asked, false, 'nothing is said about languages unless the caller says it')

  for (const bad of [{ crop: [1, 2, 3, 4] }, { crop: { x: 0, y: 0, width: 0, height: 5 } }, { shot: 'shot_a1' }, { crop: { shot: '', x: 0, y: 0, width: 5, height: 5 } }, { crop: { shot: 7, x: 0, y: 0, width: 5, height: 5 } },
    { languages: [] }, { languages: 'ja-JP' }, { languages: ['ja-JP', ' '] }, { languages: [7] }, { languages: Array.from({ length: 9 }, () => 'ja-JP') }]) {
    await assert.rejects(callTool(rt, 'desktop_read_text', { window: 11, ...bad }), refusedAs('bad_request'), JSON.stringify(bad))
  }
  await assert.rejects(callTool(rt, 'desktop_read_text', { window: 11, crop: 'shot:shot_none:0,0,5,5' }), refusedAs('no_shot'))
  assert.equal(helper.of('read_text').length, 4)

  const audit = readFileSync(auditPath, 'utf8')
  const read = audit.trim().split('\n').map(line => JSON.parse(line)).filter(entry => entry.event === 'screen.read_text')
  assert.deepEqual(read.map(entry => [entry.actionClass, entry.bundle, entry.effect, entry.detail]), Array.from({ length: 4 }, () => ['observe.pixels', 'com.apple.Mail', 'ok', { window: 11, lines: 2 }]))
  assert.doesNotMatch(audit, /Harbour|07:40/)
})

test('read-text passes the languages to expect to the helper, and its word on one it does not know back to the caller', async t => {
  const { helper, rt } = await runtime()
  t.after(() => rt.session.close())
  await callTool(rt, 'desktop_read_text', { window: 11, languages: ['ja-JP', ' ko-KR '] })
  assert.deepEqual(helper.of('read_text').at(-1)!.languages, ['ja-JP', 'ko-KR'])
  assert.deepEqual((await rt.session.readText(rt.caller, { window: 11, languages: ['th-TH'] })).lines, TIMETABLE)
  assert.deepEqual(helper.of('read_text').at(-1)!.languages, ['th-TH'])
  const batch = await callTool(rt, 'desktop_batch', { steps: [{ tool: 'desktop_read_text', args: { window: 11, languages: ['zh-Hans'], crop: '0,0,400,60' } }] }) as { ok: boolean }
  assert.deepEqual([batch.ok, helper.of('read_text').at(-1)!.languages, helper.of('read_text').at(-1)!.rect], [true, ['zh-Hans'], { x: 0, y: 0, width: 400, height: 60 }])
  // Which languages there are is the helper's to say: it knows the Mac it runs on.
  const original = helper.request.bind(helper)
  const unknown = 'languages: "tlh" is not a language the recognizer knows on this Mac; it knows en-US, ja-JP'
  helper.request = async (op, fields) => { const reply = await original(op, fields); if (op === 'read_text') throw refusalFromHelper({ ok: false, error: 'bad_request', detail: unknown }); return reply }
  await assert.rejects(callTool(rt, 'desktop_read_text', { window: 11, languages: ['tlh'] }), (e: unknown) => e instanceof ScreenRefusal && e.code === 'bad_request' && e.message === unknown)
})

test('read-text says how many rows of the helper it could not use', async t => {
  const { helper, rt } = await runtime()
  t.after(() => rt.session.close())
  const sound = await callTool(rt, 'desktop_read_text', { window: 11 }) as object
  assert.equal('dropped' in sound, false)
  const original = helper.request.bind(helper)
  helper.request = async (op, fields) => {
    const reply = await original(op, fields)
    return op === 'read_text' ? { ...reply, lines: [['Harbour', 20, 30, 64, 16, 1], ['Pier 2', 20, 50], [7, 1, 2, 3, 4, 1], ['07:40', 120, 30, 40, 16, 0.5], 'Quay'] } : reply
  }
  const read = await callTool(rt, 'desktop_read_text', { window: 11 }) as { lines: unknown; dropped: number }
  assert.deepEqual([read.lines, read.dropped], [TIMETABLE, 3])
})

test('read-text takes a crop in the pixels of an earlier look, as a look does, and gives its boxes in them', async t => {
  const helper = new ScriptedHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY, caller: 'tester' })
  t.after(() => rt.session.close())
  // A look at half size of the part of the window from (100, 50): one pixel of the image is two points of the window.
  helper.capture = { size: { width: 300, height: 200 }, scale: 0.5, frame: { x: 100, y: 50, width: 600, height: 400 }, window_frame: { x: 0, y: 0, width: 800, height: 600 }, rect: { x: 100, y: 50, width: 600, height: 400 } }
  const look = await callTool(rt, 'desktop_look', { window: 11, crop: '100,50,600,400' }) as { shot: string }
  const original = helper.request.bind(helper)
  helper.request = async (op, fields) => {
    const reply = await original(op, fields)
    return op === 'read_text' ? { ...reply, lines: [['Harbour', 140, 90, 64, 16, 1], ['07:40', 301, 91, 39, 15, 0.5]] } : reply
  }
  const read = await callTool(rt, 'desktop_read_text', { window: 11, crop: { shot: look.shot, x: 10, y: 10, width: 200, height: 100 } }) as { shot: string; unit: string; region: unknown; scale: number; lines: unknown[][] }
  assert.deepEqual(helper.of('read_text').at(-1)!.rect, { x: 120, y: 70, width: 400, height: 200 })
  assert.deepEqual([read.shot, read.region, read.lines], [look.shot, { x: 10, y: 10, width: 200, height: 100 }, [['Harbour', 20, 20, 32, 8], ['07:40', 101, 21, 19, 7]]])
  // The scale goes with the boxes: the look's half pixel a point, not the two of the picture the text was read from.
  assert.equal(read.scale, 0.5)
  assert.equal('cut' in read, false, 'the picture\'s edge cut nothing')
  // The reply names the space its numbers are in: a caller with a picture in hand must not take window points for its pixels.
  assert.equal(read.unit, 'shot pixels')
  // The middle of a box, as a target in the same shot, lands on the word.
  await callTool(rt, 'desktop_act', { act: 'click', window: 11, target: { shot: look.shot, x: 36, y: 24 } })
  assert.deepEqual(helper.of('act').at(-1)!.target, { point: { x: 172, y: 98 } })
  // The whole image, in the other spelling and as a batch step: all the look showed.
  const all = await callTool(rt, 'desktop_batch', { steps: [{ tool: 'desktop_read_text', args: { window: 11, crop: `shot:${look.shot}:0,0,300,200` } }] }) as { results: { result: { shot: string; region: unknown } }[] }
  assert.deepEqual([helper.of('read_text').at(-1)!.rect, all.results[0]!.result.shot, all.results[0]!.result.region], [{ x: 100, y: 50, width: 600, height: 400 }, look.shot, { x: 0, y: 0, width: 300, height: 200 }])
  // A crop that runs past the image is cut at its edge, as a look's is.
  const past = await callTool(rt, 'desktop_read_text', { window: 11, crop: `shot:${look.shot}:250,10,100,50` }) as { region: unknown; cut?: boolean }
  assert.deepEqual([helper.of('read_text').at(-1)!.rect, past.region, past.cut], [{ x: 600, y: 70, width: 100, height: 100 }, { x: 250, y: 10, width: 50, height: 50 }, true])
  // A crop with nothing in the image, a shot of another window, and a window resized since the shot are refused before the helper is asked.
  const before = helper.of('read_text').length
  await assert.rejects(callTool(rt, 'desktop_read_text', { window: 11, crop: `shot:${look.shot}:300,10,100,50` }), refusedAs('bad_point'))
  await assert.rejects(callTool(rt, 'desktop_read_text', { window: 12, crop: `shot:${look.shot}:0,0,10,10` }), refusedAs('bad_point'))
  // So is a crop of less than a point each way, in the words a look gets, in either space.
  const sliver = (e: unknown): boolean => e instanceof ScreenRefusal && e.code === 'bad_request' && e.message === `crop is 0.8x0.8 points inside window 11: it needs at least 1 point each way, which is 0.5 px in shot ${look.shot}`
  await assert.rejects(callTool(rt, 'desktop_read_text', { window: 11, crop: `shot:${look.shot}:10,10,0.4,0.4` }), sliver)
  await assert.rejects(callTool(rt, 'desktop_read_text', { window: 11, crop: '10,10,0.5,0.5' }), refusedAs('bad_request'))
  helper.extraWindows = [{ window: 11, bundle: 'com.apple.Mail', app: 'Mail', title: 'Inbox', frame: { x: 0, y: 0, width: 900, height: 600 }, onscreen: true }]
  const later = await createRuntime({ helper, policyPath: POLICY, caller: 'tester' })
  later.session.shots.add(rt.session.shots.get(look.shot))
  await assert.rejects(callTool(later, 'desktop_read_text', { window: 11, crop: `shot:${look.shot}:0,0,10,10` }), refusedAs('stale_shot'))
  assert.equal(helper.of('read_text').length, before)
  later.session.close()
})

test('read-text is a look to policy: a hidden app and a profile that may not look are refused before the helper is asked', async t => {
  const { helper, rt } = await runtime()
  t.after(() => rt.session.close())
  helper.extraWindows = [{ window: 13, bundle: 'com.1password.1password', app: 'Vault', title: 'Vault', frame: { x: 0, y: 0, width: 400, height: 300 }, onscreen: true }]
  await assert.rejects(callTool(rt, 'desktop_read_text', { window: 13 }), refusedAs('hidden_app'))
  assert.equal(helper.of('read_text').length, 0)
  // Notes is look-only in this policy file, and reading is looking.
  assert.deepEqual((await callTool(rt, 'desktop_read_text', { window: 12 }) as { lines: unknown }).lines, TIMETABLE)
  for (const profile of ['readonly', 'supervised', 'concurrent', 'unattended']) {
    const built = await runtime({ profile })
    assert.deepEqual((await callTool(built.rt, 'desktop_read_text', { window: 11 }) as { lines: unknown }).lines, TIMETABLE, profile)
    built.rt.session.close()
  }
  const file = join(scratch, 'no-look.json')
  writeFileSync(file, JSON.stringify({ version: 1, profiles: { blind: { name: 'blind', effects: { 'observe.metadata': 'allow', 'observe.ax': 'allow', 'observe.pixels': 'deny', 'act.background': 'deny', 'act.foreground': 'deny', 'act.sensitive': 'deny', clipboard: 'deny' } } } }))
  const blind = new MemoryHelper()
  const strict = await createRuntime({ helper: blind, policyPath: file, profile: 'blind', caller: 'tester' })
  for (const tool of ['desktop_read_text', 'desktop_look']) await assert.rejects(callTool(strict, tool, { window: 11 }), refusedAs('policy_denied'), tool)
  assert.deepEqual([blind.of('read_text').length, blind.of('capture').length], [0, 0])
  strict.session.close()
})

test('read-text says the helper is older when it does not know the op, and passes on a locked screen and a missing helper as they are', async t => {
  const { helper, rt } = await runtime()
  t.after(() => rt.session.close())
  const original = helper.request.bind(helper)
  // What a helper from before the op answers, word for word.
  let answer: HelperReply = { ok: false, error: 'bad_request', detail: 'unknown op "read_text"' }
  helper.request = async (op, fields) => { const reply = await original(op, fields); if (op === 'read_text') throw refusalFromHelper(answer); return reply }
  const old = await callTool(rt, 'desktop_read_text', { window: 11 }).then(() => assert.fail('the call was not refused'), (e: unknown) => e as ScreenRefusal)
  assert.deepEqual(old.toJSON(), { code: 'unavailable', message: 'the Clara Screen helper that is running is older than this command and cannot read text; update the app, then try again', detail: { reason: 'read_text_unsupported' } })
  const reply = await new McpServer(rt).handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'desktop_read_text', arguments: { window: 11 } } })
  assert.deepEqual([(reply!.result as any).isError, (reply!.result as any).structuredContent.error.code], [true, 'unavailable'])
  // Any other bad_request is the caller's to read, and so is a locked screen.
  answer = { ok: false, error: 'bad_request', detail: 'crop rect is outside window' }
  await assert.rejects(callTool(rt, 'desktop_read_text', { window: 11, crop: '900,0,10,10' }), (e: unknown) => e instanceof ScreenRefusal && e.code === 'bad_request' && e.message === 'crop rect is outside window')
  answer = { ok: false, error: 'locked', detail: 'the screen is locked or asleep' }
  await assert.rejects(callTool(rt, 'desktop_read_text', { window: 11 }), refusedAs('locked'))
  const none = await run('read-text', '--window', '11', ...OFF)
  assert.deepEqual([none.code, none.json.error.code], [1, 'unavailable'])
})

test('an act reports its effect at the top level, and a batch step that requires one stops the batch when nothing changed', async () => {
  const helper = new ScriptedHelper()
  // A background click that selects no cell: delivered, and nothing moved. Typing always lands somewhere.
  let click = 'no_effect'
  helper.act = f => ({ ok: true, method_used: f.method ?? 'auto', effect: f.act === 'click' ? click : 'changed', took_focus: f.act === 'click', ...(f.act === 'click' ? { focus_restored: false } : {}) })
  const rt = await createRuntime({ helper, policyPath: POLICY, caller: 'tester' })
  const alone = await callTool(rt, 'desktop_act', { act: 'click', window: 11, target: 'point:98,182' }) as Record<string, unknown>
  assert.deepEqual([alone.methodUsed, alone.effect, alone.tookFocus, alone.focusRestored], ['auto', 'no_effect', true, false])
  const cell = { tool: 'desktop_act', args: { act: 'click', window: 11, target: 'point:98,182' } }
  const type = { tool: 'desktop_act', args: { act: 'type', window: 11, text: 'Drink\tPrice' } }
  type Batch = { ok: boolean; completed: number; failedAt?: number; stopped?: boolean; results: { ok: boolean; result?: any; error?: { code: string; message: string; retryable?: boolean; detail?: any } }[] }
  const typed = (): number => helper.of('act').filter(a => a.act === 'type').length

  // Guard the dependency by default. A caller that knows the cell is already selected can opt out.
  const automatic = await callTool(rt, 'desktop_batch', { steps: [cell, type] }) as Batch
  assert.deepEqual([automatic.ok, automatic.failedAt, automatic.stopped, typed()], [false, 0, true, 0])
  const blind = await callTool(rt, 'desktop_batch', { steps: [{ ...cell, requireEffect: false }, type] }) as Batch
  assert.deepEqual([blind.ok, blind.completed, blind.results[0]!.result.effect, typed()], [true, 2, 'no_effect', 1])

  // With it, the text is never typed into the wrong cell.
  const guarded = await callTool(rt, 'desktop_batch', { steps: [{ ...cell, requireEffect: true }, type] }) as Batch
  assert.deepEqual([guarded.ok, guarded.completed, guarded.failedAt, guarded.stopped, guarded.results.length, typed()], [false, 0, 0, true, 1, 1])
  const failed = guarded.results[0]!
  // The click was delivered, so the gate's refusal is not one to send again as it is: a second click is not a retry.
  assert.deepEqual([failed.ok, failed.result.effect, failed.error!.code, failed.error!.retryable, failed.error!.detail], [false, 'no_effect', 'no_effect', false, { step: 0, effect: 'no_effect', reason: 'click_unseen', required: 'not_no_effect', methodUsed: 'auto' }])
  assert.match(failed.error!.message, /steps\[0\] was delivered by auto and changed nothing.*method foreground/)
  // The reason is for the keys that were held back: the stop the rule gives by itself names it too, and the same
  // miss with no such keys after it is a plain no_effect.
  assert.equal(automatic.results[0]!.error!.detail.reason, 'click_unseen')
  const lone = await callTool(rt, 'desktop_batch', { steps: [{ ...cell, requireEffect: true }] }) as Batch
  assert.deepEqual([lone.ok, lone.results[0]!.error!.detail], [false, { step: 0, effect: 'no_effect', required: 'not_no_effect', methodUsed: 'auto' }])
  const aimed = await callTool(rt, 'desktop_batch', { steps: [{ ...cell, requireEffect: true }, { tool: 'desktop_act', args: { act: 'type', window: 11, text: 'Drink', target: 'ref:e3' } }] }) as Batch
  assert.deepEqual([aimed.ok, aimed.results[0]!.error!.detail.reason, typed()], [false, undefined, 1])
  assert.equal(toolFailed('desktop_batch', guarded), true)
  // expectChanged is the same flag. A batch told to go on ends at the click all the same: the text names no target
  // and was for the cell the click was to select. A step after it that is not such text still runs.
  const onward = await callTool(rt, 'desktop_batch', { steps: [{ ...cell, expectChanged: true }, type], continueOnError: true }) as Batch
  assert.deepEqual([onward.ok, onward.failedAt, onward.stopped, onward.results.map(r => r.ok), typed()], [false, 0, true, [false], 1])
  const listed = await callTool(rt, 'desktop_batch', { steps: [{ ...cell, expectChanged: true }, { tool: 'desktop_windows' }], continueOnError: true }) as Batch
  assert.deepEqual([listed.ok, listed.failedAt, listed.stopped, listed.results.map(r => r.ok)], [false, 0, undefined, [false, true]])

  // A canvas with nothing to watch is unknown: true lets it pass, "changed" does not.
  click = 'unknown'
  assert.equal((await callTool(rt, 'desktop_batch', { steps: [{ ...cell, requireEffect: true }, type] }) as Batch).ok, true)
  const strict = await callTool(rt, 'desktop_batch', { steps: [{ ...cell, requireEffect: 'changed' }, type] }) as Batch
  assert.deepEqual([strict.ok, strict.results[0]!.error!.code, strict.results[0]!.error!.retryable, strict.results[0]!.error!.detail.effect, strict.results[0]!.error!.detail.required, typed()], [false, 'no_effect', false, 'unknown', 'changed', 2])
  click = 'changed'
  const fine = await callTool(rt, 'desktop_batch', { steps: [{ ...cell, requireEffect: 'changed' }, { ...type, requireEffect: true }] }) as Batch
  assert.deepEqual([fine.ok, fine.completed, typed()], [true, 2, 3])
  // An intent step is held to the same thing, by the effect of the act that did it.
  click = 'no_effect'
  helper.act = f => ({ method_used: f.method ?? 'auto', effect: 'no_effect' })
  const intent = await callTool(rt, 'desktop_batch', { steps: [{ tool: 'desktop_intent', args: { verb: 'click', window: 11, target: 'Save' }, requireEffect: true }, type] }) as Batch
  assert.deepEqual([intent.ok, intent.results[0]!.result.ok, intent.results[0]!.error!.code, intent.results[0]!.error!.detail.methodUsed, intent.results.length], [false, true, 'no_effect', 'ax', 1])
  // An intent picks its route by strategy, so that is the word it is told; an act is told method, as above.
  assert.match(intent.results[0]!.error!.message, /^steps\[0\] was delivered by ax and changed nothing visible\. Check the target before retrying with strategy foreground\./)
  // A set_field whose field already holds the text changed nothing because nothing needed doing. The intent read the
  // field to know that and says `already`, so the step passes under either form and is not listed as unverified.
  helper.tree = f => ({ text: 'e1 AXWindow "Inbox"\n  e5 AXTextField "Vessel" value="Ferry Aurora"', refs: 2, truncated: false, window: f.window, generation: 1,
    ...(f.ref === 'e5' ? { element: { ref: 'e5', role: 'AXTextField', value: 'Ferry Aurora', valueTruncated: false } } : {}) })
  for (const requireEffect of [true, 'changed', undefined]) {
    const vessel = { tool: 'desktop_intent', args: { verb: 'set_field', window: 11, target: 'Vessel', text: 'Ferry Aurora' }, ...(requireEffect ? { requireEffect } : {}) }
    const held = await callTool(rt, 'desktop_batch', { steps: [vessel] }) as Batch & { unverified?: number[] }
    assert.deepEqual([held.ok, held.completed, held.unverified, held.results[0]!.result.detail], [true, 1, undefined, { methodUsed: 'auto', effect: 'no_effect', ref: 'e5', already: true }], String(requireEffect))
  }
  helper.tree = undefined

  // The flag is checked with the rest of the list, before anything runs.
  const before = helper.of('act').length
  await assert.rejects(callTool(rt, 'desktop_batch', { steps: [type, { ...cell, requireEffect: 'yes' }] }), refusedAs('bad_request'))
  await assert.rejects(callTool(rt, 'desktop_batch', { steps: [type, { tool: 'desktop_windows', requireEffect: true }] }), refusedAs('bad_request'))
  assert.equal(helper.of('act').length, before)
  // From the command line, the flag rides in the steps.
  const parsed = toolCall(['batch'], { steps: JSON.stringify([{ ...cell, requireEffect: true }, type]) })
  assert.deepEqual((parsed.args.steps as { requireEffect?: boolean }[]).map(s => s.requireEffect), [true, undefined])
  rt.session.close()
})

test('settleMs gives a slow window longer before the effect is read: on an act, a batch step and the command line', async () => {
  const { helper, rt } = await runtime()
  const press = { act: 'press', window: 11, target: 'ref:e3' }
  await callTool(rt, 'desktop_act', { ...press, settleMs: 900 })
  assert.equal(helper.of('act').at(-1)!.settle_ms, 900)
  await callTool(rt, 'desktop_act', press)
  assert.equal('settle_ms' in helper.of('act').at(-1)!, false, 'left out, the helper keeps its own 200 ms')
  const batch = await callTool(rt, 'desktop_batch', { steps: [{ tool: 'desktop_act', args: { ...press, settleMs: 0 } }, { tool: 'desktop_act', args: { ...press, settleMs: 2000 } }] }) as { ok: boolean }
  assert.deepEqual([batch.ok, helper.of('act').slice(-2).map(a => a.settle_ms)], [true, [0, 2000]])
  // The helper holds any wait to two seconds. More is refused here, not cut short without a word.
  const sent = helper.of('act').length
  for (const settleMs of [2001, -1, 250.5, '900', '', true]) {
    await assert.rejects(callTool(rt, 'desktop_act', { ...press, settleMs }), (e: unknown) => e instanceof ScreenRefusal && e.code === 'bad_request' && e.message === 'settleMs must be an integer from 0 to 2000', String(settleMs))
  }
  assert.equal(helper.of('act').length, sent, 'and nothing reached the helper')
  const schema = TOOLS.find(t => t.name === 'desktop_act')!.inputSchema.properties.settleMs as { type: string; minimum: number; maximum: number }
  assert.deepEqual([schema.type, schema.minimum, schema.maximum], ['integer', 0, 2000])
  await rt.session.close()
  // From the command line it is --settle-ms, held to the same bounds before the helper is asked.
  assert.deepEqual(toolCall(['act', 'press'], { window: '11', target: 'e3', 'settle-ms': '900' }).args, { act: 'press', window: 11, target: { ref: 'e3' }, settleMs: 900 })
  assert.match((await run('help')).out, /--settle-ms n waits/)
  const long = await run(...OFF, 'act', 'press', '--window', '11', '--target', 'e3', '--settle-ms', '5000', '--compact')
  assert.deepEqual([long.code, long.json.error.code, long.json.error.message], [1, 'bad_request', 'settleMs must be an integer from 0 to 2000'])
  // An empty value is not 0, which would read the effect at once: a shell variable that was never set is refused.
  for (const empty of [['--settle-ms', ''], ['--settle-ms', '  '], ['--settle-ms=']]) {
    const none = await run(...OFF, 'act', 'press', '--window', '11', '--target', 'e3', ...empty, '--compact')
    assert.deepEqual([none.code, none.out, none.err.split('\n')[0]], [2, '', 'clara-screen: --settle-ms must be a number'], JSON.stringify(empty))
  }
  assert.equal(toolCall(['act', 'press'], { window: '11', target: 'e3', 'settle-ms': '0' }).args.settleMs, 0, 'a 0 that was typed is 0')
})

test('an audit file gets a line per decision', async () => {
  const auditPath = join(scratch, 'audit.jsonl')
  const { helper, rt } = await runtime({ auditPath })
  await callTool(rt, 'desktop_intent', { verb: 'click', window: 11, target: 'Save' })
  const lines = readFileSync(auditPath, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.deepEqual(lines.map(l => l.event), ['policy.decision', 'policy.decision', 'intent.result'])
  assert.ok(lines.every(l => l.caller.id === 'tester'))
  // A line says who asked. The colour their cursor is drawn in goes to the helper and stays out of the file.
  assert.deepEqual(lines.map(l => l.caller), lines.map(() => ({ id: 'tester', name: 'tester' })))
  assert.doesNotMatch(readFileSync(auditPath, 'utf8'), /colour|#[0-9a-f]{6}/)
  assert.deepEqual([...new Set(helper.calls.filter(c => c.fields.agent).map(c => c.fields.agent.colour))], [callerColour('tester')])
})

test('an act leaves the same audit line through the CLI, a batch and MCP', async () => {
  const auditPath = join(scratch, 'audit-parity.jsonl')
  const { rt, helper } = await runtime({ auditPath })
  // The helper names the element an act was aimed at in its reply. Keys with no target are aimed at none.
  const rest = helper.request.bind(helper)
  helper.request = async (op, fields) => op !== 'act' ? rest(op, fields)
    : { method_used: 'ax', ...(fields?.target ? { acted: { role: 'textField', label: 'Subject' } } : {}) }
  const TYPED = 'sesame42 as typed'
  // Each surface in its own spelling: flags, a step's arguments, and a tools/call with a target written as a string.
  const cli = [toolCall(['act', 'type'], { window: '11', target: 'e5', text: TYPED }), toolCall(['act', 'keys'], { window: '11', keys: 'cmd+a, 4, opt+n, return' })]
  for (const call of cli) await callTool(rt, call.name, call.args)
  const batch = await callTool(rt, 'desktop_batch', { steps: [
    { tool: 'desktop_act', args: { act: 'type', window: 11, target: { ref: 'e5' }, text: TYPED } },
    { tool: 'desktop_act', args: { act: 'keys', window: 11, keys: ['cmd+a', '4', 'opt+n', 'return'] } },
  ] }) as { ok: boolean }
  assert.equal(batch.ok, true)
  const server = new McpServer(rt)
  for (const args of [{ act: 'type', window: 11, target: 'ref:e5', text: TYPED }, { act: 'keys', window: 11, keys: ['cmd+a', '4', 'opt+n', 'return'] }]) {
    const reply = await server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'desktop_act', arguments: args } })
    assert.equal((reply!.result as { isError: boolean }).isError, false)
  }

  const file = readFileSync(auditPath, 'utf8')
  const acts = file.trim().split('\n').map(l => JSON.parse(l)).filter(l => l.event === 'screen.act').map(({ at: _at, ...line }) => line)
  assert.equal(acts.length, 6)
  const [typed, keyed] = acts
  assert.deepEqual(typed.detail, { window: 11, act: 'type', methodUsed: 'ax', target: { ref: 'e5' }, acted: { role: 'textField', label: 'Subject' }, textLength: TYPED.length })
  assert.deepEqual(keyed.detail, { window: 11, act: 'keys', methodUsed: 'ax', keys: ['cmd+a', 'char', 'char', 'return'] })
  assert.deepEqual(acts, [typed, keyed, typed, keyed, typed, keyed], 'line for line, whichever surface the act came through')
  assert.ok(!file.includes('sesame'), 'and the file holds none of the typed text')
})

// vla-check

/** Just enough of a vla_protocol server to say hello. */
async function pointerServer(): Promise<{ url: string; close(): Promise<void> }> {
  const open = new Set<{ destroy(): void }>()
  const server = createServer((_req, res) => { res.statusCode = 404; res.end() })
  server.on('upgrade', (req, socket) => {
    const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    socket.on('error', () => {})
    open.add(socket)
    socket.on('data', chunk => {
      const opcode = chunk[0]! & 0x0f
      if (opcode === 8) { socket.end(Buffer.from([0x88, 0])); return }
      let length = chunk[1]! & 0x7f, offset = 2
      if (length === 126) { length = chunk.readUInt16BE(2); offset = 4 }
      const mask = chunk.subarray(offset, offset + 4), payload = Buffer.from(chunk.subarray(offset + 4, offset + 4 + length))
      for (let i = 0; i < payload.length; i++) payload[i]! ^= mask[i % 4]!
      if (decodeVla(payload).type !== 'config') return
      const reply = encodeVla({ type: 'server_config', protocol_version: 106, control_hz: 30, image_schedule: { request_stride: 4, images_per_request: 1, image_stride: 1, image_on_every_capture: false }, play: { button_threshold: 0.5, cursor_deadzone: 0, scroll_threshold: 0.5, scroll_gain: 1 }, combine: { name: 'replace', numbers: {} }, allowed_features: [], model: 'Dexter-1-0.8B' })
      socket.write(Buffer.concat([Buffer.from(reply.length < 126 ? [0x82, reply.length] : [0x82, 126, reply.length >> 8, reply.length & 255]), reply]))
    })
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  // A connection that was upgraded is no longer one of the server's own: it is ended here, or a client that went
  // without a closing frame would keep close() waiting for good.
  return { url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws`, close: () => new Promise(r => { for (const socket of open) socket.destroy(); server.closeAllConnections(); server.close(() => r()) }) }
}

test('vla-check reports an unconfigured, an offline and a live pointer model, and exits 0 only for the live one', async () => {
  const saved = process.env.CLARA_SCREEN_VLA_URLS
  delete process.env.CLARA_SCREEN_VLA_URLS
  try {
    const none = await run('vla-check')
    assert.deepEqual([none.code, none.json.configured, none.json.available, none.json.reason, none.json.endpoints], [1, false, false, 'unconfigured', []])
    assert.match(none.json.fallback, /ax, window_event, foreground_event, cdp/)

    const t0 = Date.now()
    const offline = await run('vla-check', '--vla-url', 'ws://127.0.0.1:9/ws')
    assert.ok(Date.now() - t0 < 2_500, 'an offline endpoint is reported quickly')
    assert.deepEqual([offline.code, offline.json.configured, offline.json.available, offline.json.reason], [1, true, false, 'unreachable'])
    assert.deepEqual([offline.json.endpoints[0].url, offline.json.endpoints[0].available, typeof offline.json.endpoints[0].error], ['ws://127.0.0.1:9/ws', false, 'string'])

    const server = await pointerServer()
    try {
      const live = await run('vla-check', '--vla-url', server.url, '--vla-url', 'ws://127.0.0.1:9/ws')
      assert.deepEqual([live.code, live.json.available], [0, true])
      assert.deepEqual([live.json.endpoints[0].available, live.json.endpoints[0].model, live.json.endpoints[0].controlHz, live.json.endpoints[1].available], [true, 'Dexter-1-0.8B', 30, false])
      assert.equal(typeof live.json.endpoints[0].latencyMs, 'number')
      // The same endpoint through the health command.
      const health = await run(...OFF, '--vla-url', server.url, 'health')
      assert.deepEqual([health.json.backends.vla.available, health.json.vla.endpoints[0].model], [true, 'Dexter-1-0.8B'])
    } finally { await server.close() }
  } finally { if (saved !== undefined) process.env.CLARA_SCREEN_VLA_URLS = saved }
})

test('the stand-in pointer server closes though a client ended with no closing frame, as a child ended by its time limit does', async () => {
  const server = await pointerServer()
  const client = connect(Number(new URL(server.url).port), '127.0.0.1').on('error', () => {})
  const upgraded = await new Promise<boolean>(resolve => {
    client.once('data', () => resolve(true)).once('close', () => resolve(false))
    client.write('GET /ws HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA==\r\n\r\n')
  })
  // The client's side ends and nothing more is sent: the server reads the end of the connection and no goodbye.
  client.end()
  let timer: ReturnType<typeof setTimeout> | undefined
  const closed = await Promise.race([server.close().then(() => 'closed'), new Promise(resolve => { timer = setTimeout(() => resolve('still waiting'), 10_000) })])
  clearTimeout(timer)
  client.destroy()
  assert.deepEqual([upgraded, closed], [true, 'closed'])
})

test('CLI health exits naturally after probing VLA and CDP sockets', async t => {
  const server = await pointerServer()
  // The runner waits for a hook outside the test's own time limit, and for as long as it takes: this one has its own.
  t.after(() => server.close(), { timeout: 10_000 })
  // CDP health only needs a WebSocket handshake. Both probes must actually connect.
  // beforeExit also guards against hiding a leaked handle by calling process.exit().
  const hook = "process.once('beforeExit', () => process.stderr.write('natural exit'))"
  const result = await promisify(execFile)(process.execPath, [
    `--import=data:text/javascript,${encodeURIComponent(hook)}`,
    CLI, 'health', '--vla-url', server.url, '--cdp-url', server.url,
  ], { env: ENV, timeout: 1_200 })
  assert.match(result.stderr, /natural exit/)
  const { backends } = JSON.parse(result.stdout)
  assert.deepEqual([backends.vla.available, backends.cdp.available], [true, true])
})

test('the files run under plain node, as the bin entries do', async () => {
  const profiles = await shell(CLI, ['policy', 'profiles', '--compact'])
  assert.equal(profiles.code, 0, profiles.stderr)
  assert.deepEqual(JSON.parse(profiles.stdout).profiles.map((p: { name: string }) => p.name), ['readonly', 'supervised', 'concurrent', 'unattended'])
  const piped = await shell(CLI, ['policy', 'profiles'])
  assert.equal(piped.stdout, profiles.stdout, 'a pipe gets one line without asking')
  assert.equal(piped.stdout.trimEnd().includes('\n'), false)
  const health = await shell(CLI, ['health', '--compact'])
  assert.equal(health.code, 0, health.stderr)
  assert.equal(JSON.parse(health.stdout).backends.vla.reason, 'unconfigured')
  const check = await shell(CLI, ['vla-check'])
  assert.equal(check.code, 1)
  assert.equal(JSON.parse(check.stdout).configured, false)
  const usage = await shell(CLI, ['nonsense'])
  assert.deepEqual([usage.code, usage.stdout], [2, ''])
  const refused = await shell(CLI, ['windows', '--compact'])
  assert.deepEqual([refused.code, JSON.parse(refused.stdout).error.code], [1, 'unavailable'])
})

// MCP

test('an MCP client that names itself becomes the caller, with the colour for its new id unless one was chosen', async () => {
  const start = async (extra: object = {}) => {
    const rt = await createRuntime({ helper: new MemoryHelper(), policyPath: POLICY, ...extra })
    await new McpServer(rt).handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test-client', version: '1' } } })
    return rt.caller
  }
  const saved = process.env.CLARA_SCREEN_CALLER
  delete process.env.CLARA_SCREEN_CALLER
  try {
    const id = `mcp-test-client-${process.pid}`
    assert.deepEqual(await start(), { id, name: 'test-client', colour: callerColour(id) })
    assert.deepEqual(await start({ colour: '#36c' }), { id, name: 'test-client', colour: '#3366cc' })
    // A host that named the caller keeps its name, and the colour that goes with it.
    assert.deepEqual(await start({ caller: 'tester' }), { id: 'tester', name: 'tester', colour: callerColour('tester') })
  } finally { if (saved !== undefined) process.env.CLARA_SCREEN_CALLER = saved }
})

test('a server that was started with a caller name keeps it when its client names itself, and with it the profile a policy file binds to that name', async () => {
  // A policy file of our own. It binds the name a host gave its server to the profile that sends nothing.
  const bound = join(scratch, 'policy-bound.json')
  writeFileSync(bound, JSON.stringify({ version: 1, callers: { 'cli-ops': 'readonly' } }))
  const hello = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test-client', version: '1' } } }
  const start = async (options: object) => {
    const helper = new MemoryHelper()
    const rt = await createRuntime({ helper, policyPath: bound, ...options })
    const server = new McpServer(rt)
    await server.handle(hello)
    return { helper, rt, server }
  }
  // The caller once the client has named itself, what the server then says of its policy, and what an act comes to.
  const served = async (options: object) => {
    const { helper, rt, server } = await start(options)
    const tool = async (name: string, args: object) => ((await server.handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } }))!.result as { structuredContent: any }).structuredContent
    const shown = await tool('desktop_policy', { action: 'show' })
    const act = await tool('desktop_act', { act: 'type', window: 11, text: 'hello' })
    return { caller: rt.caller, shown: [shown.caller, shown.profile.name, shown.source], act: act.error?.code ?? 'sent', sent: helper.of('act').length }
  }
  const saved = process.env.CLARA_SCREEN_CALLER
  delete process.env.CLARA_SCREEN_CALLER
  try {
    const ops = { caller: { id: 'cli-ops', name: 'cli-ops', colour: callerColour('cli-ops') }, shown: ['cli-ops', 'readonly', 'caller'], act: 'policy_denied', sent: 0 }
    // Named by the option, as a host that embeds the server gives it and as `--caller` on its command line comes to.
    assert.deepEqual(await served({ caller: 'cli-ops' }), ops)
    assert.deepEqual(await served(serverOptionsFromArgv(['--caller', 'cli-ops'])), ops)
    // Named by the variable.
    process.env.CLARA_SCREEN_CALLER = 'cli-ops'
    assert.deepEqual(await served({}), ops)
    delete process.env.CLARA_SCREEN_CALLER
    // Nobody named this one. It takes its client's name as before, and the file binds nothing to that.
    const id = `mcp-test-client-${process.pid}`
    assert.deepEqual(await served({}), { caller: { id, name: 'test-client', colour: callerColour(id) }, shown: [id, 'concurrent', 'default'], act: 'sent', sent: 1 })

    // A name that is given and holds nothing is read as it was: the option with nothing after it is no command
    // line, an empty variable is no name, and an empty name that a host hands over is the name, and kept.
    for (const argv of [['--caller', ''], ['--caller=']]) assert.throws(() => serverOptionsFromArgv(argv), (e: unknown) => e instanceof OptionError && e.message === '--caller needs a value', argv.join(' '))
    process.env.CLARA_SCREEN_CALLER = ''
    assert.equal((await start({})).rt.caller.id, id)
    delete process.env.CLARA_SCREEN_CALLER
    assert.deepEqual((await start({ caller: '' })).rt.caller, { id: '', name: '', colour: callerColour('') })
  } finally { if (saved === undefined) delete process.env.CLARA_SCREEN_CALLER; else process.env.CLARA_SCREEN_CALLER = saved }
})

test('a client is named once: introduced again under another name it keeps the first, and no caller that is on the runtime after that is renamed', async () => {
  const introduce = (server: McpServer, name: string) => server.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name, version: '1' } } })
  // A server that nobody named, with the caller that was made up for it.
  const unnamed = async () => { const rt = await createRuntime({ helper: new MemoryHelper(), policyPath: POLICY }); return { rt, server: new McpServer(rt), madeUp: rt.caller } }
  const saved = process.env.CLARA_SCREEN_CALLER
  delete process.env.CLARA_SCREEN_CALLER
  try {
    // A client whose own name begins as the made-up id does, introduced twice with two names.
    const { rt, server, madeUp } = await unnamed()
    const id = `mcp-cli-first-${process.pid}`
    assert.match(madeUp.id, /^cli-/)
    await introduce(server, 'cli-first')
    assert.deepEqual(rt.caller, { id, name: 'cli-first', colour: callerColour(id) })
    await introduce(server, 'cli-second')
    assert.deepEqual(rt.caller, { id, name: 'cli-first', colour: callerColour(id) })
    // The mark went with the rename, and it decides alone: the made-up caller itself, put back on the runtime by
    // hand, is renamed no more.
    rt.caller = madeUp
    await introduce(server, 'cli-third')
    assert.equal(rt.caller, madeUp)

    // A caller that a host puts on the runtime by hand is one that somebody named, whatever its id begins with: the
    // second one here begins as the made-up id does, and is no username with `cli-` in front.
    const late = await unnamed()
    for (const byHand of [{ id: 'robot', name: 'robot' }, { id: `${late.madeUp.id}-robot`, name: 'robot' }]) {
      late.rt.caller = byHand
      await introduce(late.server, 'test-client')
      assert.equal(late.rt.caller, byHand, byHand.id)
    }
    // And a host that sets the variable in its own process after the runtime is made keeps the caller it has, as before.
    const later = await unnamed()
    process.env.CLARA_SCREEN_CALLER = 'named-late'
    await introduce(later.server, 'test-client')
    assert.equal(later.rt.caller, later.madeUp)
  } finally { if (saved === undefined) delete process.env.CLARA_SCREEN_CALLER; else process.env.CLARA_SCREEN_CALLER = saved }
})

test('initialize negotiates a version and names the server; notifications get no reply', async () => {
  const { rt } = await runtime()
  const server = new McpServer(rt)
  const init = await server.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test-client', version: '1' } } })
  assert.deepEqual([init!.jsonrpc, init!.id], ['2.0', 1])
  const result = init!.result as { protocolVersion: string; capabilities: unknown; serverInfo: unknown; instructions: string }
  assert.equal(result.protocolVersion, '2024-11-05')
  assert.deepEqual(result.capabilities, { tools: { listChanged: false } })
  assert.deepEqual(result.serverInfo, { name: 'clara-screen', version: '0.5.0' })
  assert.match(result.instructions, /desktop_windows/)
  assert.match(result.instructions, /menubar: true.*left-side.*Window Server.*Menubar.*desktop_ax.*query/)
  const newer = await server.handle({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '2099-01-01' } })
  assert.equal((newer!.result as { protocolVersion: string }).protocolVersion, MCP_PROTOCOL_VERSIONS[0])
  // A revision the server speaks is answered with itself, the latest included: a client is not sent back to an older
  // one. One it does not know is answered with the latest.
  const answered = async (protocolVersion: unknown) => ((await server.handle({ jsonrpc: '2.0', id: 3, method: 'initialize', params: { protocolVersion } }))!.result as { protocolVersion: string }).protocolVersion
  for (const version of ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']) assert.equal(await answered(version), version)
  assert.equal(await answered('2025-11-26'), '2025-11-25')
  // What is no text names no revision. Left out, or null, a number, a list, an object, true: each is answered with
  // the latest, and none is handed back as the revision that was agreed.
  for (const none of [undefined, null, 20251125, ['2025-06-18'], { revision: '2025-06-18' }, true]) assert.equal(await answered(none), '2025-11-25', JSON.stringify(none))
  // 2025-11-25 has tasks, and the server offers none: a call that asks to run as one is run and answered as any other.
  const plain = await server.handle({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'desktop_policy', arguments: { action: 'profiles' }, task: { ttl: 60_000 } } })
  assert.deepEqual([Object.keys(plain!.result as object), (plain!.result as { isError: boolean }).isError], [['content', 'structuredContent', 'isError'], false])

  assert.equal(server.initialized, false)
  assert.equal(await server.handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), undefined)
  assert.equal(server.initialized, true)
  assert.equal(await server.handle({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 9 } }), undefined)
  assert.deepEqual(await server.handle({ jsonrpc: '2.0', id: 'p', method: 'ping' }), { jsonrpc: '2.0', id: 'p', result: {} })
})

test('a pointer model run that did not finish is a failure on both surfaces, like an intent that did not succeed', () => {
  assert.equal(toolFailed('desktop_vla', { results: [{ ok: true }, { ok: false, outcome: 'timeout' }] }), true)
  assert.equal(toolFailed('desktop_vla', { results: [{ ok: true }] }), false)
  assert.equal(toolFailed('desktop_intent', { ok: false }), true)
  assert.equal(toolFailed('desktop_intent', { ok: true }), false)
  assert.equal(toolFailed('desktop_windows', { windows: [] }), false)
})

test('tools/list offers porcelain and plumbing with schemas', async () => {
  const { rt } = await runtime()
  const listed = await new McpServer(rt).handle({ jsonrpc: '2.0', id: 3, method: 'tools/list' })
  const tools = (listed!.result as { tools: { name: string; description: string; inputSchema: { type: string; properties: Record<string, unknown>; required?: string[] } }[] }).tools
  const names = tools.map(t => t.name)
  for (const name of ['desktop_intent', 'desktop_clipboard', 'desktop_windows', 'desktop_look', 'desktop_ax', 'desktop_act', 'desktop_vla', 'desktop_health', 'desktop_policy']) assert.ok(names.includes(name), name)
  assert.equal(names[0], 'desktop_intent', 'porcelain first')
  assert.equal(new Set(names).size, names.length)
  // No schema names a dialect, so from the 2025-11-25 revision on a client reads each as JSON Schema 2020-12. None may
  // use a form that is not valid there or reads otherwise: a list of schemas as `items`, a boolean exclusive bound,
  // `definitions`, `dependencies`, `additionalItems`, or a `$ref`. The keys of `properties` are argument names.
  const dialect = (schema: unknown, at: string): void => {
    if (!schema || typeof schema !== 'object') return
    for (const [key, value] of Object.entries(schema)) {
      const here = `${at}.${key}`
      if (key === 'properties') { for (const [name, sub] of Object.entries(value as object)) dialect(sub, `${here}.${name}`); continue }
      if (['description', 'default', 'enum', 'required'].includes(key)) continue
      assert.ok(!['$schema', '$ref', 'definitions', 'dependencies', 'additionalItems'].includes(key), here)
      assert.ok(!(key === 'items' && Array.isArray(value)) && !(/^exclusiveM(in|ax)imum$/.test(key) && typeof value === 'boolean'), here)
      for (const part of Array.isArray(value) ? value : [value]) dialect(part, here)
    }
  }
  for (const tool of tools) {
    assert.equal(tool.inputSchema.type, 'object', tool.name)
    assert.ok(tool.description.length > 20, tool.name)
    for (const key of tool.inputSchema.required ?? []) assert.ok(key in tool.inputSchema.properties, `${tool.name}.${key}`)
    // What the same revision asks of a name: letters, digits, underscore, hyphen and dot, 128 at most.
    assert.match(tool.name, /^[A-Za-z0-9_.-]{1,128}$/)
    dialect(tool.inputSchema, tool.name)
  }
  const menubar = tools.find(tool => tool.name === 'desktop_ax')!.inputSchema.properties.menubar as { description: string }
  assert.match(menubar.description, /left-side main menu bar.*File, Edit.*right-side status items.*Window Server.*Menubar/)
  assert.match(tools.find(tool => tool.name === 'desktop_windows')!.description, /Window Server.*Menubar.*desktop_ax.*query/)
  const intent = tools[0]!
  assert.deepEqual(intent.inputSchema.required, ['window'])
  assert.deepEqual((intent.inputSchema.properties.intent as { enum: string[] }).enum, (intent.inputSchema.properties.verb as { enum: string[] }).enum)
  await assert.rejects(callTool(rt, 'desktop_intent', { window: 11 }), /verb is one of/)
  assert.deepEqual((intent.inputSchema.properties.verb as { enum: string[] }).enum, ['click', 'drag', 'set_field', 'menu', 'scroll_until', 'choose'])
  assert.match(intent.description, /choose: ax > foreground/)
  assert.match(intent.description, /One approval per route covers its focus, keys, presses, click and Escape\./)
  assert.match(intent.description, /already \(nothing was sent\); no match, or several, is not_found with error\.detail\.options or candidates\./)
  assert.doesNotMatch(intent.description, /pop-up button|combo box/, 'the roles are in the docs: the description says "a dropdown"')
  assert.match(intent.description, /Verbs: click, drag, set_field, menu, scroll_until, choose\./)
  assert.match((intent.inputSchema.properties.text as { description: string }).description, /choose: the option/)
  assert.deepEqual((intent.inputSchema.properties.strategy as { enum: string[] }).enum, ['auto', 'ax', 'cdp', 'vla', 'event', 'foreground'])
  assert.match(intent.description, /click: ax > cdp > vla > window_event > foreground/)
  assert.match(intent.description, /drag: cdp > vla\+cdp > vla\+foreground > foreground/)
})

test('tools/list keeps to the part of JSON Schema that readers of tool parameters share, and to a size in bytes: one type for every schema, no union, no keyword off the list', async () => {
  const { rt } = await runtime()
  const reply = await new McpServer(rt).handle({ jsonrpc: '2.0', id: 4, method: 'tools/list' })
  const tools = (reply!.result as { tools: { name: string; description: string; inputSchema: Record<string, unknown> }[] }).tools
  // A client hands the list to a reader of tool parameters: a validator, or whatever makes a typed parameter of
  // each property. Several of those know only a part of JSON Schema, and one that meets a schema it cannot read
  // may refuse the whole list, not the one tool. No such reader is asked here. So each rule below has a reason
  // that can be checked without one: in the schema dialects, or in what a typed parameter can hold. What the list
  // may not say, a description says in words, and a call is held to the table all the same (the test after this).
  //
  // 1. Every schema names one type, by one of these words. A schema with no type takes any value and a list of
  //    types several kinds, and neither is one typed parameter. A list of types is not in the OpenAPI 3.0 schema
  //    object either, where a type is one word.
  const TYPES = ['string', 'number', 'integer', 'boolean', 'array', 'object']
  // 2. No keyword but these. Each has had one meaning in JSON Schema from draft 4 to 2020-12 and has it in the
  //    OpenAPI 3.0 schema object. That leaves out:
  //    - every union (anyOf, oneOf, allOf, not). A value of several shapes has no one type (rule 1), so the list
  //      names one shape and the description says the others. A union under a type of its own says only which
  //      keys are needed, in branches that are schemas with no type, and that is said in words as well.
  //    - an exclusive bound. It is a number in JSON Schema from draft 6 on and a boolean before that and in
  //      OpenAPI 3.0, so one reading of it is always wrong. minimum reads alike in all of them.
  //    - what no tool needs today ($ref, const, format, pattern and the like). A tool that comes to need one
  //      fails here, which makes the keyword a decision.
  //    additionalProperties is how a client that validates is told that a call takes no other key.
  const KEYWORDS = ['type', 'description', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'minimum', 'maximum', 'minItems', 'maxItems', 'minProperties', 'default']
  const faults: string[] = []
  const once = (list: unknown[]): boolean => new Set(list).size === list.length
  const walk = (schema: unknown, at: string): void => {
    if (!schema || typeof schema !== 'object' || Array.isArray(schema)) { faults.push(`${at} is no schema`); return }
    const s = schema as Record<string, unknown>
    const { type, description, items, required, additionalProperties } = s
    const values = s.enum
    if (typeof type !== 'string' || !TYPES.includes(type)) faults.push(`${at}: type ${JSON.stringify(type)}`)
    for (const key of Object.keys(s)) if (!KEYWORDS.includes(key)) faults.push(`${at}: ${key}`)
    if (description !== undefined && (typeof description !== 'string' || !description)) faults.push(`${at}: description`)
    // 3. An enum is a list of strings on a string, at least one and each once. A reader that makes names out of an
    //    enum has no name for true or 2, and an enum of true and false says no more than the type boolean does.
    //    Before draft 6 an enum with nothing in it, or with a value twice, is not allowed.
    if (values !== undefined && (type !== 'string' || !Array.isArray(values) || !values.length || !once(values) || values.some(value => typeof value !== 'string'))) faults.push(`${at}: enum`)
    // 4. A list says what it holds, as one schema, and nothing else has items. The OpenAPI 3.0 schema object asks
    //    for items on a list, and a list of schemas there, one for each place, is in neither it nor 2020-12.
    if (type === 'array' ? !items || Array.isArray(items) : items !== undefined) faults.push(`${at}: items`)
    if (items !== undefined) walk(items, `${at}[]`)
    // 5. Properties, required keys and a closed set of keys are an object's. The required keys are among its
    //    properties, at least one and each once. A key twice is allowed in no draft, and an empty list not before
    //    draft 6 or in OpenAPI 3.0. A key that is required and not described gives a reader no parameter to make.
    //    A set of keys is closed with false or left open: a schema there would describe keys the list does not name.
    const properties = (type === 'object' && s.properties && typeof s.properties === 'object' ? s.properties : {}) as Record<string, unknown>
    if (type !== 'object' && ['properties', 'required', 'additionalProperties', 'minProperties'].some(key => key in s)) faults.push(`${at}: a keyword of an object on ${String(type)}`)
    if (required !== undefined && !(Array.isArray(required) && required.length > 0 && once(required) && required.every(key => typeof key === 'string' && key in properties))) faults.push(`${at}: required`)
    if (additionalProperties !== undefined && additionalProperties !== false) faults.push(`${at}: additionalProperties`)
    // 6. A range is a number's and a count of items a list's. JSON Schema passes over a keyword on a type it is
    //    not for, so one there is a mistake, and a reader that is stricter than JSON Schema may refuse it.
    if (type !== 'number' && type !== 'integer' && ('minimum' in s || 'maximum' in s)) faults.push(`${at}: a range on ${String(type)}`)
    if (type !== 'array' && ('minItems' in s || 'maxItems' in s)) faults.push(`${at}: a count of items on ${String(type)}`)
    for (const [name, sub] of Object.entries(properties)) walk(sub, `${at}.${name}`)
  }
  for (const tool of tools) {
    walk(tool.inputSchema, tool.name)
    // The arguments of a tool are an object that lists its keys, and closed.
    assert.deepEqual([tool.inputSchema.type, typeof tool.inputSchema.properties, tool.inputSchema.additionalProperties], ['object', 'object', false], tool.name)
  }
  assert.deepEqual(faults, [])

  // Which shape the list names for each value that takes more than one, and the words of its description that say
  // the other. The other is taken as before. A caller that sends it is served, and one that checks its arguments
  // against the list first sends the one named here.
  const named = (path: string): { type?: unknown; description?: string } => path.split('.').reduce<any>((schema, key) => key.endsWith('[]') ? schema?.properties?.[key.slice(0, -2)]?.items : schema?.properties?.[key], { properties: Object.fromEntries(tools.map(tool => [tool.name, tool.inputSchema])) }) ?? {}
  const SHAPES: Record<string, [type: string, other: RegExp]> = {
    'desktop_act.keys': ['array', /A string is a list of one\./],
    'desktop_intent.path': ['array', / or "File>Export>PNG"/],
    'desktop_act.target': ['object', /Or the same as a string: /],
    'desktop_act.to': ['object', /Or the same as a string: /],
    'desktop_act.path[]': ['object', /Or the same as a string: /],
    'desktop_intent.target': ['string', / or an object with any of /],
    'desktop_intent.from': ['string', / or an object with any of /],
    'desktop_intent.to': ['string', / or an object with any of /],
    'desktop_intent.container': ['string', / or an object with any of /],
    'desktop_look.crop': ['object', / or "x,y,w,h"/],
    'desktop_read_text.crop': ['object', /as desktop_look takes it/],
    'desktop_intent.roi': ['object', / or "100,40,300,200"/],
    'desktop_vla.roi': ['object', / or "100,40,300,200"/],
    'desktop_window.display': ['string', / or numeric display id/],
    'desktop_batch.steps[].requireEffect': ['boolean', /"changed": /],
    'desktop_batch.steps[].expectChanged': ['boolean', /Alias for requireEffect/],
    // Text says both that a lease takes, the digits of a window and the word. The number is the other shape.
    'desktop_lease.window': ['string', /A window number, or "foreground"/],
  }
  for (const expect of ['desktop_intent.expect', 'desktop_act.expect', 'desktop_batch.expect', 'desktop_batch.steps[].expect']) {
    // One shape, and the words for the branches that said which of its keys are needed.
    SHAPES[expect] = ['object', /: give ax, window or both\./]
    SHAPES[`${expect}.ax.value`] = ['string', /A number is taken as its text, and true or false /]
  }
  assert.deepEqual(Object.entries(SHAPES).filter(([path, [type, other]]) => named(path).type !== type || !other.test(named(path).description ?? '')).map(([path]) => `${path} is listed as ${String(named(path).type)}: ${named(path).description}`), [])
  // And no other place takes a shape the list does not name. The table, which judges a call, is walked beside the
  // list: where it has a union, a list of types or no type at all, the place is on the list above. So a value that
  // comes to take a second shape fails here, until its description says so and the words are pinned above.
  const wider: string[] = []
  const judged = (schema: any, at: string): void => {
    if (schema.anyOf || typeof schema.type !== 'string') wider.push(at)
    const shape = schema.anyOf?.find((branch: any) => branch.type !== undefined) ?? schema
    for (const [name, sub] of Object.entries(shape.properties ?? {})) judged(sub, `${at}.${name}`)
    if (shape.items) judged(shape.items, `${at}[]`)
  }
  for (const tool of TOOL_TABLE) for (const [name, sub] of Object.entries(tool.inputSchema.properties)) judged(sub, `${tool.name}.${name}`)
  assert.deepEqual(wider.sort(), Object.keys(SHAPES).sort())

  // Bytes. A model reads the whole list before its first call, in every session, so the list has a size that it
  // does not outgrow unseen: each tool's, and the whole. A tool's number is its size when it was written, with
  // the changes then open counted in, to the next hundred. The whole's is the same to the next thousand, so that
  // a sentence on one tool is a decision on that tool's line and the size of the list a decision on its own. A
  // tool or a list that passes its number fails here. Whoever raises a number does it in the same change, and
  // says there what the bytes buy.
  const CEILING: Record<string, number> = {
    desktop_intent: 7200,
    desktop_clipboard: 700,
    desktop_windows: 2000,
    desktop_window: 1400,
    desktop_look: 1500,
    desktop_read_text: 1200,
    desktop_ax: 3300,
    desktop_act: 7500,
    desktop_vla: 1700,
    desktop_open: 3800,
    desktop_quit: 800,
    desktop_batch: 9500,
    desktop_cdp: 600,
    desktop_lease: 800,
    desktop_health: 600,
    desktop_policy: 1000,
  }
  const WHOLE = 43_000
  const bytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value))
  assert.deepEqual(tools.map(tool => tool.name).sort(), Object.keys(CEILING).sort(), 'a new tool is given a ceiling of its own here')
  assert.deepEqual(tools.filter(tool => bytes(tool) > CEILING[tool.name]!).map(tool => `${tool.name} is ${bytes(tool)} bytes, over ${CEILING[tool.name]}`), [])
  assert.ok(bytes(tools) <= WHOLE, `the list is ${bytes(tools)} bytes, over ${WHOLE}`)
  await rt.session.close()
})

test('a call may still give every shape the tool list does not name: the list describes a call, and the check of its values is the judge', async () => {
  const { helper, rt } = await runtime(noApps)
  const act = (args: object, beside: object = {}) => ({ tool: 'desktop_act', args: { window: 11, ...args }, ...beside })
  const hold = (window: unknown) => ({ tool: 'desktop_lease', args: { action: 'hold', window } })
  const steps = [
    // keys is listed as a list of strings. One string is a list of one.
    act({ act: 'keys', keys: 'cmd+s' }),
    // path is listed as a list of titles. One string names the same path.
    { tool: 'desktop_intent', args: { verb: 'menu', window: 11, path: 'File>Save' } },
    // display is listed as main or secondary. The number of a display is taken too.
    { tool: 'desktop_window', args: { window: 11, display: 2 } },
    // The window of a lease is listed as text. Its number is taken too, and the text says both: digits, the word.
    hold(11), hold('11'), hold('foreground'),
    // The target of an act is listed as an object, and that of an intent as a string.
    act({ act: 'press', target: 'ref:e3' }),
    act({ act: 'drag', target: 'point:10,20', to: 'point:30,40', path: ['point:20,30'] }),
    { tool: 'desktop_intent', args: { verb: 'click', window: 11, target: { name: 'Save', role: 'button' } } },
    // A region is listed as an object.
    { tool: 'desktop_look', args: { window: 11, crop: '0,0,100,50' } },
    { tool: 'desktop_read_text', args: { window: 11, crop: '0,0,100,50' } },
    { tool: 'desktop_vla', args: { window: 11, instruction: 'Click Save', roi: '100,40,300,200' } },
    // An expected value is listed as text, and requireEffect as true or false.
    act({ act: 'press', target: 'ref:e3', expect: { ax: { exactName: 'Save', value: true }, waitMs: 0 } }, { requireEffect: 'changed' }),
    act({ act: 'press', target: 'ref:e3', expect: { ax: { exactName: 'Port', value: 7 }, waitMs: 0 } }, { expectChanged: 'changed' }),
  ]
  // A batch checks every step in full, in order, before it runs the first. So a last step that is wrong on purpose
  // shows that every step before it passed the check, and that nothing ran.
  const refused = await refusal(callTool(rt, 'desktop_batch', { steps: [...steps, act({ act: 'tap', target: 'ref:e3' })] }))
  assert.deepEqual([refused.code, refused.message.split(',')[0]], ['bad_request', `steps[${steps.length}]: act is one of press`])
  assert.deepEqual([helper.calls, rt.session.leases.all()], [[], []])
  await rt.session.close()
})

test('tools/call returns text and structured content, marks failures, and attaches the image for a look', async () => {
  const { rt } = await runtime()
  const server = new McpServer(rt)
  const call = async (name: string, args: object = {}) => (await server.handle({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name, arguments: args } }))!.result as { content: { type: string; text?: string; data?: string; mimeType?: string }[]; structuredContent: any; isError: boolean }

  const windows = await call('desktop_windows')
  assert.equal(windows.isError, false)
  assert.deepEqual(windows.structuredContent.windows.map((w: { window: number }) => w.window), [11, 12])
  assert.deepEqual(JSON.parse(windows.content[0]!.text!), windows.structuredContent)

  const click = await call('desktop_intent', { verb: 'click', window: 11, target: 'Save' })
  assert.deepEqual([click.isError, click.structuredContent.ok, click.structuredContent.backendUsed], [false, true, 'ax'])
  const pinned = await call('desktop_intent', { verb: 'click', window: 11, target: 'Save', strategy: 'vla' })
  assert.deepEqual([pinned.isError, pinned.structuredContent.error.code, pinned.structuredContent.triedBackends], [true, 'vla_unavailable', []])

  const look = await call('desktop_look', { window: 11 })
  assert.deepEqual(look.content.map(c => c.type), ['text', 'image'])
  assert.deepEqual([look.content[1]!.mimeType, look.content[1]!.data], ['image/jpeg', '/9j/2Q=='])
  assert.deepEqual((await call('desktop_look', { window: 11, image: false })).content.map(c => c.type), ['text'])

  const refused = await call('desktop_act', { act: 'press', window: 12, target: { ref: 'e3' } })
  assert.deepEqual([refused.isError, refused.structuredContent.error.code], [true, 'look_only'])
  assert.deepEqual(JSON.parse(refused.content[0]!.text!).error.code, 'look_only')
  const policy = await call('desktop_policy', { action: 'check', actionClass: 'act.sensitive', bundle: 'com.apple.Mail' })
  assert.deepEqual([policy.structuredContent.effect, policy.structuredContent.requireApproval], ['prompt', true])
  assert.equal((await call('desktop_vla', { window: 11, instruction: 'Click "Save"' })).structuredContent.error.code, 'vla_unavailable')
  assert.equal((await call('desktop_health')).structuredContent.backends.ax.available, true)
  rt.session.close()
})

test('a batch over MCP attaches the image of each look step, as a look alone does, the newest first within a cap', async () => {
  // Like the real helper, this one writes each picture to a file of its own, of the size the test sets.
  class PictureHelper extends MemoryHelper {
    bytes: number[] = []
    missing: number[] = []
    private taken = 0
    override async request(op: string, fields: Record<string, unknown> = {}): Promise<HelperReply> {
      const reply = await super.request(op, fields)
      if (op !== 'capture') return reply
      const n = this.taken++
      const path = typeof fields.out === 'string' ? fields.out : join(scratch, `picture-${n}.jpg`)
      if (this.missing.includes(n)) rmSync(path, { force: true })
      else writeFileSync(path, Buffer.alloc(this.bytes[n] ?? 4, n + 1))
      return { ...reply, path }
    }
  }
  const batch = async (steps: object[], extra: { bytes?: number[]; missing?: number[]; windows?: number; continueOnError?: boolean } = {}) => {
    const helper = new PictureHelper()
    helper.allowEvents = true
    helper.bytes = extra.bytes ?? []
    helper.missing = extra.missing ?? []
    helper.extraWindows = Array.from({ length: extra.windows ?? 0 }, (_, i) => ({ window: 100 + i, bundle: 'com.example.timetable', app: 'Timetable', title: `Harbour ferry, sailing ${i} `.padEnd(120, '.'), frame: { x: 0, y: 0, width: 640, height: 480 }, onscreen: true }))
    const rt = await createRuntime({ helper, policyPath: POLICY, caller: 'tester' })
    const args = { steps, ...(extra.continueOnError ? { continueOnError: true } : {}) }
    const sent = (await new McpServer(rt).handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'desktop_batch', arguments: args } }))!
    const reply = sent.result as { content: { type: string; text?: string; data?: string; mimeType?: string }[]; structuredContent: any; isError: boolean }
    const cli = await callTool(rt, 'desktop_batch', args) as Record<string, unknown>
    await rt.session.close()
    const shot = (step: number): string => reply.structuredContent.results[step].result.shot
    return { ...reply, cli, shot, bytes: Buffer.byteLength(JSON.stringify(sent)), kinds: reply.content.map(c => c.type), labels: reply.content.slice(1).filter(c => c.type === 'text').map(c => c.text), images: reply.content.filter(c => c.type === 'image').map(c => Buffer.from(c.data!, 'base64')) }
  }
  const look = (args: object = {}) => ({ tool: 'desktop_look', args: { window: 11, ...args } })
  const click = { tool: 'desktop_act', args: { act: 'click', window: 11, target: 'point:40,30', method: 'event' } }

  // Act, wait, look in one call: the picture comes with it, where before there was only a path.
  const one = await batch([click, { tool: 'desktop_ax', args: { window: 11, query: 'Save', waitMs: 100 } }, look()])
  assert.deepEqual([one.isError, one.kinds, one.labels], [false, ['text', 'text', 'image'], [`steps[2] ${one.shot(2)}`]])
  assert.deepEqual([one.content[2]!.mimeType, [...one.images[0]!]], ['image/jpeg', [1, 1, 1, 1]])
  assert.deepEqual(JSON.parse(one.content[0]!.text!), one.structuredContent)
  assert.equal('imagesOmitted' in one.structuredContent, false)

  // Each look step has its own, in step order, each under a line naming its step and shot. A step that says image false has none.
  const three = await batch([look(), click, look({ image: false }), look({ crop: '10,20,300,40' })])
  assert.deepEqual([three.kinds, three.labels], [['text', 'text', 'image', 'text', 'image'], [`steps[0] ${three.shot(0)}`, `steps[3] ${three.shot(3)}`]])
  assert.deepEqual(three.images.map(i => i[0]), [1, 3])
  assert.equal('imagesOmitted' in three.structuredContent, false)

  // A look that failed has no picture, and one that ran after a failure still has its own.
  const failed = await batch([look(), look({ crop: 'shot:shot_nope:0,0,10,10' }), look()], { continueOnError: true })
  assert.deepEqual([failed.isError, failed.structuredContent.results.map((r: { ok: boolean }) => r.ok), failed.labels], [true, [true, false, true], [`steps[0] ${failed.shot(0)}`, `steps[2] ${failed.shot(2)}`]])
  const stopped = await batch([look(), { tool: 'desktop_act', args: { act: 'press', window: 12, target: 'ref:e3' } }, look()])
  assert.deepEqual([stopped.isError, stopped.structuredContent.stopped, stopped.labels], [true, true, [`steps[0] ${stopped.shot(0)}`]])

  // At most eight images a batch: the newest are kept, and the reply names the steps left out. They still have their path.
  const ten = await batch([look(), look(), click, ...Array.from({ length: 8 }, () => look())])
  const kept = [3, 4, 5, 6, 7, 8, 9, 10]
  assert.deepEqual([ten.labels, ten.images.map(i => i[0])], [kept.map(step => `steps[${step}] ${ten.shot(step)}`), kept])
  assert.deepEqual([ten.structuredContent.imagesOmitted, JSON.parse(ten.content[0]!.text!).imagesOmitted, typeof ten.structuredContent.results[0].result.path], [[0, 1], [0, 1], 'string'])
  // A reply of at most a megabyte, and a picture is a third larger in base64: two of 360 KB fit, the first of three does not.
  const heavy = await batch([look(), look(), look()], { bytes: [360_000, 360_000, 360_000] })
  assert.deepEqual([heavy.images.map(i => [i.length, i[0]]), heavy.structuredContent.imagesOmitted], [[[360_000, 2], [360_000, 3]], [0]])
  assert.ok(heavy.bytes > 960_000 && heavy.bytes <= MAX_BATCH_REPLY_BYTES, `${heavy.bytes}`)
  // The batch's own text is part of that megabyte: after a long list of windows only the newer of the two fits.
  const wordy = await batch([look(), { tool: 'desktop_windows' }, look()], { bytes: [360_000, 360_000], windows: 300 })
  assert.deepEqual([wordy.images.map(i => i[0]), wordy.structuredContent.imagesOmitted, wordy.structuredContent.results[1].result.windows.length], [[2], [0], 302])
  assert.ok(wordy.bytes > 520_000 && wordy.bytes <= MAX_BATCH_REPLY_BYTES, `${wordy.bytes}`)
  // A smaller, older one still fits beside a newer one that did not.
  const mixed = await batch([look(), look(), look()], { bytes: [100_000, 700_000, 400_000] })
  assert.deepEqual([mixed.images.map(i => i[0]), mixed.structuredContent.imagesOmitted, mixed.bytes <= MAX_BATCH_REPLY_BYTES], [[1, 3], [1], true])
  // The newest picture is sent whatever its size, as a look alone would send it: the megabyte limits the earlier ones.
  const huge = await batch([look(), look()], { bytes: [4, 900_000] })
  assert.deepEqual([huge.images.map(i => i.length), huge.structuredContent.imagesOmitted, huge.bytes > MAX_BATCH_REPLY_BYTES], [[900_000], [0], true])
  // Two fit while each is under about 370 KB of JPEG, as the docs say. Past that the older one is left out.
  const pair = await batch([look(), look()], { bytes: [370_000, 370_000] }), wide = await batch([look(), look()], { bytes: [380_000, 380_000] })
  assert.deepEqual([pair.images.map(i => i[0]), pair.structuredContent.imagesOmitted, wide.images.map(i => i[0]), wide.structuredContent.imagesOmitted], [[1, 2], undefined, [2], [0]])
  const eight = await batch(Array.from({ length: 8 }, () => look()), { bytes: Array.from({ length: 8 }, () => 90_000) })
  assert.deepEqual([eight.images.length, eight.structuredContent.imagesOmitted, eight.bytes <= MAX_BATCH_REPLY_BYTES], [8, undefined, true])

  // Two looks written to one file: the file holds the second picture, so the first step has none to show.
  const out = join(scratch, 'same-out.jpg')
  const same = await batch([look({ out }), click, look({ out })])
  assert.deepEqual([same.labels, same.images.map(i => i[0]), same.structuredContent.imagesOmitted], [[`steps[2] ${same.shot(2)}`], [2], [0]])
  // That holds when the second look attaches none, and when it names the file another way: a later picture never goes
  // out under an earlier step's line.
  const silent = await batch([look({ out }), click, look({ out, image: false })])
  assert.deepEqual([silent.kinds, silent.structuredContent.imagesOmitted], [['text'], [0]])
  const respelled = await batch([look({ out }), look({ out: `${scratch}/./same-out.jpg` })])
  assert.deepEqual([respelled.labels, respelled.images.map(i => i[0]), respelled.structuredContent.imagesOmitted], [[`steps[1] ${respelled.shot(1)}`], [2], [0]])
  // A picture whose file cannot be read is listed too, unless its step asked for none.
  const lost = await batch([look(), look(), look({ image: false })], { missing: [1, 2] })
  assert.deepEqual([lost.isError, lost.labels, lost.images.map(i => i[0]), lost.structuredContent.imagesOmitted], [false, [`steps[0] ${lost.shot(0)}`], [1], [1]])

  // The command line prints paths, as before: nothing is added to its reply.
  for (const run of [one, ten, same]) assert.equal('imagesOmitted' in run.cli, false)
  const schema = TOOLS.find(t => t.name === 'desktop_batch')!
  assert.match(schema.description, /desktop_look step attaches its image.*newest is attached at any size.*up to 8 images in all and a 1 MB reply.*imagesOmitted/)
})

test('--structured-content off sends each result as its text block alone: the same JSON, the failure mark and the image, once', async () => {
  assert.deepEqual(runtimeOptionsFromArgv(['mcp', '--structured-content', 'off']), { structuredContent: false })
  assert.deepEqual(runtimeOptionsFromArgv(['mcp', '--structured-content=on']), { structuredContent: true })
  assert.match((await run('help')).out, /mcp \[--structured-content off\]/)
  assert.equal(COMMAND_OPTIONS.mcp!.includes('structured-content'), true)
  assert.equal((await run(...OFF, 'windows', '--structured-content', 'off')).code, 2, 'only the server takes it')
  // A word that is neither is not read as on: the command line refuses it before it serves anything.
  const unreadable = (e: unknown) => e instanceof OptionError && e.message === '--structured-content expects on or off'
  assert.throws(() => runtimeOptionsFromArgv(['--structured-content']), (e: unknown) => e instanceof OptionError && e.message === '--structured-content needs a value')
  for (const word of ['of', 'false', '0']) {
    assert.throws(() => runtimeOptionsFromArgv(['mcp', '--structured-content', word]), unreadable, word)
    const mistyped = await run(...OFF, 'mcp', '--structured-content', word)
    assert.deepEqual([mistyped.code, mistyped.err.split('\n')[0], mistyped.out], [2, 'clara-screen: --structured-content expects on or off', ''], word)
  }

  const both = await runtime(), text = await runtime({ structuredContent: false })
  assert.deepEqual([both.rt.structuredContent, text.rt.structuredContent], [undefined, false])
  // The option wins over the variable. A variable that is neither on nor off is not used, and health says so.
  process.env.CLARA_SCREEN_STRUCTURED_CONTENT = 'off'
  try {
    const [byVariable, byOption] = [await runtime(), await runtime({ structuredContent: true })]
    assert.deepEqual([byVariable.rt.structuredContent, byOption.rt.structuredContent, byVariable.rt.warnings], [false, undefined, []])
    process.env.CLARA_SCREEN_STRUCTURED_CONTENT = 'false'
    const [unread, unasked] = [await runtime(), await runtime({ structuredContent: false })]
    assert.deepEqual([unread.rt.structuredContent, unasked.rt.structuredContent, unasked.rt.warnings], [undefined, false, []])
    assert.deepEqual((await callTool(unread.rt, 'desktop_health') as { warnings: string[] }).warnings, ['structured content: CLARA_SCREEN_STRUCTURED_CONTENT is "false", not on or off, and was not used'])
    for (const made of [byVariable, byOption, unread, unasked]) await made.rt.session.close()
  } finally { delete process.env.CLARA_SCREEN_STRUCTURED_CONTENT }
  type Result = { content: { type: string; text?: string; data?: string }[]; structuredContent?: unknown; isError: boolean }
  const call = async (rt: typeof both.rt, name: string, args: object = {}) => (await new McpServer(rt).handle({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name, arguments: args } }))!.result as Result
  // Two calls are compared, so the time each took is left out.
  const timeless = (value: unknown): unknown => JSON.parse(JSON.stringify(value, (key, v) => key === 'elapsedMs' || key === 'ms' ? 0 : v))
  for (const [name, args] of [
    ['desktop_windows', {}], ['desktop_windows', { lines: true }], ['desktop_act', { act: 'press', window: 11, target: 'ref:e3' }],
    ['desktop_intent', { verb: 'click', window: 11, target: 'Save', strategy: 'vla' }], ['desktop_act', { act: 'press', window: 12, target: 'ref:e3' }], ['desktop_windows', { colour: 'red' }],
  ] as const) {
    const twice = await call(both.rt, name, args), once = await call(text.rt, name, args)
    assert.deepEqual(Object.keys(once), ['content', 'isError'], name)
    // What a client reads from the text is what it read from either copy before.
    assert.deepEqual(timeless(JSON.parse(once.content[0]!.text!)), timeless(twice.structuredContent), name)
    assert.deepEqual([once.isError, once.content.length], [twice.isError, 1], name)
  }
  const look = await call(text.rt, 'desktop_look', { window: 11 })
  assert.deepEqual([look.content.map(c => c.type), look.content[1]!.data, 'structuredContent' in look], [['text', 'image'], '/9j/2Q==', false])

  // Each entry point is started with the option and asked one thing over real stdio. A server whose own list of
  // options left this one out would refuse to start, and that fails here instead of at a client.
  const serve = (file: string, args: readonly string[], env: object = {}) => new Promise<{ code: number | null; out: string; err: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [file, ...args], { env: { ...ENV, ...env }, stdio: ['pipe', 'pipe', 'pipe'], timeout: 20_000 })
    let out = '', err = ''
    child.stdout.setEncoding('utf8').on('data', chunk => { out += chunk })
    child.stderr.setEncoding('utf8').on('data', chunk => { err += chunk })
    child.on('error', reject)
    child.on('close', code => resolve({ code, out, err }))
    // A server that refused its command line may be gone before the request is written.
    child.stdin.on('error', () => {})
    child.stdin.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'desktop_policy', arguments: { action: 'profiles' } } }) + '\n')
  })
  // The variable does the same for a client whose settings take an environment and no arguments.
  for (const [file, args, env] of [[MCP, ['--structured-content', 'off'], {}], [CLI, ['mcp', '--structured-content=off'], {}], [MCP, [], { CLARA_SCREEN_STRUCTURED_CONTENT: 'off' }]] as const) {
    const served = await serve(file, args, env)
    assert.deepEqual([served.code, served.err], [0, ''], args.join(' '))
    const profiles = JSON.parse(served.out).result as Result
    assert.deepEqual([Object.keys(profiles), Array.isArray(JSON.parse(profiles.content[0]!.text!).profiles)], [['content', 'isError'], true], args.join(' '))
  }
  // The server's own entry refuses a word that is neither, and the option with nothing after it, as the command does.
  for (const [args, why] of [[['--structured-content', 'of'], 'expects on or off'], [['--structured-content'], 'needs a value']] as const) {
    assert.deepEqual(await serve(MCP, args), { code: 2, out: '', err: `clara-screen-mcp: --structured-content ${why}\n` }, args.join(' '))
  }
  const bare = await run(...OFF, 'mcp', '--structured-content')
  assert.deepEqual([bare.code, bare.err.split('\n')[0], bare.out], [2, 'clara-screen: --structured-content needs a value', ''])
  await both.rt.session.close(); await text.rt.session.close()
})

test('with --structured-content off a batch\'s pictures have the room a second copy of its result would have taken', async () => {
  // A server may attach to a batch's reply the pictures of its look steps, as many as fit a reply of a megabyte.
  // What the result itself takes of that is counted once when it is sent once. Each look here writes a picture
  // of 300 KB, 400 KB in base64, to a file of its own, as the real helper does.
  const reading = async (structuredContent: boolean, windows: number) => {
    const made = await runtime({ structuredContent })
    const answer = made.helper.request.bind(made.helper)
    let pictures = 0
    made.helper.request = async (op, fields) => {
      const reply = await answer(op, fields)
      if (op === 'capture') {
        reply.path = join(scratch, `room-${pictures}.jpg`)
        writeFileSync(reply.path as string, Buffer.alloc(300_000, ++pictures))
      }
      return reply
    }
    made.helper.extraWindows = Array.from({ length: windows }, (_, i) => ({ window: 100 + i, bundle: 'com.example.ferrydesk', app: 'Ferry Desk', title: `Sailing ${i}, Harbour to Island `.padEnd(120, '.'), frame: { x: 0, y: 0, width: 640, height: 480 }, onscreen: true }))
    // A list of windows and then two looks.
    const steps = [{ tool: 'desktop_windows' }, { tool: 'desktop_look', args: { window: 11 } }, { tool: 'desktop_look', args: { window: 11 } }]
    try {
      const sent = (await new McpServer(made.rt).handle({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'desktop_batch', arguments: { steps } } }))!
      const reply = sent.result as { content: { type: string; text?: string }[]; isError: boolean }
      return { failed: reply.isError, text: Buffer.byteLength(reply.content[0]!.text!), attached: reply.content.filter(c => c.type === 'image').length, bytes: Buffer.byteLength(JSON.stringify(sent)) }
    } finally { await made.rt.session.close() }
  }
  // As many windows as make the result about 125 KB of JSON, whatever a window's object holds. At that size a
  // megabyte has room for both pictures beside one copy of the result, and for one picture beside two.
  const sample = await reading(false, 100), long = Math.round(100 * 125_000 / sample.text)
  const once = await reading(false, long)
  assert.deepEqual([once.failed, once.text > 110_000 && once.text < 140_000], [false, true], `${once.text}`)
  assert.deepEqual([once.attached, once.bytes <= 1_000_000], [2, true], `${once.bytes}`)
  const twice = await reading(true, long)
  assert.deepEqual([twice.attached, twice.bytes <= 1_000_000], [1, true], `${twice.bytes}`)
})

test('malformed and unknown requests get JSON-RPC errors', async () => {
  const { rt } = await runtime()
  const server = new McpServer(rt)
  assert.deepEqual((await server.handle({ jsonrpc: '2.0', id: 1, method: 'resources/list' }))!.error, { code: -32601, message: 'method resources/list is not supported' })
  assert.equal((await server.handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'desktop_teleport' } }))!.error!.code, -32602)
  assert.equal((await server.handle({ id: 3, method: 'ping' }))!.error!.code, -32600)
  assert.equal((await server.handle('ping'))!.error!.code, -32600)
  assert.equal(await server.handle({ jsonrpc: '2.0', method: 'some/notification' }), undefined)
  assert.deepEqual(JSON.parse((await server.handleLine('{not json'))!), { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'not JSON' } })
  assert.equal(JSON.parse((await server.handleLine('[]'))!).error.code, -32600)
  const batch = JSON.parse((await server.handleLine(JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'ping' }, { jsonrpc: '2.0', method: 'notifications/initialized' }, { jsonrpc: '2.0', id: 2, method: 'tools/list' }])))!)
  assert.deepEqual(batch.map((r: { id: number }) => r.id), [1, 2])
  assert.equal(await server.handleLine(JSON.stringify([{ jsonrpc: '2.0', method: 'notifications/initialized' }])), undefined)
})

/** A helper that pushes events, as the real one does when the person stops an agent or re-arms. */
class EventfulHelper extends ScriptedHelper {
  private listeners = new Set<(e: HelperEvent) => void>()
  override onEvent(listener: (e: HelperEvent) => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  emit(event: HelperEvent): void { for (const l of this.listeners) l(event) }
}

test('a client that called a tool before it introduced itself keeps the id it called under, so a lease and the person\'s stop stay with one caller', async () => {
  const hello = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test-client', version: '1' } } }
  // A server that nobody named, with the caller that was made up for it.
  const start = async () => {
    const helper = new EventfulHelper()
    const rt = await createRuntime({ helper, policyPath: POLICY })
    const server = new McpServer(rt)
    const tool = async (name: string, args: object = {}) => ((await server.handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } }))!.result as { structuredContent: any }).structuredContent
    return { helper, rt, server, tool, madeUp: rt.caller }
  }
  const type = { act: 'type', window: 11, text: 'hello' }
  const saved = process.env.CLARA_SCREEN_CALLER
  delete process.env.CLARA_SCREEN_CALLER
  try {
    // Only a tool call is served. Everything else the server answers reads nothing of the caller and asks the helper
    // nothing, a tool and a method it does not have among it: after all of that the client is still named.
    const quiet = await start(), asked = quiet.helper.calls.length
    for (const [method, params] of [
      ['ping', {}], ['tools/list', {}], ['resources/list', {}], ['resources/templates/list', {}], ['prompts/list', {}], ['completion/complete', {}], ['logging/setLevel', { level: 'info' }],
      ['tools/call', { name: 'desktop_nothing', arguments: {} }], ['initialize', { protocolVersion: '2025-06-18' }], ['initialize', { protocolVersion: '2025-06-18', clientInfo: { name: '' } }],
    ] as const) await quiet.server.handle({ jsonrpc: '2.0', id: 3, method, params })
    for (const method of ['notifications/initialized', 'notifications/cancelled']) await quiet.server.handle({ jsonrpc: '2.0', method, params: { requestId: 3 } })
    assert.deepEqual([quiet.rt.caller, quiet.helper.calls.length], [quiet.madeUp, asked])
    await quiet.server.handle(hello)
    assert.equal(quiet.rt.caller.id, `mcp-test-client-${process.pid}`)

    // A lease taken first, then the client names itself: the caller is the one that holds the lease, and gives it back.
    const held = await start()
    assert.equal((await held.tool('desktop_lease', { action: 'hold', window: 11 })).held, true)
    await held.server.handle(hello)
    const lease = [held.rt.caller === held.madeUp, (await held.tool('desktop_lease', { action: 'release' })).released, await held.tool('desktop_lease')]
    // An act, then the person's stop on the agent, then the client names itself: the stop holds, and nothing more is sent.
    const stopped = await start()
    assert.equal((await stopped.tool('desktop_act', type)).error, undefined)
    stopped.helper.emit({ event: 'agent_stop', agent: stopped.madeUp.id, leases: stopped.helper.of('lease_set').map(l => l.lease) })
    await stopped.server.handle(hello)
    const again = (await stopped.tool('desktop_act', type)).error
    const stop = [stopped.rt.caller === stopped.madeUp, again?.code, again?.detail, again?.sent, stopped.helper.of('act').length]
    assert.deepEqual({ lease, stop }, { lease: [true, 1, { leases: [] }], stop: [true, 'stopped', { reason: 'agent_stopped' }, false, 1] })

    // A client that introduces itself first, as the protocol has it, is named before it calls anything, and stays so.
    const usual = await start()
    await usual.server.handle(hello)
    await usual.tool('desktop_lease', { action: 'hold', window: 11 })
    await usual.server.handle({ ...hello, params: { ...hello.params, clientInfo: { name: 'other-client', version: '1' } } })
    assert.deepEqual([usual.rt.caller.id, (await usual.tool('desktop_lease', { action: 'release' })).released], [`mcp-test-client-${process.pid}`, 1])
  } finally { if (saved === undefined) delete process.env.CLARA_SCREEN_CALLER; else process.env.CLARA_SCREEN_CALLER = saved }
})

test('an agent the person stopped is told so by every tool that changes something until the helper is re-armed', async () => {
  const helper = new EventfulHelper()
  // Never the real launcher: this one writes down what it is asked and does nothing.
  const launched: string[] = []
  const launcher = {
    bundleOf: async (app: string) => { launched.push(`lookup ${app}`); return 'com.example.Ledger' },
    launch: async (app: string) => { launched.push(`launch ${app}`) },
    quit: async (bundle: string) => { launched.push(`quit ${bundle}`) },
    isRunning: async () => true,
  }
  const rt = await createRuntime({ helper, policyPath: POLICY, caller: 'tester', launcher })
  const server = new McpServer(rt)
  const type = { act: 'type', window: 11, text: 'hello' }
  const ledger = { app: 'Ledger', timeoutMs: 0 }
  await callTool(rt, 'desktop_act', type)
  // Stop on the agent's pill: the helper drops its leases and tells every client.
  helper.emit({ event: 'agent_stop', agent: 'tester', leases: helper.of('lease_set').map(l => l.lease) })
  const stopped = { code: 'stopped', message: 'The user stopped tester. It sends no input until the user re-arms screen control or this client is restarted', retryable: false, detail: { reason: 'agent_stopped' } }
  // An act says of its refusal that no input went out, between retryable and detail.
  const unsent = { code: stopped.code, message: stopped.message, retryable: false, sent: false, detail: stopped.detail }
  for (const [name, args] of [
    ['desktop_act', type], ['desktop_lease', { action: 'hold', window: 11 }], ['desktop_window', { window: 11, x: 5 }],
    ['desktop_clipboard', { action: 'write', text: 'x' }], ['desktop_clipboard', { action: 'read' }], ['desktop_clipboard', { action: 'copy', window: 11 }],
    ['desktop_open', ledger], ['desktop_open', { ...ledger, activate: true }], ['desktop_quit', ledger],
  ] as const) {
    const reply = await server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
    const error = name === 'desktop_act' ? unsent : stopped
    assert.deepEqual(reply!.result, { content: [{ type: 'text', text: JSON.stringify({ error }) }], structuredContent: { error }, isError: true }, `${name} ${JSON.stringify(args)}`)
  }
  const intent = await callTool(rt, 'desktop_intent', { verb: 'click', window: 11, target: 'Save' }) as { ok: boolean; error: unknown }
  assert.deepEqual([intent.ok, intent.error, toolFailed('desktop_intent', intent)], [false, stopped, true])
  const batch = await callTool(rt, 'desktop_batch', { steps: [{ tool: 'desktop_act', args: type }, { tool: 'desktop_act', args: type }] }) as { failedAt: number; results: { ok: boolean; error: unknown }[] }
  assert.deepEqual([batch.failedAt, batch.results.map(r => [r.ok, r.error]), toolFailed('desktop_batch', batch)], [0, [[false, unsent]], true])
  for (const call of [toolCall(['act', 'type'], { window: '11', text: 'hello' }), toolCall(['clipboard', 'write'], { text: 'x' }), toolCall(['open', 'Ledger'], {}), toolCall(['quit', 'Ledger'], {})]) {
    await assert.rejects(callTool(rt, call.name, call.args), refusedAs('stopped'), call.name)
  }
  assert.deepEqual([helper.of('act').length, helper.of('clipboard'), launched, await callTool(rt, 'desktop_lease')], [1, [], [], { leases: [] }], 'nothing more was sent, looked up or started, and nothing is held')
  // Looking is not input.
  assert.match((await callTool(rt, 'desktop_ax', { window: 11 }) as { text: string }).text, /AXWindow/)
  helper.emit({ event: 'armed', armed: true })
  await callTool(rt, 'desktop_act', type)
  assert.equal(helper.of('act').length, 2)
  await rt.session.close()

  // Stopped midway through a batch that goes on after a failure: the act that was in flight, which the helper ends
  // as not leased, and every later step that would change something say that the user stopped it. The read runs.
  const midway = new EventfulHelper()
  const unattended = await createRuntime({ helper: midway, policyPath: POLICY, caller: 'tester', profile: 'unattended', launcher })
  let acts = 0
  midway.act = f => {
    if (++acts !== 2) return { method_used: f.method ?? 'auto' }
    midway.emit({ event: 'agent_stop', agent: 'tester', leases: midway.of('lease_set').map(l => l.lease) })
    throw new ScreenRefusal('not_leased', 'window 11 is not leased to this caller')
  }
  const act = { tool: 'desktop_act', args: type }
  const steps = [act, act, { tool: 'desktop_ax', args: { window: 11 } }, { tool: 'desktop_open', args: ledger }, { tool: 'desktop_clipboard', args: { action: 'write', text: 'x' } }, { tool: 'desktop_quit', args: ledger }, act]
  const cut = await callTool(unattended, 'desktop_batch', { continueOnError: true, steps }) as { failedAt: number; results: { ok: boolean; error?: unknown }[] }
  // The two acts say that nothing went out: the one in flight by what the helper answered, the last one before it was sent.
  assert.deepEqual([cut.failedAt, cut.results.map(r => r.ok ? 'ok' : r.error)], [1, ['ok', unsent, 'ok', stopped, stopped, stopped, unsent]])
  assert.deepEqual([midway.of('act').length, midway.of('clipboard'), launched], [2, [], []])
  await unattended.session.close()

  // Everything stopped: the helper refuses input and the clipboard itself. Starting and quitting an app go through
  // the host, so the session refuses them, and lets them through again once the helper is armed.
  const all = new MemoryHelper()
  let armed = false
  all.state = () => ({ connected: true, socket: 'memory', hello: { armed } })
  const whole = await createRuntime({ helper: all, policyPath: POLICY, caller: 'tester', profile: 'unattended', launcher })
  const allStopped = { code: 'stopped', message: 'Screen control is stopped. The user can re-arm it', retryable: false, detail: { reason: 'all_stopped' } }
  for (const name of ['desktop_open', 'desktop_quit']) {
    const reply = await new McpServer(whole).handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: ledger } })
    assert.deepEqual((reply!.result as { structuredContent: unknown }).structuredContent, { error: allStopped }, name)
  }
  assert.deepEqual([launched, all.calls], [[], []], 'nothing was looked up or started, and the helper was asked nothing')
  armed = true
  await callTool(whole, 'desktop_open', ledger)
  await callTool(whole, 'desktop_quit', ledger)
  assert.deepEqual(launched, ['lookup Ledger', 'launch Ledger', 'lookup Ledger', 'quit com.example.Ledger'])
  await whole.session.close()
})

import { STOP_HOLDS, stopHolds } from '../src/mcp.ts'

test('a batch that a stop has reached sends nothing more of what changes something, re-armed or not, and its reads go on', async () => {
  // Never the real launcher: this one writes down what it is asked and does nothing.
  const launched: string[] = []
  const launcher = {
    bundleOf: async (app: string) => { launched.push(`lookup ${app}`); return 'com.example.Ledger' },
    launch: async (app: string) => { launched.push(`launch ${app}`) },
    quit: async (bundle: string) => { launched.push(`quit ${bundle}`) },
    isRunning: async () => true,
  }
  type Failure = { code: string; message: string; retryable?: boolean; sent?: boolean; detail?: Record<string, unknown> }
  type Batch = { ok: boolean; completed: number; failedAt?: number; stopped?: boolean; results: { ok: boolean; error?: Failure; result?: { error?: Failure } }[] }
  const type = (text: string) => ({ tool: 'desktop_act', args: { act: 'type', window: 11, text } })
  // Text that names its element, for where a refused click comes before it: text with no target would be text
  // planned on that click, and what is asked of it here is what a stop holds.
  const typeIn = (text: string) => ({ tool: 'desktop_act', args: { act: 'type', window: 11, target: 'ref:e3', text } })
  // A read that is in flight while the person does something: the helper is asked, and `meanwhile` runs before it answers.
  const read = { tool: 'desktop_ax', args: { window: 11, query: 'Save' } }
  const ledger = { app: 'Ledger', timeoutMs: 0 }
  const setup = async (meanwhile: (helper: EventfulHelper) => void = () => {}) => {
    const helper = new EventfulHelper()
    let reads = 0
    helper.tree = fields => {
      if (fields.query === 'Save' && ++reads === 1) meanwhile(helper)
      return { text: 'e1 AXWindow "Inbox"\n  e3 AXButton "Save" press', refs: 2, truncated: false, window: fields.window, generation: 1 }
    }
    return { helper, rt: await createRuntime({ helper, policyPath: POLICY, caller: 'tester', profile: 'unattended', launcher }) }
  }
  // What the helper does and says at the stop key, at Stop on an agent's pill and when the person arms it again.
  const stopKey = (helper: EventfulHelper) => { helper.hello = { ...helper.hello, armed: false }; helper.emit({ event: 'stop_key', reason: 'stop_key' }) }
  const stopAgent = (helper: EventfulHelper, agent = 'tester') => helper.emit({ event: 'agent_stop', agent, leases: helper.of('lease_set').map(l => l.lease) })
  const rearm = (helper: EventfulHelper) => { helper.hello = { ...helper.hello, armed: true }; helper.emit({ event: 'armed', armed: true }) }
  const typed = (helper: EventfulHelper) => helper.of('act').map(f => f.text)
  // A tool throws its refusal, and an intent returns it in its result.
  const answers = (batch: Batch) => batch.results.map(r => r.ok ? 'ok' : r.error ?? r.result?.error)
  // A stop that is over: which one it was, that it holds the rest, and what to do. While it is on: what every call is told.
  const over = (who: string, reason: string): Failure => ({ code: 'stopped', message: `The user stopped ${who}, and that stop holds the rest of this batch: nothing more of it is sent. Screen control has been re-armed since: look at what was sent, then start again`, retryable: false, detail: { reason } })
  const allStopped: Failure = { code: 'stopped', message: 'Screen control is stopped. The user can re-arm it', retryable: false, detail: { reason: 'all_stopped' } }
  const agentStopped: Failure = { code: 'stopped', message: 'The user stopped tester. It sends no input until the user re-arms screen control or this client is restarted', retryable: false, detail: { reason: 'agent_stopped' } }
  // An act and an intent say of their refusal that no input went out.
  const unsent = (error: Failure): Failure => ({ ...error, sent: false })

  // The stop key while a read is in flight, and the person arms the helper again before the read answers: the read
  // answers, and the text after it is not typed. Each step takes its lease anew, and would have got one.
  const key = await setup(helper => { stopKey(helper); rearm(helper) })
  const cut = await callTool(key.rt, 'desktop_batch', { steps: [type('one'), read, type('two')] }) as Batch
  assert.deepEqual([cut.ok, cut.completed, cut.failedAt, answers(cut)], [false, 2, 2, ['ok', 'ok', unsent(over('screen control', 'all_stopped'))]])
  assert.deepEqual([typed(key.helper), toolFailed('desktop_batch', cut)], [['one'], true])
  // The stop holds that batch, and nothing after it: the next call goes.
  await callTool(key.rt, 'desktop_act', type('three').args)
  assert.deepEqual(typed(key.helper), ['one', 'three'])
  await key.rt.session.close()

  // In a batch told to go on, every later step that would change something is refused as that stop, each tool as
  // it says a stop anywhere: an act and an intent with sent false. What only reads, lists or gives back goes on.
  const on = await setup(helper => { stopKey(helper); rearm(helper) })
  const stop = over('screen control', 'all_stopped')
  const went = await callTool(on.rt, 'desktop_batch', { continueOnError: true, steps: [
    type('one'), read, type('two'), { tool: 'desktop_ax', args: { window: 11 } }, { tool: 'desktop_lease' }, { tool: 'desktop_lease', args: { action: 'release' } },
    { tool: 'desktop_open', args: ledger }, { tool: 'desktop_clipboard', args: { action: 'write', text: 'x' } }, { tool: 'desktop_clipboard', args: { action: 'read' } },
    { tool: 'desktop_window', args: { window: 11, x: 5 } }, { tool: 'desktop_lease', args: { action: 'hold', window: 11 } }, { tool: 'desktop_quit', args: ledger },
    { tool: 'desktop_intent', args: { verb: 'click', window: 11, target: 'Save' } }, { tool: 'desktop_windows' }, typeIn('three'),
  ] }) as Batch
  assert.deepEqual([went.ok, went.completed, went.failedAt, went.stopped, answers(went)],
    [false, 6, 2, undefined, ['ok', 'ok', unsent(stop), 'ok', 'ok', 'ok', stop, stop, stop, stop, stop, stop, unsent(stop), 'ok', unsent(stop)]])
  assert.deepEqual([typed(on.helper), on.helper.of('clipboard'), on.helper.of('window_frame'), launched, on.rt.session.leases.all()], [['one'], [], [], [], []], 'nothing more was typed, written, moved, held, looked up or started')
  await on.rt.session.close()

  // Stop on the agent's pill, armed again: the same, by that stop's name and reason.
  const pill = await setup(helper => { stopAgent(helper); rearm(helper) })
  const mine = await callTool(pill.rt, 'desktop_batch', { steps: [type('one'), read, type('two')] }) as Batch
  assert.deepEqual([mine.failedAt, answers(mine), typed(pill.helper)], [2, ['ok', 'ok', unsent(over('tester', 'agent_stopped'))], ['one']])
  await pill.rt.session.close()

  // While the stop is on, a step says what every call says then, as before.
  for (const [stopNow, said] of [[stopKey, allStopped], [stopAgent, agentStopped]] as const) {
    const held = await setup(helper => stopNow(helper))
    const still = await callTool(held.rt, 'desktop_batch', { continueOnError: true, steps: [type('one'), read, type('two'), { tool: 'desktop_open', args: ledger }] }) as Batch
    assert.deepEqual([answers(still), typed(held.helper), launched], [['ok', 'ok', unsent(said), said], ['one'], []])
    await held.rt.session.close()
  }

  // A stop on another agent is not this batch's, and neither is one that was over before the batch began.
  const other = await setup(helper => { stopAgent(helper, 'someone-else'); rearm(helper) })
  const theirs = await callTool(other.rt, 'desktop_batch', { steps: [type('one'), read, type('two')] }) as Batch
  assert.deepEqual([theirs.ok, typed(other.helper)], [true, ['one', 'two']])
  stopKey(other.helper); rearm(other.helper)
  stopAgent(other.helper); rearm(other.helper)
  const after = await callTool(other.rt, 'desktop_batch', { steps: [type('three'), { tool: 'desktop_ax', args: { window: 11 } }, type('four')] }) as Batch
  assert.deepEqual([after.ok, typed(other.helper)], [true, ['one', 'two', 'three', 'four']])
  // A step that failed for anything else is no stop: in a batch told to go on, the step after it is sent.
  const failed = await callTool(other.rt, 'desktop_batch', { continueOnError: true, steps: [{ tool: 'desktop_ax', args: { window: 99 } }, type('five')] }) as Batch
  assert.deepEqual([failed.results.map(r => r.ok ? 'ok' : r.error?.code), typed(other.helper).at(-1)], [['no_window', 'ok'], 'five'])
  await other.rt.session.close()

  // A stop that was on when the batch began, which no event told this client of: the step that is refused for it
  // is how the batch hears it. Armed again during the read, the batch still sends nothing after that step.
  const begun = await setup(rearm)
  begun.helper.hello = { ...begun.helper.hello, armed: false }
  const late = await callTool(begun.rt, 'desktop_batch', { continueOnError: true, steps: [type('one'), read, type('two'), { tool: 'desktop_ax', args: { window: 11 } }] }) as Batch
  assert.deepEqual([late.failedAt, answers(late), typed(begun.helper)], [0, [unsent(allStopped), 'ok', unsent(stop), 'ok'], []])
  await begun.rt.session.close()
  // So with Stop on the agent, which is what the later step says once the person has armed the helper again, and
  // with an intent as the step that was refused, which returns its refusal.
  const pilled = await setup(rearm)
  stopAgent(pilled.helper)
  const told = await callTool(pilled.rt, 'desktop_batch', { continueOnError: true, steps: [{ tool: 'desktop_intent', args: { verb: 'click', window: 11, target: 'Save' } }, read, typeIn('two')] }) as Batch
  assert.deepEqual([answers(told), typed(pilled.helper)], [[agentStopped, 'ok', unsent(over('tester', 'agent_stopped'))], []])
  await pilled.rt.session.close()
  // A batch that began under a stop and met none of it, because the person armed the helper before its first step
  // that changes something, goes on: no step of it was refused.
  const unmet = await setup(rearm)
  unmet.helper.hello = { ...unmet.helper.hello, armed: false }
  const whole = await callTool(unmet.rt, 'desktop_batch', { steps: [read, type('one')] }) as Batch
  assert.deepEqual([whole.ok, typed(unmet.helper)], [true, ['one']])
  await unmet.rt.session.close()

  // The watch itself: nothing until a stop is heard or told, then what holds now, then which stop it was.
  const { helper, rt } = await setup()
  const refusal = (e: ScreenRefusal | undefined) => e && [e.message, e.detail?.reason]
  const watch = rt.session.stopWatch(rt.caller)
  assert.deepEqual([watch(), refusal(watch(true))], [undefined, [stop.message, 'all_stopped']])
  stopAgent(helper)
  assert.deepEqual(refusal(watch()), [agentStopped.message, 'agent_stopped'])
  rearm(helper)
  assert.deepEqual(refusal(watch()), [over('tester', 'agent_stopped').message, 'agent_stopped'])
  // Everything stopped since: that is what is said, whichever stop came first. A watch begun now has heard nothing.
  stopKey(helper)
  assert.deepEqual([refusal(watch()), rt.session.stopWatch(rt.caller)()], [[allStopped.message, 'all_stopped'], undefined])
  // A helper that does not say whether it is armed is not taken to be: a stop of everything is over when it says so.
  const { armed, ...unsaid } = helper.hello
  helper.hello = unsaid
  const quiet = rt.session.stopWatch(rt.caller)
  helper.emit({ event: 'stop_key', reason: 'request' })
  assert.deepEqual([armed, refusal(quiet())], [false, [allStopped.message, 'all_stopped']])
  rearm(helper)
  assert.deepEqual(refusal(quiet()), [stop.message, 'all_stopped'])
  // Begun while Stop on the agent was on: a step that was refused for it is told that stop once it is over, and
  // the stop key's once that has been heard.
  stopAgent(helper)
  const under = rt.session.stopWatch(rt.caller)
  rearm(helper)
  assert.deepEqual([under(), refusal(under(true))], [undefined, [over('tester', 'agent_stopped').message, 'agent_stopped']])
  stopKey(helper); rearm(helper)
  assert.deepEqual(refusal(under()), [stop.message, 'all_stopped'])
  await rt.session.close()
})

test('a batch that holds the foreground says a stop as before: by the lease it ended, for its reads as well', async () => {
  const helper = new EventfulHelper()
  let reads = 0
  helper.tree = fields => {
    // The stop key, and the helper armed again, while the first read is in flight.
    if (fields.query === 'Save' && ++reads === 1) {
      helper.hello = { ...helper.hello, armed: false }; helper.emit({ event: 'stop_key', reason: 'stop_key' })
      helper.hello = { ...helper.hello, armed: true }; helper.emit({ event: 'armed', armed: true })
    }
    return { text: 'e1 AXWindow "Inbox"\n  e3 AXButton "Save" press', refs: 2, truncated: false, window: fields.window, generation: 1 }
  }
  const rt = await createRuntime({ helper, policyPath: POLICY, caller: 'tester', profile: 'unattended' })
  const type = (text: string) => ({ tool: 'desktop_act', args: { act: 'type', window: 11, text } })
  const read = { tool: 'desktop_ax', args: { window: 11, query: 'Save' } }
  const batch = await callTool(rt, 'desktop_batch', { holdForeground: true, continueOnError: true, steps: [type('one'), read, type('two'), read] }) as { failedAt: number; results: { ok: boolean; error?: { code: string; message: string; sent?: boolean; detail?: Record<string, unknown> } }[] }
  const ended = 'The user stopped screen control, which ended the lease this ran under. Screen control has been re-armed since: look at what was sent, then take the lease again'
  assert.deepEqual([batch.failedAt, batch.results.map(r => r.ok ? 'ok' : [r.error?.code, r.error?.message, r.error?.sent, r.error?.detail?.reason])],
    [2, ['ok', 'ok', ['stopped', ended, false, 'all_stopped'], ['stopped', ended, undefined, 'all_stopped']]])
  assert.deepEqual(helper.of('act').map(f => f.text ?? f.act), ['focus', 'one'])
  await rt.session.close()
})

test('what a stop holds is said for every tool of the list, a tool that is not classed is held, and the session refuses the same calls while a stop is on', async () => {
  const names = TOOLS.map(t => t.name)
  assert.deepEqual(names.filter(name => !Object.hasOwn(STOP_HOLDS, name)), [], 'a tool added to the list is classed here: held, or a read')
  assert.deepEqual(Object.keys(STOP_HOLDS).filter(name => !names.includes(name)), [], 'and nothing is classed that is not a tool')
  assert.deepEqual(names.filter(name => !stopHolds(name, {})).sort(), ['desktop_ax', 'desktop_health', 'desktop_lease', 'desktop_look', 'desktop_policy', 'desktop_read_text', 'desktop_windows'])
  // By action where a tool has both: taking a window is held, and so is an action nobody has classed.
  assert.deepEqual(['list', 'release', undefined, null, 'hold', 'take'].map(action => stopHolds('desktop_lease', { action })), [false, false, false, false, true, true])
  assert.deepEqual([stopHolds('desktop_clipboard', { action: 'read' }), stopHolds('desktop_later', {}), stopHolds('toString', {}), stopHolds('__proto__', {})], [true, true, true, true])

  // The session, asked for each tool while the person has stopped the agent: what is held here is refused there as
  // the stop, before anything else, and what is a read here answers. Never the real launcher.
  const helper = new EventfulHelper()
  const launched: string[] = []
  const launcher = { bundleOf: async (app: string) => { launched.push(app); return 'com.example.Ledger' }, launch: async (app: string) => { launched.push(app) }, quit: async (bundle: string) => { launched.push(bundle) }, isRunning: async () => true }
  const rt = await createRuntime({ helper, policyPath: POLICY, caller: 'tester', profile: 'unattended', launcher })
  helper.emit({ event: 'agent_stop', agent: 'tester', leases: [] })
  const calls: Record<string, Record<string, unknown>[]> = {
    desktop_intent: [{ verb: 'click', window: 11, target: 'Save' }], desktop_act: [{ act: 'type', window: 11, text: 'x' }], desktop_vla: [{ window: 11, instruction: 'press Save' }],
    desktop_cdp: [{ window: 11, method: 'Page.reload' }], desktop_window: [{ window: 11, x: 5 }, { window: 11, action: 'close' }],
    desktop_clipboard: [{ action: 'read' }, { action: 'write', text: 'x' }], desktop_open: [{ app: 'Ledger', timeoutMs: 0 }], desktop_quit: [{ app: 'Ledger', timeoutMs: 0 }],
    desktop_batch: [{ steps: [{ tool: 'desktop_act', args: { act: 'type', window: 11, text: 'x' } }] }],
    desktop_windows: [{}], desktop_look: [{ window: 11 }], desktop_read_text: [{ window: 11 }], desktop_ax: [{ window: 11 }], desktop_health: [{}], desktop_policy: [{}],
    desktop_lease: [{}, { action: 'list' }, { action: 'release' }, { action: 'hold', window: 11 }],
  }
  assert.deepEqual(names.filter(name => !calls[name]), [], 'every tool of the list is asked here')
  for (const name of names) for (const args of calls[name]!) {
    // An intent and a batch answer with their refusal, the other tools throw it.
    const refused = await callTool(rt, name, args).then(result => {
      const said = result as { error?: { code?: string }; results?: { error?: { code?: string } }[] }
      return (said.error ?? said.results?.[0]?.error)?.code === 'stopped'
    }, error => { if (refusedAs('stopped')(error)) return true; throw error })
    assert.equal(refused, stopHolds(name, args), `${name} ${JSON.stringify(args)}`)
  }
  assert.deepEqual([helper.of('act'), helper.of('clipboard'), launched], [[], [], []])
  await rt.session.close()
})

test('notifications/cancelled ends the call it names and no other: its wait returns, its input in flight ends, the steps it had left do not run, and it gets no reply', async () => {
  const helper = new ScriptedHelper()
  helper.extraWindows = [{ window: 40, bundle: 'com.apple.iWork.Numbers', app: 'Numbers', title: 'Blank', frame: { x: 50, y: 60, width: 800, height: 600 }, onscreen: true }]
  const rt = await createRuntime({ helper, policyPath: POLICY, caller: 'tester' })
  const server = new McpServer(rt)
  const call = (id: number, name: string, args: object) => server.handle({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })
  const cancel = (requestId?: unknown) => server.handle({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { ...(requestId !== undefined ? { requestId } : {}), reason: 'the turn was stopped' } })
  const held = async () => (await callTool(rt, 'desktop_lease') as { leases: { key: number }[] }).leases.map(l => l.key)
  const failed = (reply: unknown) => ((reply as { result: { isError: boolean } }).result).isError
  const type = (text: string, window = 11) => ({ tool: 'desktop_act', args: { act: 'type', window, text } })

  // A read that would wait twenty seconds for something that never shows is over as soon as it is cancelled.
  helper.tree = () => ({ refs: 0, text: '' })
  const waiting = call(1, 'desktop_ax', { window: 11, query: 'never there', waitMs: 20_000 })
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(await cancel(1), undefined)
  const outcome = await Promise.race([waiting.then(reply => reply === undefined ? 'returned without a reply' : 'replied'), new Promise(resolve => setTimeout(() => resolve('still waiting'), 3_000))])
  assert.equal(outcome, 'returned without a reply')
  // A host that runs the tool table itself gives a batch its signal: the step that waits ends, and the next does not run.
  const direct = new AbortController()
  const own = callTool(rt, 'desktop_batch', { steps: [{ tool: 'desktop_ax', args: { window: 11, query: 'never there', waitMs: 20_000 } }, type('never typed')] }, direct.signal) as Promise<{ completed: number; stopped?: boolean; results: { error?: { code: string; detail?: { reason?: string } } }[] }>
  await new Promise(resolve => setTimeout(resolve, 30))
  direct.abort()
  const ended = await Promise.race([own, new Promise<undefined>(resolve => setTimeout(() => resolve(undefined), 3_000))])
  assert.deepEqual([ended?.completed, ended?.stopped, ended?.results.map(r => [r.error?.code, r.error?.detail?.reason]), helper.of('act').length], [0, true, [['stopped', 'cancelled']], 0])
  helper.tree = undefined

  // The client holds a window from an earlier call. The first act of a batch in another window stays in the helper
  // until the test lets it come home.
  await callTool(rt, 'desktop_lease', { action: 'hold', window: 40 })
  let reached!: () => void, release!: () => void
  const inFlight = new Promise<void>(resolve => { reached = resolve }), kept = new Promise<void>(resolve => { release = resolve })
  const request = helper.request.bind(helper)
  let first = true
  helper.request = async (op, fields) => {
    const reply = await request(op, fields)
    if (op === 'act' && first) { first = false; reached(); await kept }
    return reply
  }
  const steps = [type('one'), { tool: 'desktop_ax', args: { window: 11 } }, type('two'), type('three')]
  const batch = call(7, 'desktop_batch', { continueOnError: true, steps })
  await inFlight
  assert.deepEqual(await held(), [40, 11])
  assert.equal(await cancel(7), undefined)
  // The helper is told to forget the window the batch was typing in, which is what ends that act there. Nothing is
  // given back: the client keeps both windows.
  const mail = helper.of('lease_set').find(l => l.window === 11)!.lease
  assert.deepEqual([await held(), helper.of('lease_clear').map(c => c.lease)], [[40, 11], [mail]])
  // Its other calls go ahead while the cancelled one has yet to come home: in the other window, and in the same one.
  assert.deepEqual([failed(await call(8, 'desktop_act', type('elsewhere', 40).args)), failed(await call(9, 'desktop_act', type('here').args))], [false, false])
  const reads = helper.of('ax_tree').length
  release()
  assert.equal(await batch, undefined, 'a cancelled request gets no reply')
  assert.deepEqual([helper.of('act').map(a => a.text), helper.of('ax_tree').length], [['one', 'elsewhere', 'here'], reads], 'the steps it had left did not run')
  // A request that has ended, one that never was, and a notification with no id change nothing.
  for (const requestId of [7, 8, 'none', undefined]) assert.equal(await cancel(requestId), undefined)
  assert.equal(failed(await call(10, 'desktop_act', type('four').args)), false)
  assert.deepEqual(await held(), [40, 11])
  // The helper ends an act whose lease it was told to forget, so a cancelled act comes home as a refusal. No reply
  // for that either, and the client goes on afterwards.
  let failing!: () => void, fail!: () => void
  const failingInFlight = new Promise<void>(resolve => { failing = resolve }), failNow = new Promise<void>(resolve => { fail = resolve })
  helper.request = async (op, fields) => {
    if (op !== 'act') return request(op, fields)
    failing()
    await failNow
    throw new ScreenRefusal('not_leased', 'window 11 is not leased to this caller')
  }
  const act = call(11, 'desktop_act', type('five').args)
  await failingInFlight
  await cancel(11)
  fail()
  assert.equal(await act, undefined, 'a cancelled request that failed gets no reply')
  helper.request = request
  await callTool(rt, 'desktop_act', type('six').args)
  assert.deepEqual(helper.of('act').map(a => a.text), ['one', 'elsewhere', 'here', 'four', 'six'])
  await rt.session.close()
})

test('serveStdio sweeps leases and shots on a tick, survives a tick that fails, and stops ticking when stdin closes', async () => {
  const { rt } = await runtime()
  let swept = 0
  const sweep = rt.session.sweep.bind(rt.session)
  rt.session.sweep = () => { swept += 1; if (swept === 2) throw new Error('a sweep that failed'); sweep() }
  const input = new PassThrough(), output = new PassThrough()
  output.resume()
  const serving = serveStdio(rt, input, output, { sweepMs: 5 })
  for (const deadline = Date.now() + 5_000; swept < 4 && Date.now() < deadline;) await new Promise(resolve => setTimeout(resolve, 5))
  assert.ok(swept >= 4, `swept ${swept} times`)
  input.end()
  await serving
  const ticks = swept
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(swept, ticks, 'no tick after the server has ended')
})

/** A runtime on a clock the test moves, with the tick serveStdio runs: one sweep a second. */
function timed(helper: HelperPort): { tick(seconds: number): void; rt: Runtime } {
  const clock = { now: 1_000_000 }
  const registry = new CapabilityRegistry({ helper })
  const session = new DesktopSession({ registry, now: () => clock.now, userActive: () => false })
  const tick = (seconds: number) => { for (let s = 0; s < seconds; s++) { clock.now += 1_000; session.sweep() } }
  return { tick, rt: { session, registry, caller: { id: 'tester', name: 'tester' }, warnings: [] } }
}

test('the tick ends no lease a running call rests on: a batch keeps the window it opened another from, and a long call its own', async () => {
  const helper = new ScriptedHelper()
  const { tick, rt } = timed(helper)
  const child = { window: 22, bundle: 'com.apple.Mail', app: 'Mail', generation: 7 }
  // The click brings the child up. Each act in the child then takes eight seconds, and one of them seventy.
  helper.act = f => {
    if (f.window === 11) helper.extraWindows.push(child)
    else tick(f.text === 'slow' ? 70 : 8)
    return { effect: 'changed' }
  }
  const inChild = (text: string) => ({ tool: 'desktop_act', waitMs: 0, args: { window: '$new', act: 'type', text } })
  const steps = [{ tool: 'desktop_act', args: { window: 11, act: 'click', target: 'point:10,20' } }, ...Array.from({ length: 9 }, () => inChild('x')), inChild('slow'), inChild('x')]
  const batch = await callTool(rt, 'desktop_batch', { steps }) as any
  assert.deepEqual([batch.ok, batch.completed, batch.results.find((r: any) => !r.ok)?.error], [true, 12, undefined])
  assert.deepEqual([rt.session.leases.all().map(l => l.key), helper.of('lease_clear')], [[11, 22], []])
  // The batch has ended, so what it used is idle from here: a minute later the tick ends both.
  tick(59)
  assert.equal(rt.session.leases.all().length, 2)
  tick(1)
  assert.deepEqual([rt.session.leases.all(), helper.of('lease_clear').length], [[], 2])

  // One call over MCP that is longer than the idle minute, as a pointer model run can be.
  helper.act = () => { tick(70); return { effect: 'changed' } }
  const reply = await new McpServer(rt).handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'desktop_act', arguments: { act: 'type', window: 11, text: 'a long text' } } })
  assert.deepEqual([(reply!.result as { isError: boolean }).isError, rt.session.leases.all().map(l => l.key), helper.of('lease_clear').length], [false, [11], 2])
  await rt.session.close()
})

test('a batch that holds the foreground to its limit stops at the step it had reached, says so, names the step and reports the handback', async () => {
  const helper = new ScriptedHelper()
  const { tick, rt } = timed(helper)
  // The helper's side: told to forget the foreground lease, it hands focus back and refuses foreground input.
  const foreground = (): string | undefined => helper.of('lease_set').find(l => l.foreground)?.lease
  const gone = (): boolean => helper.of('lease_clear').some(c => c.lease === foreground())
  const request = helper.request.bind(helper)
  helper.request = async (op, fields) => {
    const reply = await request(op, fields)
    return op === 'lease_clear' && fields?.lease === foreground() ? { focus_restored: true } : reply
  }
  // Every step types for nine seconds, so the two minutes are up inside the fourteenth.
  helper.act = f => {
    if (f.act === 'type') tick(9)
    if (f.method === 'foreground' && gone()) throw new ScreenRefusal('not_leased', 'foreground input needs the foreground lease')
    return { method_used: f.method ?? 'auto', effect: 'changed', ...(f.method === 'foreground' ? { took_focus: true } : {}) }
  }
  const steps = Array.from({ length: 16 }, () => ({ tool: 'desktop_act', args: { window: 11, act: 'type', text: 'x' } }))
  const batch = await callTool(rt, 'desktop_batch', { holdForeground: true, steps }) as { ok: boolean; completed: number; failedAt: number; stopped: boolean; focusRestored: boolean | null; results: { ok: boolean; error?: { code: string; message: string; retryable?: boolean; detail?: Record<string, unknown> } }[] }
  assert.deepEqual([batch.ok, batch.completed, batch.failedAt, batch.stopped, batch.focusRestored], [false, 13, 13, true, true])
  const error = batch.results[13]!.error!
  assert.deepEqual([error.code, error.retryable, error.detail], ['not_held', false, { reason: 'foreground_limit', heldMs: 120_000, step: 13 }])
  assert.match(error.message, /held the foreground for its limit of 120 s, which ended it at steps\[13\].*Split the batch/)
  assert.equal(rt.session.leases.get('foreground'), undefined)

  // A batch that goes on after a failure: each step that is left is refused for the same reason, by its own number.
  helper.calls.length = 0
  const on = await callTool(rt, 'desktop_batch', { holdForeground: true, continueOnError: true, steps }) as typeof batch
  assert.deepEqual([on.completed, on.failedAt, on.results.slice(13).map(r => [r.error?.code, r.error?.detail?.step]), on.focusRestored], [13, 13, [['not_held', 13], ['not_held', 14], ['not_held', 15]], true])
  await rt.session.close()
})

test('serveStdio serializes backpressured writes and waits for their callbacks after EOF', async () => {
  const { rt } = await runtime()
  const input = Readable.from([1, 2].map(id => JSON.stringify({ jsonrpc: '2.0', id, method: 'ping' }) + '\n'))
  const completed: number[] = []
  const output = new Writable({
    highWaterMark: 1,
    write(chunk, _encoding, done) {
      setImmediate(() => {
        assert.equal(output.writableLength, chunk.length, 'one response buffered at a time')
        completed.push(JSON.parse(chunk.toString()).id)
        done()
      })
    },
  })
  await serveStdio(rt, input, output)
  assert.deepEqual(completed, [1, 2])
})

test('both MCP entry points drain large replies after immediate stdin EOF', async () => {
  const batch = Array.from({ length: 32 }, (_, id) => ({ jsonrpc: '2.0', id, method: 'tools/list' }))
  for (const args of [[CLI, 'mcp'], [MCP]]) {
    const { stdout, stderr } = await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
      const child = execFile(process.execPath, args, { env: ENV, timeout: 20_000, maxBuffer: 8 * 1024 * 1024 },
        (error, stdout, stderr) => error ? reject(error) : resolve({ stdout, stderr }))
      child.stdin!.end(JSON.stringify(batch) + '\n' + JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'ping' }) + '\n')
    })
    assert.equal(stderr, '')
    assert.ok(Buffer.byteLength(stdout) > 256 * 1024)
    assert.ok(stdout.endsWith('\n'))
    const lines = stdout.trimEnd().split('\n').map(line => JSON.parse(line))
    assert.equal(lines.length, 2)
    assert.deepEqual(lines.find(Array.isArray), batch.map(({ id }) => ({ jsonrpc: '2.0', id, result: { tools: TOOLS } })))
    assert.deepEqual(lines.find(reply => !Array.isArray(reply)), { jsonrpc: '2.0', id: 99, result: {} })
  }
})

test('the server speaks MCP over real stdio and exits when stdin closes', async () => {
  // Each request below waits fifteen seconds at most. The child has a limit too, so that one that stays when stdin closes fails the test.
  const child = spawn(process.execPath, [MCP], { env: ENV, stdio: ['pipe', 'pipe', 'pipe'], timeout: 60_000 })
  const replies = new Map<number, any>()
  const waiters = new Map<number, (value: any) => void>()
  const stray: string[] = []
  createInterface({ input: child.stdout }).on('line', line => {
    let message: any
    try { message = JSON.parse(line) } catch { stray.push(line); return }
    replies.set(message.id, message)
    waiters.get(message.id)?.(message)
  })
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  const exited = new Promise<number | null>(resolve => child.on('exit', resolve))
  const ask = (id: number, method: string, params?: object): Promise<any> => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no reply to ${method}; stderr: ${stderr}`)), 15_000)
    waiters.set(id, value => { clearTimeout(timer); resolve(value) })
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }) + '\n')
  })
  try {
    const init = await ask(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'stdio-test', version: '0' } })
    assert.deepEqual([init.result.protocolVersion, init.result.serverInfo.name], ['2025-06-18', 'clara-screen'])
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
    const [list, policy, health, windows] = await Promise.all([
      ask(2, 'tools/list'),
      ask(3, 'tools/call', { name: 'desktop_policy', arguments: { action: 'check', actionClass: 'act.background', bundle: 'com.apple.Notes' } }),
      ask(4, 'tools/call', { name: 'desktop_health', arguments: {} }),
      ask(5, 'tools/call', { name: 'desktop_windows', arguments: {} }),
    ])
    assert.equal(list.result.tools.length, TOOLS.length)
    assert.deepEqual([policy.result.isError, policy.result.structuredContent.code], [false, 'look_only'])
    assert.equal(health.result.structuredContent.backends.vla.reason, 'unconfigured')
    assert.deepEqual([windows.result.isError, windows.result.structuredContent.error.code], [true, 'unavailable'])
    assert.equal((await ask(6, 'nope/nope')).error.code, -32601)
    assert.deepEqual(stray, [], 'stdout carries nothing but JSON-RPC')
  } finally { child.stdin.end() }
  assert.equal(await exited, 0, stderr)
})

// Targets in either spelling

test('act drag takes --from like intent drag, and both commands read the same target spellings', () => {
  const want = { act: 'drag', window: 11, target: { point: { x: 10, y: 20 } }, to: { point: { x: 300, y: 40 } }, method: 'foreground' }
  assert.deepEqual(toolCall(['act', 'drag'], { window: '11', from: 'point:10,20', to: '300,40', method: 'foreground' }).args, want)
  assert.deepEqual(toolCall(['act', 'drag'], { window: '11', target: '10,20', to: 'point:300,40', method: 'foreground' }).args, want)
  assert.throws(() => toolCall(['act', 'drag'], { window: '11', target: '10,20', from: 'e9', to: '300,40', method: 'foreground' }), /act takes --target or --from, another name for it, not both/)
  assert.deepEqual(toolCall(['act', 'drag'], { window: '11', from: 'ref:e3', to: '{"point":{"x":5,"y":6}}' }).args, { act: 'drag', window: 11, target: { ref: 'e3' }, to: { point: { x: 5, y: 6 } } })
  assert.deepEqual(toolCall(['act', 'click'], { window: '11', target: 'shot:shot_ab12:400,300' }).args.target, { shot: 'shot_ab12', x: 400, y: 300 })
  assert.deepEqual(toolCall(['act', 'click'], { window: '11', target: '{"shot":"shot_ab12","x":4,"y":3}' }).args.target, { shot: 'shot_ab12', x: 4, y: 3 })
  assert.deepEqual(toolCall(['intent', 'click'], { window: '11', target: 'shot:shot_ab12:400,300' }).args.target, { shotPoint: { shot: 'shot_ab12', x: 400, y: 300 } })
  assert.deepEqual(toolCall(['intent', 'drag'], { window: '11', from: 'point:1,2', to: '{"x":3,"y":4}' }).args, { verb: 'drag', window: 11, from: { point: { x: 1, y: 2 } }, to: { point: { x: 3, y: 4 } } })
  // A target that cannot be read is a mistake in the command line.
  const unreadable: Record<string, string>[] = [{ window: '11', target: 'point:abc' }, { window: '11', from: 'shot:nope' }, { window: '11', target: 'two words' }, { window: '11', target: '{"colour":"red"}' }]
  for (const flags of unreadable) {
    assert.throws(() => toolCall(['act', 'drag'], flags), /--(target|from)/)
  }
})

test('the act --from flag and a bad target reach a person as usage, in the help and as exit 2', async () => {
  const help = await run('help')
  assert.match(help.out, /drag also takes --from P for --target/)
  assert.match(help.out, /An act target P is ref:e12 \(or e12\), point:120,40 \(or 120,40\), shot:<id>:x,y, or JSON/)
  const bad = await run(...OFF, 'act', 'click', '--window', '11', '--target', 'point:abc')
  assert.deepEqual([bad.code, bad.out], [2, ''])
  assert.match(bad.err, /--target: a point is \{x, y\} or "x,y"/)
})

test('desktop_act takes string and object targets alike, in target, to and path', async () => {
  const { helper, rt } = await runtime()
  const sent = async (args: Record<string, unknown>) => { await callTool(rt, 'desktop_act', { window: 11, method: 'foreground', ...args }); const { target, to, path } = helper.of('act').at(-1)!; return { target, to, path } }

  assert.deepEqual(await sent({ act: 'click', target: 'point:900,260' }), { target: { point: { x: 900, y: 260 } }, to: undefined, path: undefined })
  assert.deepEqual((await sent({ act: 'click', target: '900,260.5' })).target, { point: { x: 900, y: 260.5 } })
  assert.deepEqual((await sent({ act: 'click', target: { point: { x: 900, y: 260 } } })).target, { point: { x: 900, y: 260 } })
  assert.deepEqual((await sent({ act: 'click', target: { point: '900,260' } })).target, { point: { x: 900, y: 260 } })
  assert.deepEqual((await sent({ act: 'click', target: { x: 900, y: 260 } })).target, { point: { x: 900, y: 260 } })
  assert.deepEqual((await sent({ act: 'press', target: 'ref:e12' })).target, { ref: 'e12' })
  assert.deepEqual((await sent({ act: 'press', target: 'e12' })).target, { ref: 'e12' })
  assert.deepEqual((await sent({ act: 'press', target: { ref: 'e12' } })).target, { ref: 'e12' })
  // Shot pixels become window points: the shot is 1600 wide for an 800 point window.
  const look = await callTool(rt, 'desktop_look', { window: 11 }) as { shot: string }
  assert.deepEqual((await sent({ act: 'click', target: `shot:${look.shot}:400,300` })).target, { point: { x: 200, y: 150 } })
  assert.deepEqual((await sent({ act: 'click', target: { shot: look.shot, x: 400, y: 300 } })).target, { point: { x: 200, y: 150 } })
  assert.deepEqual((await sent({ act: 'click', target: { shotPoint: { shot: look.shot, x: 400, y: 300 } } })).target, { point: { x: 200, y: 150 } })
  // A drag: both ends and every waypoint, mixed.
  assert.deepEqual(await sent({ act: 'drag', target: 'point:10,20', to: { point: { x: 300, y: 40 } }, path: ['point:50,30', { ref: 'e7' }, `shot:${look.shot}:200,100`, '300,40'] }), {
    target: { point: { x: 10, y: 20 } }, to: { point: { x: 300, y: 40 } }, path: [{ point: { x: 50, y: 30 } }, { ref: 'e7' }, { point: { x: 100, y: 50 } }, { point: { x: 300, y: 40 } }],
  })
  assert.equal(helper.of('lease_set').some(l => l.foreground && l.reason === 'drag in Mail'), true, 'and the foreground was taken for it, with the reason')

  // What cannot be read is a bad_request that says what a target is, never a TypeError.
  const before = helper.of('act').length
  for (const args of [{ target: 'point:abc' }, { target: 'shot:nope' }, { target: '' }, { target: 'two words' }, { target: 42 }, { target: [1, 2] }, { target: { colour: 'red' } }, { target: { shot: look.shot } }, { to: true }, { path: 'point:1,2' }, { path: [{ point: { x: 1, y: 2 } }, 7] }]) {
    await assert.rejects(callTool(rt, 'desktop_act', { act: 'drag', window: 11, ...args }), (e: unknown) => e instanceof ScreenRefusal && e.code === 'bad_request' && /target|to|path/.test(e.message), JSON.stringify(args))
  }
  assert.equal(helper.of('act').length, before)
  rt.session.close()
})

test('a scroll that names no place is the wheel over the middle of the window', async () => {
  const { helper, rt } = await runtime()
  const aimed = async (args: Record<string, unknown>) => { await callTool(rt, 'desktop_act', { act: 'scroll', window: 11, dy: 3, ...args }); return helper.of('act').at(-1)!.target }
  assert.deepEqual(await aimed({}), { point: { x: 400, y: 300 } }, 'window 11 is 800 by 600 points')
  assert.deepEqual(await aimed({ target: 'point:20,30' }), { point: { x: 20, y: 30 } }, 'a place that is named is kept')
  assert.deepEqual(await aimed({ target: 'ref:e3' }), { ref: 'e3' })
  // Only a scroll has a middle to fall back on: typing with no target still goes to whatever has the focus.
  await callTool(rt, 'desktop_act', { act: 'type', window: 11, text: 'Drink' })
  assert.equal('target' in helper.of('act').at(-1)!, false)
  // A point given as --to is a place the caller named, under the wrong key: refused, not scrolled at the middle.
  const sent = helper.of('act').length
  const misplaced = toolCall(['act', 'scroll'], { window: '11', dy: '10', to: 'point:450,500' })
  assert.deepEqual(misplaced.args, { act: 'scroll', window: 11, dy: 10, to: { point: { x: 450, y: 500 } } })
  await assert.rejects(callTool(rt, misplaced.name, misplaced.args), (e: unknown) => e instanceof ScreenRefusal && e.code === 'bad_request' && /target/.test(e.message))
  assert.equal(helper.of('act').length, sent, 'and nothing reached the helper')
  await rt.session.close()
  assert.deepEqual(toolCall(['act', 'scroll'], { window: '11', dy: '3' }).args, { act: 'scroll', window: 11, dy: 3 })
  assert.match((await run('help')).out, /scroll with no --target scrolls at the middle of the window/)
  assert.match(TOOLS.find(t => t.name === 'desktop_act')!.description, /scroll with no target scrolls at the middle of the window/)
})

test('a batch takes the string targets an agent writes: point:900,260 is a point, not a crash', async () => {
  const { helper, rt } = await runtime()
  const unreadable = { tool: 'desktop_act', args: { act: 'click', window: 11, target: 'point:oops' } }
  const steps = [
    { tool: 'desktop_act', args: { act: 'click', window: 11, target: 'point:900,260', method: 'foreground' } },
    { tool: 'desktop_act', args: { act: 'drag', window: 11, target: 'point:900,260', to: 'point:400,260', method: 'foreground' } },
    { tool: 'desktop_act', args: { act: 'press', window: 11, target: 'ref:e3' } },
    { tool: 'desktop_intent', args: { verb: 'click', window: 11, target: 'point:120,40' } },
    unreadable,
    { tool: 'desktop_act', args: { act: 'click', window: 11, target: 'point:1,1' } },
  ]
  // One that cannot be read is known before the first step, and says what a point is: never a TypeError four steps in.
  await assert.rejects(callTool(rt, 'desktop_batch', { steps }), (e: unknown) => e instanceof ScreenRefusal && e.code === 'bad_request' && e.message === 'steps[4]: target: a point is {x, y} or "x,y"')
  assert.equal(helper.of('act').length, 0)
  const batch = await callTool(rt, 'desktop_batch', { steps: steps.filter(step => step !== unreadable) }) as { ok: boolean; completed: number; results: { ok: boolean; result?: { backendUsed?: string } }[] }
  assert.deepEqual([batch.ok, batch.completed, batch.results.map(r => r.ok)], [true, 5, [true, true, true, true, true]])
  assert.equal(batch.results[3]!.result!.backendUsed, 'foreground', 'the intent took the string as a point too: nothing is named "point:120,40"')
  assert.deepEqual(helper.of('act').map(a => [a.act, a.method, a.target, a.to]), [
    ['click', 'foreground', { point: { x: 900, y: 260 } }, undefined],
    ['drag', 'foreground', { point: { x: 900, y: 260 } }, { point: { x: 400, y: 260 } }],
    ['press', undefined, { ref: 'e3' }, undefined],
    ['click', 'event', { point: { x: 120, y: 40 } }, undefined],
    ['click', 'foreground', { point: { x: 120, y: 40 } }, undefined],
    ['click', undefined, { point: { x: 1, y: 1 } }, undefined],
  ])
  rt.session.close()
})

test('desktop_intent takes string and object targets alike, in target, from, to and container', async () => {
  const { helper, rt } = await runtime()
  const look = await callTool(rt, 'desktop_look', { window: 11 }) as { shot: string }
  const click = async (target: unknown) => {
    const result = await callTool(rt, 'desktop_intent', { verb: 'click', window: 11, target, strategy: 'foreground' }) as { ok: boolean; error?: { code: string } }
    return { ok: result.ok, code: result.error?.code, target: helper.of('act').at(-1)?.target }
  }
  assert.deepEqual(await click('point:120,40'), { ok: true, code: undefined, target: { point: { x: 120, y: 40 } } })
  assert.deepEqual(await click({ point: { x: 120, y: 40 } }), { ok: true, code: undefined, target: { point: { x: 120, y: 40 } } })
  assert.deepEqual(await click({ x: 121, y: 41 }), { ok: true, code: undefined, target: { point: { x: 121, y: 41 } } })
  assert.deepEqual(await click('ref:e12'), { ok: true, code: undefined, target: { ref: 'e12' } })
  assert.deepEqual(await click({ ref: 'e13' }), { ok: true, code: undefined, target: { ref: 'e13' } })
  assert.deepEqual(await click(`shot:${look.shot}:400,300`), { ok: true, code: undefined, target: { point: { x: 200, y: 150 } } })
  assert.deepEqual(await click({ shot: look.shot, x: 400, y: 300 }), { ok: true, code: undefined, target: { point: { x: 200, y: 150 } } })
  assert.deepEqual(await click({ shotPoint: { shot: look.shot, x: 800, y: 600 } }), { ok: true, code: undefined, target: { point: { x: 400, y: 300 } } })
  // A plain string is still a name, found in the tree.
  assert.deepEqual(await click('Save'), { ok: true, code: undefined, target: { ref: 'e3' } })
  assert.deepEqual(await click('name:  Save  '), { ok: true, code: undefined, target: { ref: 'e3' } })

  const drag = await callTool(rt, 'desktop_intent', { verb: 'drag', window: 11, from: 'point:10,20', to: { shot: look.shot, x: 600, y: 80 } }) as { ok: boolean; backendUsed: string }
  assert.deepEqual([drag.ok, drag.backendUsed], [true, 'foreground'])
  assert.deepEqual([helper.of('act').at(-1)!.target, helper.of('act').at(-1)!.path], [{ point: { x: 10, y: 20 } }, [{ point: { x: 300, y: 40 } }]])
  const scroll = await callTool(rt, 'desktop_intent', { verb: 'scroll_until', window: 11, container: 'point:400,300', targetText: 'Save', strategy: 'foreground' }) as { ok: boolean }
  assert.equal(scroll.ok, true)

  const acts = helper.of('act').length
  for (const args of [{ target: 'point:abc' }, { target: 'shot:nope' }, { target: 42 }, { target: [1] }, { target: { point: 'abc' } }, { target: { shotPoint: { shot: look.shot } } }, { from: 'point:1,1', to: false }, { container: 'point:x,y' }]) {
    await assert.rejects(callTool(rt, 'desktop_intent', { verb: 'click', window: 11, target: 'Save', ...args }), (e: unknown) => e instanceof ScreenRefusal && e.code === 'bad_request', JSON.stringify(args))
  }
  assert.equal(helper.of('act').length, acts)
  rt.session.close()
})

test('policy show names the systemChrome preference, and a policy file switches it off for every helper request', async () => {
  assert.equal((await run(...OFF, 'policy', 'show')).json.systemChrome, true)
  const chromeDisabledPath = join(scratch, 'no-chrome.json')
  writeFileSync(chromeDisabledPath, JSON.stringify({ version: 1, systemChrome: false }))
  assert.equal((await run('--socket', 'off', '--policy', chromeDisabledPath, 'policy', 'show')).json.systemChrome, false)

  const on = await runtime()
  await callTool(on.rt, 'desktop_windows')
  assert.equal(on.helper.calls.some(c => 'system_chrome' in c.fields), false)
  const off = await runtime({ policyPath: chromeDisabledPath })
  await callTool(off.rt, 'desktop_windows')
  await callTool(off.rt, 'desktop_ax', { window: 11 })
  assert.deepEqual(off.helper.calls.filter(c => c.op !== 'hello').map(c => c.fields.system_chrome), [false, false])
  assert.equal((await callTool(off.rt, 'desktop_policy') as { systemChrome: boolean }).systemChrome, false)
  on.rt.session.close(); off.rt.session.close()
})

test('a refusal that asks for the foreground names what the tool takes: method for an act, strategy for an intent', async () => {
  const { helper, rt } = await runtime()
  const server = new McpServer(rt)
  const request = helper.request.bind(helper)
  // The helper's line for keys it will not send from the background.
  const line = { error: 'needs_foreground', detail: "Mail's key window is another window, so keys would go there; retry with method foreground", retryable: true }
  helper.request = async (op, fields = {}) => {
    if (op === 'act' && fields.method !== 'foreground') { helper.calls.push({ op, fields }); throw refusalFromHelper(line) }
    return request(op, fields)
  }
  // Each command line as the tool call the CLI makes of it, sent the way MCP sends it.
  const call = async (argv: string[], flags: Record<string, string>) => {
    const made = toolCall(argv, flags)
    const reply = await server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: made.name, arguments: made.args } })
    return reply!.result as { isError: boolean; structuredContent: any }
  }
  const act = await call(['act', 'type'], { window: '11', text: 'x' })
  assert.deepEqual([act.isError, act.structuredContent.error.code, act.structuredContent.error.message], [true, 'needs_foreground', line.detail])
  const intent = await call(['intent', 'set_field'], { window: '11', target: 'ref:e3', text: 'x', strategy: 'event' })
  assert.deepEqual([intent.isError, intent.structuredContent.error.code, intent.structuredContent.error.message],
    [true, 'needs_foreground', "Mail's key window is another window, so keys would go there; retry with strategy foreground"])
  // Each call does as it was told and gets through.
  const typed = await call(['act', 'type'], { window: '11', text: 'x', method: 'foreground' })
  assert.deepEqual([typed.isError, typed.structuredContent.methodUsed], [false, 'foreground'])
  const set = await call(['intent', 'set_field'], { window: '11', target: 'ref:e3', text: 'x', strategy: 'foreground' })
  assert.deepEqual([set.isError, set.structuredContent.ok, set.structuredContent.backendUsed], [false, true, 'foreground'])
  assert.deepEqual(helper.of('act').map(a => `${a.act}:${a.method ?? 'auto'}`), ['type:auto', 'type:event', 'type:foreground', 'type:foreground'])
  await rt.session.close()
})

test('a person refusing the foreground and a blocker on the desktop reach the tool result as they are', async () => {
  const { helper, rt } = await runtime()
  const request = helper.request.bind(helper)
  helper.request = async (op, fields = {}) => {
    if (op === 'lease_set' && fields.foreground) { helper.calls.push({ op, fields }); throw new ScreenRefusal('user_denied', 'declined at the prompt', { retryable: false }) }
    return request(op, fields)
  }
  helper.extraWindows = [{ window: 77, bundle: 'com.apple.UserNotificationCenter', app: 'UserNotificationCenter', title: '', frame: { x: 0, y: 0, width: 300, height: 200 }, onscreen: true }]
  const intent = await callTool(rt, 'desktop_intent', { verb: 'click', window: 11, target: 'point:5,5' }) as { ok: boolean; triedBackends: string[]; error: { code: string; retryable: boolean }; blocker: { kind: string } }
  assert.deepEqual([intent.ok, intent.triedBackends, intent.error.code, intent.error.retryable, intent.blocker.kind], [false, ['window_event', 'foreground'], 'user_denied', false, 'tcc_modal'])
  assert.equal(toolFailed('desktop_intent', intent), true)
  await assert.rejects(callTool(rt, 'desktop_act', { act: 'click', window: 11, target: 'point:5,5', method: 'foreground' }), (e: unknown) => e instanceof ScreenRefusal && e.code === 'user_denied' && (e.detail?.blocker as { kind: string }).kind === 'tcc_modal')
  assert.deepEqual(helper.of('lease_set').filter(l => l.foreground).map(l => l.reason), ['click in Mail', 'click in Mail'])
  assert.equal(helper.of('act').some(a => a.method === 'foreground'), false)
  // An intent that went through says so too.
  const ok = await callTool(rt, 'desktop_intent', { verb: 'click', window: 11, target: 'Save' }) as { ok: boolean; blocker: { kind: string } }
  assert.deepEqual([ok.ok, ok.blocker.kind, toolFailed('desktop_intent', ok)], [true, 'tcc_modal', false])
  rt.session.close()
})

test('a batch step on a consent prompt window is refused like the single call, and the steps beside it run', async () => {
  const { helper, rt } = await runtime()
  helper.extraWindows = [{ window: 77, bundle: 'com.apple.UserNotificationCenter', app: 'UserNotificationCenter', title: '', frame: { x: 0, y: 0, width: 300, height: 200 }, onscreen: true }]
  const press = (window: number) => ({ tool: 'desktop_act', args: { act: 'press', window, target: { ref: 'e3' } } })
  const steps = [{ tool: 'desktop_ax', args: { window: 77 } }, press(77), { tool: 'desktop_intent', args: { verb: 'click', window: 77, target: 'Allow' } },
    { tool: 'desktop_window', args: { window: 77, x: 10 } }, press(11)]
  type Refused = { code: string; detail?: { blocker?: { kind: string } } }
  const batch = await callTool(rt, 'desktop_batch', { steps, continueOnError: true }) as { ok: boolean; results: { ok: boolean; error?: Refused; result?: { error?: Refused } }[] }
  // A refused act carries its error on the step, a refused intent inside its own result.
  assert.deepEqual(batch.results.map(r => { const e = r.error ?? r.result?.error; return r.ok ? 'ok' : `${e?.code}:${e?.detail?.blocker?.kind}` }),
    ['ok', 'approval_unavailable:tcc_modal', 'approval_unavailable:tcc_modal', 'approval_unavailable:tcc_modal', 'ok'])
  // Holding the foreground for a batch starts with a focus act on its first window: refused too, before any step runs.
  await assert.rejects(callTool(rt, 'desktop_batch', { steps: [press(77)], holdForeground: true }), (e: unknown) => e instanceof ScreenRefusal && e.code === 'approval_unavailable')
  assert.deepEqual([helper.of('act').map(a => a.window), helper.of('window_frame').length], [[11], 0])
  rt.session.close()
})

test('a blocker is on every intent result: whole the first time, on a failure and when it changes, and by its kind alone on a later one that succeeded', async t => {
  const { helper, rt } = await runtime()
  const prompt = { window: 77, bundle: 'com.apple.UserNotificationCenter', app: 'UserNotificationCenter', title: '', frame: { x: 0, y: 0, width: 300, height: 200 }, onscreen: true }
  const sheet = { window: 78, bundle: 'com.apple.SecurityAgent', app: 'SecurityAgent', title: '', frame: { x: 0, y: 0, width: 300, height: 200 }, onscreen: true }
  type Result = { ok: boolean; blocker?: Record<string, unknown> }
  const click = (target = 'Save') => callTool(rt, 'desktop_intent', { verb: 'click', window: 11, target }) as Promise<Result>
  helper.extraWindows = [prompt]
  const whole = await rt.session.blocker()
  assert.deepEqual([whole?.kind, whole?.app, whole?.window, typeof whole?.message], ['tcc_modal', 'UserNotificationCenter', 77, 'string'])

  const first = await click()
  assert.deepEqual([first.ok, first.blocker], [true, whole])
  // Told once. The next that succeeds still says a person is needed, without saying again who and where.
  assert.deepEqual(await click().then(r => [r.ok, r.blocker]), [true, { kind: 'tcc_modal' }])
  // A failure may be the prompt's doing, so it says all of it, every time.
  for (const _ of [1, 2]) assert.deepEqual(await click('No such button').then(r => [r.ok, r.blocker]), [false, whole])
  assert.deepEqual((await click()).blocker, { kind: 'tcc_modal' })
  // desktop_health has all of it whenever it is asked, and being told there counts.
  assert.deepEqual((await callTool(rt, 'desktop_health') as Result).blocker, whole)
  assert.deepEqual((await click()).blocker, { kind: 'tcc_modal' })
  // An act never repeated it on success, and a refused one still names it whole in its detail.
  const refused = await callTool(rt, 'desktop_act', { act: 'click', window: 11, target: 'point:5,5', method: 'event' }).then(() => undefined, (e: ScreenRefusal) => e)
  assert.deepEqual([refused?.code, refused?.detail?.blocker], ['needs_foreground', whole])

  // Another blocker in its place is new, and so is the first one when it comes back after being cleared.
  helper.extraWindows = [sheet]
  const other = await click()
  assert.deepEqual([other.blocker?.kind, other.blocker?.window, typeof other.blocker?.message], ['auth_sheet', 78, 'string'])
  assert.deepEqual((await click()).blocker, { kind: 'auth_sheet' })
  helper.extraWindows = []
  assert.equal((await click()).blocker, undefined)
  helper.extraWindows = [prompt]
  assert.deepEqual((await click()).blocker, whole)

  // A telling lasts five minutes: a prompt can stay up for hours, and by then the first result may be long out of sight.
  // They are counted on a clock that only runs forward. The time of day may be set back or forward meanwhile.
  assert.deepEqual((await click()).blocker, { kind: 'tcc_modal' })
  const clock = performance.now.bind(performance), day = Date.now
  for (const hours of [-1, 1]) {
    t.mock.method(Date, 'now', () => day() + hours * 3_600_000)
    assert.deepEqual((await click()).blocker, { kind: 'tcc_modal' })
  }
  t.mock.method(Date, 'now', () => day() - 3_600_000)
  t.mock.method(performance, 'now', () => clock() + 5 * 60_000)
  assert.deepEqual((await click()).blocker, whole)
  assert.deepEqual((await click()).blocker, { kind: 'tcc_modal' })
  t.mock.restoreAll()

  // A page's own verification wall is one desktop_health cannot see, so nothing else has the rest: whole every time.
  const wall = { kind: 'verification_gate', message: 'a human verification page is waiting for a person (Just a moment)', surface: 'local-macos', detectedBy: 'page_text', title: 'Just a moment', window: 11 }
  const desktop = rt.registry.detectBlocker.bind(rt.registry)
  rt.registry.detectBlocker = async window => window === 11 ? wall as BlockerInfo : desktop(window)
  for (const _ of [1, 2, 3]) assert.deepEqual(await click().then(r => [r.ok, r.blocker]), [true, wall])
  assert.deepEqual((await callTool(rt, 'desktop_health') as Result).blocker, whole, 'health names the prompt on the desktop, not the page')
  assert.deepEqual((await click()).blocker, wall)
  rt.registry.detectBlocker = desktop

  // A batch says it whole on its first step. Each caller's session is told for itself.
  const again = await runtime()
  again.helper.extraWindows = [prompt]
  const step = { tool: 'desktop_intent', args: { verb: 'click', window: 11, target: 'Save' } }
  type Batch = { ok: boolean; failedAt?: number; results: { ok: boolean; result: Result; error?: { code: string } }[] }
  const batch = await callTool(again.rt, 'desktop_batch', { steps: [step, step, step] }) as Batch
  assert.deepEqual([batch.ok, ...batch.results.map(r => r.result.blocker)], [true, whole, { kind: 'tcc_modal' }, { kind: 'tcc_modal' }])
  // A step the batch itself fails is a failed result too: the intent went through and nothing was seen to change.
  const missed = await callTool(again.rt, 'desktop_batch', { steps: [step, { ...step, requireEffect: 'changed' }, step] }) as Batch
  assert.deepEqual([missed.ok, missed.failedAt, missed.results.map(r => [r.ok, r.error?.code, r.result.blocker])], [false, 1, [[true, undefined, { kind: 'tcc_modal' }], [false, 'no_effect', whole]]])

  // Being told by desktop_health counts, for a session that asks it before it does anything, as the skill says to.
  const asked = await runtime()
  asked.helper.extraWindows = [prompt]
  assert.deepEqual((await callTool(asked.rt, 'desktop_health') as Result).blocker, whole)
  assert.deepEqual(await (callTool(asked.rt, 'desktop_intent', step.args) as Promise<Result>).then(r => [r.ok, r.blocker]), [true, { kind: 'tcc_modal' }])

  // Told is told to one caller. A host may serve several on one session, and what the first has read, in a result
  // or from desktop_health, the next has not: it reads all of it on its own first result, and then it is told too.
  const second = { ...asked.rt, caller: { id: 'second', name: 'second' } }
  const as = async (who: typeof asked.rt) => {
    const result = await callTool(who, 'desktop_intent', step.args) as Result
    await callTool(who, 'desktop_lease', { action: 'release', window: 11 })
    return [result.ok, result.blocker]
  }
  await callTool(asked.rt, 'desktop_lease', { action: 'release', window: 11 })
  assert.deepEqual(await as(second), [true, whole])
  assert.deepEqual(await as(second), [true, { kind: 'tcc_modal' }])
  assert.deepEqual(await as(asked.rt), [true, { kind: 'tcc_modal' }])
  // What one caller saw go, the other did not: the first is told again when it is back, the second was never told otherwise.
  asked.helper.extraWindows = []
  assert.deepEqual(await as(asked.rt), [true, undefined])
  asked.helper.extraWindows = [prompt]
  assert.deepEqual([await as(asked.rt), await as(second)], [[true, whole], [true, { kind: 'tcc_modal' }]])
  await rt.session.close(); await again.rt.session.close(); await asked.rt.session.close()
})

test('a failed result says all of a blocker that is up, whatever was said before: alone, on any step of a batch that failed, and on a batch that could not start', async t => {
  const { helper, rt } = await runtime()
  const prompt = { window: 77, bundle: 'com.apple.UserNotificationCenter', app: 'UserNotificationCenter', title: '', frame: { x: 0, y: 0, width: 300, height: 200 }, onscreen: true }
  const frame = { x: 5, y: 50, width: 700, height: 360 }
  const request = helper.request.bind(helper)
  helper.request = async (op, fields) => {
    const reply = await request(op, fields)
    return op === 'window_frame' ? { window: 11, before: frame, requested: { ...frame, width: 500 }, after: { ...frame, width: 550 }, moved: false, resized: true, matched: false, effect: 'changed' } : reply
  }
  type Failure = { code: string; detail?: { blocker?: unknown } }
  type Result = { ok?: boolean; blocker?: unknown; error?: Failure }
  type Batch = { ok: boolean; error?: Failure; results: { ok: boolean; result?: Result; error?: Failure }[] }
  const click = { verb: 'click', window: 11, target: 'Save' }
  const unmet = { window: { titleContains: 'Archive' }, waitMs: 0 }
  const call = (name: string, args: Record<string, unknown>) => callTool(rt, name, args) as Promise<Result>
  const batch = (steps: object[], extra: object = {}) => callTool(rt, 'desktop_batch', { steps, ...extra }) as Promise<Batch>
  // Each step: whether it passed, its error code, the blocker its result holds, and the one its error names.
  const said = (b: Batch) => b.results.map(r => [r.ok, r.error?.code ?? r.result?.error?.code, r.result?.blocker, r.error?.detail?.blocker ?? r.result?.error?.detail?.blocker])
  const looks = () => helper.of('windows').filter(w => w.on_screen_only).length
  const kind = { kind: 'tcc_modal' }
  helper.extraWindows = [prompt]
  const whole = await rt.session.blocker()

  // Told, so that a result that succeeded keeps to the kind.
  assert.deepEqual((await call('desktop_intent', click)).blocker, whole)
  assert.deepEqual((await call('desktop_intent', click)).blocker, kind)

  // Alone: what was expected did not follow an intent or an act, and a window did not go where it was asked.
  const uncertain = await call('desktop_intent', { ...click, expect: { ax: { exactName: 'Archive', exists: true }, waitMs: 0 } })
  assert.deepEqual([uncertain.ok, uncertain.error?.code, uncertain.blocker], [false, 'inconclusive', whole])
  const intent = await call('desktop_intent', { ...click, expect: unmet })
  assert.deepEqual([intent.ok, intent.error?.code, intent.blocker], [false, 'no_effect', whole])
  const act = await call('desktop_act', { act: 'press', window: 11, target: 'ref:e3', expect: unmet })
  assert.deepEqual([act.ok, act.error?.code, act.error?.detail?.blocker], [false, 'no_effect', whole])
  const moved = await call('desktop_window', { window: 11, width: 500 })
  assert.deepEqual([moved.ok, moved.blocker, toolFailed('desktop_window', moved)], [false, whole, true])
  // So does a pointer model call with a run that did not finish, beside its results. One whose runs finished is not looked at.
  const runs = rt.session.vla.bind(rt.session)
  const point = { window: 11, instruction: 'Press Save' }
  rt.session.vla = async () => [{ ok: false } as never]
  let seen = looks()
  const run = await call('desktop_vla', point)
  assert.deepEqual([run.blocker, toolFailed('desktop_vla', run), looks() - seen], [whole, true, 1])
  rt.session.vla = async () => [{ ok: true } as never]
  seen = looks()
  assert.deepEqual([(await call('desktop_vla', point)).blocker, looks() - seen], [undefined, 0])
  rt.session.vla = async () => [{ ok: false } as never]
  // A window change refused while it was being made names it in its refusal, as a refused act does, for one look.
  // One refused before that, for a window that is not there, names none and is not looked at.
  const answers = helper.request
  helper.request = async (op, fields) => { if (op === 'window_frame') throw new ScreenRefusal('unavailable', 'the window did not answer'); return answers(op, fields) }
  seen = looks()
  await assert.rejects(call('desktop_window', { window: 11, width: 500 }), (error: ScreenRefusal) => { assert.deepEqual([error.code, error.detail?.blocker, looks() - seen], ['unavailable', whole, 1]); return true })
  await assert.rejects(call('desktop_window', { window: 999, width: 500 }), (error: ScreenRefusal) => { assert.deepEqual([error.code, error.detail?.blocker, looks() - seen], ['no_window', undefined, 1]); return true })
  // As a batch step it has been looked at by then, and is not looked at again.
  seen = looks()
  const unmoved = await batch([{ tool: 'desktop_intent', args: click }, { tool: 'desktop_window', args: { window: 11, width: 500 } }])
  assert.deepEqual([unmoved.ok, said(unmoved), looks() - seen], [false, [[true, undefined, kind, undefined], [false, 'unavailable', undefined, whole]], 2])
  helper.request = answers

  // In a batch the step that failed says it, and the steps that passed keep to the kind. A step whose own result
  // says it failed has been looked at once and is not looked at again.
  const step = { tool: 'desktop_intent', args: click }
  seen = looks()
  const second = await batch([step, { tool: 'desktop_intent', args: { ...click, expect: unmet } }])
  assert.deepEqual([second.ok, said(second), looks() - seen], [false, [[true, undefined, kind, undefined], [false, 'no_effect', whole, undefined]], 2])
  const last = await batch([step, step], { expect: unmet })
  assert.deepEqual([last.ok, said(last)], [false, [[true, undefined, kind, undefined], [false, 'no_effect', whole, undefined]]])
  seen = looks()
  const pressed = await batch([step, { tool: 'desktop_act', args: { act: 'press', window: 11, target: 'ref:e3', expect: unmet } }])
  assert.deepEqual([pressed.ok, said(pressed), looks() - seen], [false, [[true, undefined, kind, undefined], [false, 'no_effect', undefined, whole]], 2])
  seen = looks()
  const resized = await batch([step, { tool: 'desktop_window', args: { window: 11, width: 500 } }])
  assert.deepEqual([resized.ok, said(resized), looks() - seen], [false, [[true, undefined, kind, undefined], [false, undefined, whole, undefined]], 2])
  seen = looks()
  const model = await batch([step, { tool: 'desktop_vla', args: point }])
  assert.deepEqual([model.ok, said(model), looks() - seen], [false, [[true, undefined, kind, undefined], [false, undefined, whole, undefined]], 2])

  // A step of any other kind is looked at here: a read that was refused, an act the batch failed for lack of effect.
  seen = looks()
  const read = await batch([step, { tool: 'desktop_ax', args: { window: 999 } }])
  assert.deepEqual([read.ok, said(read), looks() - seen], [false, [[true, undefined, kind, undefined], [false, 'no_window', undefined, whole]], 2])
  const unseen = await batch([step, { tool: 'desktop_act', args: { act: 'press', window: 11, target: 'ref:e3' }, requireEffect: 'changed' }])
  assert.deepEqual([unseen.ok, said(unseen)], [false, [[true, undefined, kind, undefined], [false, 'no_effect', undefined, whole]]])
  const went = await batch([{ tool: 'desktop_ax', args: { window: 999 } }, step, { tool: 'desktop_look', args: { window: 999 } }], { continueOnError: true })
  assert.deepEqual([went.ok, said(went)], [false, [[false, 'no_window', undefined, whole], [true, undefined, kind, undefined], [false, 'no_window', undefined, whole]]])
  // An act refused midway names it in its refusal already, and is not looked at again.
  seen = looks()
  const refused = await batch([step, { tool: 'desktop_act', args: { act: 'click', window: 11, target: 'point:5,5', method: 'event' } }])
  assert.deepEqual([said(refused), looks() - seen], [[[true, undefined, kind, undefined], [false, 'needs_foreground', undefined, whole]], 2])

  // Said in full again is said: the five minutes run from the last time, here a step the batch failed after its intent passed.
  const clock = performance.now.bind(performance)
  t.mock.method(performance, 'now', () => clock() + 4 * 60_000)
  assert.deepEqual(said(await batch([{ ...step, requireEffect: 'changed' }])), [[false, 'no_effect', whole, undefined]])
  t.mock.method(performance, 'now', () => clock() + 6 * 60_000)
  assert.deepEqual((await call('desktop_intent', click)).blocker, kind)
  t.mock.restoreAll()

  // A failure that finds nothing in the way names nothing, and what it saw counts: the prompt is new when it comes back.
  assert.deepEqual((await call('desktop_intent', click)).blocker, kind)
  helper.extraWindows = []
  assert.deepEqual(said(await batch([{ tool: 'desktop_ax', args: { window: 999 } }])), [[false, 'no_window', undefined, undefined]])
  helper.extraWindows = [prompt]
  assert.deepEqual((await call('desktop_intent', click)).blocker, whole)
  // Nor does the batch look a second time at an intent, an act or a pointer model call whose own call looked and found nothing.
  helper.extraWindows = []
  seen = looks()
  const nothing = await batch([{ tool: 'desktop_intent', args: { ...click, expect: unmet } }, { tool: 'desktop_act', args: { act: 'press', window: 11, target: 'ref:e3', expect: unmet } },
    { tool: 'desktop_vla', args: point }], { continueOnError: true })
  const none = [undefined, undefined]
  assert.deepEqual([said(nothing), looks() - seen], [[[false, 'no_effect', ...none], [false, 'no_effect', ...none], [false, undefined, ...none]], 3])
  // An intent the batch fails after it passed has been looked at as well.
  seen = looks()
  assert.deepEqual([said(await batch([{ ...step, requireEffect: 'changed' }])), looks() - seen], [[[false, 'no_effect', ...none]], 1])
  // The failed result of any other tool is looked at by the batch whatever its own call did, so that no tool can fail
  // a batch and leave what is in the way unsaid: here a window change that names nothing itself.
  seen = looks()
  assert.deepEqual([said(await batch([{ tool: 'desktop_window', args: { window: 11, width: 500 } }])), looks() - seen], [[[false, undefined, ...none]], 2])
  const frames = rt.session.windowFrame.bind(rt.session)
  rt.session.windowFrame = async () => ({ window: 11, ok: false } as never)
  helper.extraWindows = [prompt]
  assert.deepEqual(said(await batch([{ tool: 'desktop_window', args: { window: 11, width: 500 } }])), [[false, undefined, whole, undefined]])
  rt.session.windowFrame = frames
  helper.extraWindows = []
  // Each look is at the window the failure was in, so what is named is what is in the way there: here a wall on its page.
  const desktop = rt.registry.detectBlocker.bind(rt.registry)
  const wall = { kind: 'verification_gate', message: 'a human verification page is waiting for a person (Just a moment)', surface: 'local-macos', detectedBy: 'page_text', title: 'Just a moment', window: 11 }
  rt.registry.detectBlocker = async window => window === 11 ? wall as BlockerInfo : desktop(window)
  assert.deepEqual((await call('desktop_vla', point)).blocker, wall)
  assert.deepEqual(said(await batch([{ tool: 'desktop_act', args: { act: 'press', window: 11, target: 'ref:e3' }, requireEffect: 'changed' }])), [[false, 'no_effect', undefined, wall]])
  // The window is read as the call read it. Its digits as a string, which a command line and some clients send, are the same window.
  assert.deepEqual((await call('desktop_vla', { ...point, window: '11' })).blocker, wall)
  assert.deepEqual(said(await batch([{ tool: 'desktop_act', args: { act: 'press', window: '11', target: 'ref:e3' }, requireEffect: 'changed' }])), [[false, 'no_effect', undefined, wall]])
  rt.registry.detectBlocker = desktop
  rt.session.vla = runs

  // Said in full on a failed step is said: a session that has seen nothing else is told by it.
  const fresh = await runtime()
  fresh.helper.extraWindows = [prompt]
  const only = await callTool(fresh.rt, 'desktop_batch', { steps: [{ tool: 'desktop_ax', args: { window: 999 } }] }) as Batch
  assert.deepEqual(said(only), [[false, 'no_window', undefined, whole]])
  assert.deepEqual((await callTool(fresh.rt, 'desktop_intent', click) as Result).blocker, kind)

  // A batch that could not take the focus it was to hold ran no step: its own error names the prompt.
  const held = await runtime()
  held.helper.extraWindows = [prompt]
  const acts = held.helper.request.bind(held.helper)
  held.helper.request = async (op, fields) => op === 'act' ? { ...await acts(op, fields), ok: false, took_focus: false, error: { message: 'dialog open' } } : acts(op, fields)
  const unfocused = await callTool(held.rt, 'desktop_batch', { holdForeground: true, steps: [{ tool: 'desktop_act', args: { act: 'keys', keys: ['tab'], window: 11 } }] }) as Batch
  assert.deepEqual([unfocused.ok, unfocused.results, unfocused.error?.detail], [false, [], { window: 11, blocker: whole }])
  held.rt.registry.detectBlocker = async window => window === 11 ? wall as BlockerInfo : undefined
  const walled = await callTool(held.rt, 'desktop_batch', { holdForeground: true, steps: [{ tool: 'desktop_act', args: { act: 'keys', keys: ['tab'], window: 11 } }] }) as Batch
  assert.deepEqual(walled.error?.detail, { window: 11, blocker: wall })
  await rt.session.close(); await fresh.rt.session.close(); await held.rt.session.close()
})

// Round 4

test('windows --app is a tool argument, a command line flag and in the help', async () => {
  assert.deepEqual(toolCall(['windows'], {}), { name: 'desktop_windows', args: {} })
  assert.deepEqual(toolCall(['windows'], { app: 'Numbers' }), { name: 'desktop_windows', args: { app: 'Numbers' } })
  assert.match((await run('help')).out, /windows \[--app/)
  const schema = TOOLS.find(t => t.name === 'desktop_windows')!.inputSchema as { properties: Record<string, { type: string }> }
  assert.equal(schema.properties.app?.type, 'string')

  const { helper, rt } = await runtime()
  const only = await callTool(rt, 'desktop_windows', { app: 'notes' }) as { windows: { window: number }[] }
  assert.deepEqual(only.windows.map(w => w.window), [12], 'the helper here ignores app, like an older one, and the list is still filtered')
  assert.equal(helper.of('windows').at(-1)!.app, 'notes')
  assert.equal(((await callTool(rt, 'desktop_windows', {})) as { windows: unknown[] }).windows.length, 2)
  assert.equal(((await callTool(rt, 'desktop_windows', { app: '  ' })) as { windows: unknown[] }).windows.length, 2, 'a blank filter is no filter')
})

test('windows keeps the titles that hold the words, whatever their case, and waits for one to show or to go', async t => {
  assert.deepEqual(toolCall(['windows'], { app: 'Mail', 'title-contains': 'order form', 'wait-ms': '2000', gone: true }), { name: 'desktop_windows', args: { app: 'Mail', titleContains: 'order form', waitMs: 2000, gone: true } })
  const help = (await run('help')).out
  for (const words of ['windows [--app Numbers] [--title-contains text] [--on-screen-only] [--wait-ms n] [--gone]']) assert.ok(help.includes(words), words)
  const schema = TOOLS.find(t => t.name === 'desktop_windows')!.inputSchema.properties as Record<string, { type: string; maximum?: number }>
  assert.deepEqual([schema.titleContains?.type, schema.waitMs?.type, schema.waitMs?.maximum, schema.gone?.type], ['string', 'integer', 30000, 'boolean'])

  const { helper, rt } = await runtime()
  const form = { window: 31, bundle: 'com.apple.Mail', app: 'Mail', title: 'Order Form: Café Harbour', frame: { x: 0, y: 0, width: 520, height: 420 }, onscreen: true }
  const list = async (args: Record<string, unknown>) => callTool(rt, 'desktop_windows', args) as Promise<{ windows: { window: number }[]; waitedMs?: number; gone?: boolean; neverSeen?: boolean }>
  const numbers = (reply: { windows: { window: number }[] }) => reply.windows.map(w => w.window)
  // With no wait it is one more filter: part of the title, read without case or accents.
  helper.extraWindows = [form]
  assert.deepEqual(numbers(await list({ titleContains: 'INBOX' })), [11])
  assert.deepEqual(numbers(await list({ app: 'mail', titleContains: ' cafe harbour ' })), [31])
  assert.deepEqual(await list({ titleContains: 'Timetable' }), { windows: [] })
  assert.deepEqual(numbers(await list({ titleContains: '  ' })), [31, 11, 12], 'a blank filter is no filter')

  // Every kind of space reads as one space, and a run of them as one: a title has the no-break space its app put
  // there, and nobody types that into a filter. Unmatched, a gone wait would call the window gone.
  const spaced = (title: string) => { helper.extraWindows = [{ ...form, title }] }
  for (const [title, words] of [['Order\u00a0Form', 'order form'], ['Sailings 9:41\u202fAM', '9:41 am'], ['Order  Form', 'order form'], ['Order Form', 'order  form'], ['Order\tForm', 'order form'], ['Order Form', ' order\u00a0form ']]) {
    spaced(title!)
    assert.deepEqual(numbers(await list({ titleContains: words })), [31], JSON.stringify([title, words]))
    assert.deepEqual(numbers(await list({ app: 'Mail', titleContains: words, waitMs: 0 })), [31], JSON.stringify([title, words]))
    assert.equal((await refusal(list({ titleContains: words, gone: true, waitMs: 0 }))).code, 'timeout', JSON.stringify([title, words]))
  }
  spaced('OrderForm')
  assert.deepEqual(numbers(await list({ titleContains: 'order form' })), [], 'a space is still a space')
  // The app filter is read the same way, and the helper is asked for it with plain single spaces.
  helper.extraWindows = [{ ...form, app: 'Harbour\u00a0Mail', bundle: 'com.example.harbour-mail' }]
  assert.deepEqual(numbers(await list({ app: 'harbour  mail' })), [31])
  assert.equal(helper.of('windows').at(-1)!.app, 'harbour mail')
  // The form opens a moment after it is asked for: the wait answers when it is listed, long before its budget.
  helper.extraWindows = []
  helper.calls = []
  setTimeout(() => { helper.extraWindows = [form] }, 200)
  const shown = await list({ app: 'Mail', titleContains: 'order form', waitMs: 8000 })
  assert.deepEqual([numbers(shown), shown.gone], [[31], undefined])
  assert.ok(shown.waitedMs! >= 100 && shown.waitedMs! < 6000, String(shown.waitedMs))
  assert.ok(helper.of('windows').length >= 2 && helper.of('windows').every(f => f.app === 'Mail'), 'each look asks the helper for that app only')
  assert.ok(helper.of('windows').length <= Math.floor(shown.waitedMs! / 140) + 1, `${helper.of('windows').length} looks in ${shown.waitedMs} ms: a look, then a rest of 150 ms`)
  assert.equal(helper.calls.every(c => c.op === 'windows'), true, 'and for nothing else')
  // And it closes a moment later: gone waits until no window matches.
  setTimeout(() => { helper.extraWindows = [] }, 200)
  const went = await list({ app: 'Mail', titleContains: 'ORDER FORM', gone: true, waitMs: 8000 })
  assert.deepEqual([went.windows, went.gone, went.neverSeen], [[], true, undefined])
  assert.ok(went.waitedMs! >= 100 && went.waitedMs! < 6000, String(went.waitedMs))
  // An app alone is a wait for any window of it, or for its last one to go.
  assert.deepEqual([numbers(await list({ app: 'Notes', waitMs: 0 })), (await list({ app: 'Timetable', gone: true, waitMs: 0 })).gone], [[12], true])
  // No listing of the wait had such a window: it says so, since a title that never matched reads the same as one that went.
  helper.calls = []
  assert.deepEqual(await list({ app: 'Timetable', gone: true, waitMs: 0 }).then(r => [r.windows, r.gone, r.neverSeen]), [[], true, true])
  assert.equal(helper.of('windows').length, 1, 'no time to look again: the one listing answers')

  // Time up is a timeout, as for an element: a refusal that can be tried again, with the windows as they stand.
  const none = await refusal(list({ app: 'Mail', titleContains: 'order form', waitMs: 0 }))
  assert.deepEqual(none.toJSON(), { code: 'timeout', message: 'No matching window appeared within the wait budget.', retryable: true, detail: { waitedMs: none.detail!.waitedMs, windows: [] } })
  helper.extraWindows = [form]
  const stays = await refusal(list({ titleContains: 'order form', gone: true, waitMs: 0 }))
  assert.deepEqual([stays.code, stays.message, stays.retryable, (stays.detail!.windows as { window: number; title: string }[]).map(w => [w.window, w.title])],
    ['timeout', 'A matching window was still there when the wait budget ended.', true, [[31, 'Order Form: Café Harbour']]], 'what is still there')
  assert.equal(toolFailed('desktop_windows', await list({ app: 'Mail' })), false)
  const late = (await new McpServer(rt).handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'desktop_windows', arguments: { app: 'Mail', titleContains: 'Timetable', waitMs: 0 } } }))!.result as any
  assert.deepEqual([late.isError, late.structuredContent.error.code, late.structuredContent.error.detail.windows], [true, 'timeout', []])
  const gate = (titleContains: string) => [{ tool: 'desktop_windows', args: { app: 'Mail', titleContains, waitMs: 0 } }, { tool: 'desktop_act', args: { act: 'keys', window: 11, keys: ['return'] } }]
  const stopped = await callTool(rt, 'desktop_batch', { steps: gate('Timetable') }) as any
  assert.deepEqual([stopped.ok, stopped.failedAt, stopped.stopped, stopped.results[0].error.code, helper.of('act').length], [false, 0, true, 'timeout', 0])
  const passed = await callTool(rt, 'desktop_batch', { steps: gate('order form') }) as any
  assert.deepEqual([passed.ok, passed.completed, numbers(passed.results[0].result), helper.of('act').length], [true, 2, [31], 1])

  // A wait names what it waits for, has a budget, and takes text and a switch: anything else lists nothing.
  const before = helper.calls.length
  for (const bad of [{ waitMs: 100 }, { app: ' ', titleContains: ' ', waitMs: 100 }, { app: 'Mail', gone: true }, { app: 'Mail', waitMs: -1 }, { app: 'Mail', waitMs: 30001 }, { app: 'Mail', waitMs: '100' },
    { app: 'Mail', waitMs: 100, gone: 'yes' }, { app: 'Mail', gone: 0 }, { titleContains: 7 }, { titleContains: ['Order'], waitMs: 100 }]) {
    await assert.rejects(callTool(rt, 'desktop_windows', bad), refusedAs('bad_request'), JSON.stringify(bad))
  }
  assert.equal(helper.calls.length, before)
  assert.deepEqual(numbers(await list({ app: 'Mail', gone: false })), [31, 11], 'gone: false is a plain listing')
  await rt.session.close()

  // Titles come with the Screen Recording grant. A helper without it reads none: that is said, not answered with "no such window".
  const untitled = new MemoryHelper()
  untitled.state = () => ({ connected: true, socket: 'memory', hello: { grants: { ax: true, screen: false } } })
  const dark = await createRuntime({ helper: untitled, policyPath: POLICY, caller: 'tester' })
  for (const args of [{ titleContains: 'Inbox' }, { app: 'Mail', titleContains: 'Inbox', waitMs: 0 }, { titleContains: 'Inbox', gone: true, waitMs: 0 }]) {
    await assert.rejects(callTool(dark, 'desktop_windows', args), (e: any) => e.code === 'no_grant' && e.detail.grant === 'screen_recording', JSON.stringify(args))
  }
  assert.deepEqual(numbers(await callTool(dark, 'desktop_windows', { app: 'Mail', waitMs: 0 }) as { windows: { window: number }[] }), [11], 'a wait by app needs no title')
  // A wait for an app's windows to go does. The helper lists a window that is off screen (its app hidden, another
  // Space) only when it has a title, so without titles a hidden app's windows drop out of the list: not gone.
  untitled.calls = []
  const blind = await refusal(callTool(dark, 'desktop_windows', { app: 'Mail', gone: true, waitMs: 5000 }))
  assert.deepEqual([blind.code, blind.detail, untitled.of('windows').length], ['no_grant', { grant: 'screen_recording' }, 0])
  assert.match(blind.message, /hidden/)
  await dark.session.close()

  // From the command line the exit status says whether the window came.
  const memory = new MemoryHelper()
  t.mock.method(OffHelperPort.prototype, 'request', memory.request.bind(memory))
  const missed = await run(...OFF, 'windows', '--app', 'Mail', '--title-contains', 'Timetable', '--wait-ms', '0', '--compact')
  assert.deepEqual([missed.code, missed.json.error.code, missed.json.error.detail.windows], [1, 'timeout', []])
  const found = await run(...OFF, 'windows', '--title-contains', 'inbox', '--wait-ms', '0', '--compact')
  assert.deepEqual([found.code, found.json.windows.map((w: { window: number }) => w.window), found.json.error], [0, [11], undefined])
})

test('a window wait ends at once when the helper cannot list, and never takes a list without it for an answer', async () => {
  const helper = new MemoryHelper()
  const request = helper.request.bind(helper)
  let locked = false
  helper.request = async (op, fields) => {
    if (op === 'windows' && locked) throw new ScreenRefusal('locked', 'the screen is locked or asleep')
    return request(op, fields)
  }
  const rt = await createRuntime({ helper, policyPath: POLICY, caller: 'tester' })
  // The screen locks during the wait: it ends with that refusal there and then.
  setTimeout(() => { locked = true }, 200)
  const started = Date.now()
  await assert.rejects(callTool(rt, 'desktop_windows', { app: 'Mail', titleContains: 'Timetable', waitMs: 20000 }), refusedAs('locked'))
  assert.ok(Date.now() - started < 5000, 'long before the budget ran out')
  await rt.session.close()
  // With a page attached, a plain listing still shows the page while the helper is away. A wait does not take that
  // list for an answer: it would call every app's windows gone.
  const both = await createRuntime({ helper, cdpUrl: 'ws://127.0.0.1:9/devtools/page/x', policyPath: POLICY, caller: 'tester' })
  assert.deepEqual((await callTool(both, 'desktop_windows', {}) as { windows: { window: number }[] }).windows.map(w => w.window), [-1])
  await assert.rejects(callTool(both, 'desktop_windows', { app: 'Mail', gone: true, waitMs: 0 }), refusedAs('locked'))
  await assert.rejects(callTool(both, 'desktop_windows', { app: 'Mail', waitMs: 20000 }), refusedAs('locked'))
  locked = false
  await assert.rejects(callTool(both, 'desktop_windows', { app: 'Mail', gone: true, waitMs: 0 }), refusedAs('timeout'))
  await both.session.close()
  // A host with pages and no helper has only its pages to wait for.
  const headless = await createRuntime({ socket: 'off', cdpUrl: 'ws://127.0.0.1:9/devtools/page/x', policyPath: POLICY })
  const page = await callTool(headless, 'desktop_windows', { app: 'CDP page', waitMs: 0 }) as { windows: { window: number }[] }
  assert.deepEqual(page.windows.map(w => w.window), [-1])
  await headless.session.close()
})

test('desktop_batch holds the foreground across its steps: one lease taken by the first foreground step and given back once at the end', async () => {
  const { helper, rt } = await runtime()
  const fgLeases = () => helper.of('lease_set').filter(f => f.foreground === true).length
  const clears = () => helper.of('lease_clear').length
  const click = (method: string) => ({ tool: 'desktop_act', args: { act: 'click', window: 11, target: 'point:5,5', method } })

  const before = fgLeases()
  const none = await callTool(rt, 'desktop_batch', { steps: [{ tool: 'desktop_windows' }, { tool: 'desktop_ax', args: { window: 11 } }] }) as { ok: boolean }
  assert.equal(none.ok, true)
  assert.equal(fgLeases(), before, 'a batch with no foreground step never takes the foreground')

  const batch = await callTool(rt, 'desktop_batch', { steps: [click('foreground'), { tool: 'desktop_ax', args: { window: 11 } }, click('foreground'), click('foreground')] }) as { ok: boolean; completed: number }
  assert.deepEqual([batch.ok, batch.completed], [true, 4])
  await new Promise(r => setTimeout(r, 10))
  assert.equal(fgLeases() - before, 1, 'one foreground lease for three foreground steps')
  assert.equal(rt.session.leases.holds('foreground', rt.caller.id), false, 'given back at the end')
  const fgActs = helper.of('act').filter(f => f.method === 'foreground').length
  assert.equal(fgActs, 3)
  assert.ok(clears() >= 1)

  // A step that fails stops the batch and still gives the foreground back.
  const failing = await callTool(rt, 'desktop_batch', { steps: [click('foreground'), { tool: 'desktop_act', args: { act: 'click', window: 999, target: 'point:1,1' } }] }) as { ok: boolean }
  assert.equal(failing.ok, false)
  assert.equal(rt.session.leases.holds('foreground', rt.caller.id), false)
})

test('batch guards the next keyboard input in that window through reads, reports unknowns and stops on intercepted acts', async () => {
  const helper = new ScriptedHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY, caller: 'tester' })
  const call = async (...steps: object[]) => (await new McpServer(rt).handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'desktop_batch', arguments: { steps } } }))!.result as { isError: boolean; structuredContent: any }
  const doubleClick = { tool: 'desktop_act', args: { window: '11', act: 'click', count: 2, target: 'point:24,50' } }
  const read = { tool: 'desktop_ax', args: { window: 11 } }
  const keys = { tool: 'desktop_act', args: { window: 11, act: 'keys', keys: ['ctrl+a'] } }
  const type = { tool: 'desktop_act', args: { window: 11, act: 'type', text: '2.5' } }
  helper.act = f => ({ effect: f.act === 'click' || f.act === 'press' ? 'no_effect' : 'unknown' })
  for (const click of [doubleClick, { tool: 'desktop_intent', args: { window: 11, intent: 'click', target: 'Save' } }]) {
    const response = await call(click, read, keys, type)
    assert.deepEqual([response.isError, response.structuredContent.failedAt, response.structuredContent.results.length], [true, 0, 1])
  }
  assert.deepEqual(helper.of('act').map(a => a.act), ['click', 'press'])
  assert.deepEqual((await call(doubleClick, read)).structuredContent.unverified, [0])
  for (const target of ['ref:e3', { ref: 'e3' }]) {
    const targeted = await call(doubleClick, read, { ...type, args: { ...type.args, target } })
    assert.equal(targeted.isError, false)
    assert.equal(helper.of('act').at(-1)?.target.ref, 'e3')
  }
  const alias = await callTool(rt, 'desktop_intent', { window: 11, intent: 'click', target: 'Save' }) as { ok: boolean }
  assert.equal(alias.ok, true)
  await assert.rejects(callTool(rt, 'desktop_intent', { window: 11, intent: 'click', verb: 'menu' }), /conflicting verb/)
  helper.act = () => ({ effect: 'unknown' })
  const uncertain = await call(doubleClick, read, keys, type)
  assert.deepEqual([uncertain.isError, uncertain.structuredContent.unverified], [false, [0, 2, 3]])
  helper.act = () => ({ effect: 'changed', blocked_by: { window: 42 } })
  const intercepted = await call(doubleClick, keys)
  assert.deepEqual([intercepted.isError, intercepted.structuredContent.results[0].error.detail.blockedBy, intercepted.structuredContent.results.length], [true, { window: 42 }, 1])
  rt.session.close()
})

test('batch goes on past a press that found the keyboard where the next keys need it, stops at one that only found its tab selected, and stops honestly at a check it could not make', async () => {
  const helper = new ScriptedHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY, caller: 'tester' })
  const call = async (steps: object[], extra: object = {}) => (await new McpServer(rt).handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'desktop_batch', arguments: { steps, ...extra } } }))!.result as { isError: boolean; structuredContent: any }
  // What a read of the pressed element answers.
  let element: Record<string, unknown> = { role: 'AXTextField', value: 'Harbour', focused: true }
  let listed: Record<string, unknown> = {}
  helper.tree = f => f.ref && f.max_depth === 1
    ? { text: '', refs: 1, truncated: false, window: f.window, generation: 1, element: { ref: f.ref, ...element } }
    : { text: 'e3 AXRadioButton "Timetable" press', refs: 1, truncated: false, window: f.window, generation: 1, ...listed }
  helper.act = f => ({ method_used: f.act === 'press' ? 'ax' : 'event', effect: f.act === 'press' ? 'no_effect' : 'unknown' })
  const press = { tool: 'desktop_act', args: { window: 11, act: 'press', target: 'ref:e3', method: 'ax' } }
  const click = { tool: 'desktop_intent', args: { window: 11, verb: 'click', target: 'ref:e3', strategy: 'ax' } }
  const keys = { tool: 'desktop_act', args: { window: 11, act: 'keys', keys: ['cmd+comma'] } }
  const keysSent = () => helper.of('act').filter(a => a.act === 'keys').length

  // The field is the one that has the keyboard: pressing it changes nothing, and the keys after it go to it.
  const focused = await call([press, keys])
  assert.deepEqual([focused.isError, focused.structuredContent.ok, focused.structuredContent.completed, focused.structuredContent.unverified], [false, true, 2, [1]])
  assert.deepEqual([focused.structuredContent.results[0].result.effect, focused.structuredContent.results[0].result.already, focused.structuredContent.results[0].result.focused], ['no_effect', true, true])
  // The same through an intent.
  const routed = await call([click, keys])
  assert.deepEqual([routed.isError, routed.structuredContent.completed, routed.structuredContent.results[0].result.detail.already, routed.structuredContent.results[0].result.detail.focused], [false, 2, true, true])
  assert.equal(keysSent(), 2)

  // The tab is the one already showing. That says which tab is selected and nothing of where the keyboard is, so
  // keys that name no target are not sent after it. The same batch would stop at the same step again.
  element = { role: 'AXRadioButton', value: '1' }
  for (const [first, said] of [[press, (r: any) => [r.already, r.selected]], [click, (r: any) => [r.detail.already, r.detail.selected]]] as const) {
    for (const required of [{}, { requireEffect: true }, { requireEffect: 'changed' }]) {
      const selected = await call([{ ...first, ...required }, keys])
      const step = selected.structuredContent.results[0]
      assert.deepEqual([selected.isError, selected.structuredContent.failedAt, selected.structuredContent.results.length, step.error?.code, step.error?.retryable, step.error?.detail?.already, step.error?.detail?.effect, said(step.result)],
        [true, 0, 1, 'no_effect', false, true, 'no_effect', [true, true]], JSON.stringify(required))
      assert.equal(step.error.message, 'steps[0] changed nothing because its target was already selected, and the keys after it name no target: nothing that was read says where the keyboard is, so they were not sent. Give those keys a target, or set requireEffect false on this step to send them as they are.')
    }
  }
  assert.equal(keysSent(), 2, 'no keys went after the selected tab')
  // Keys that name their target need nothing of the press, and a step that asks for no effect is taken at its word.
  const aimed = await call([press, { tool: 'desktop_act', args: { window: 11, act: 'type', text: '2.5', target: 'ref:e5' } }])
  const waived = await call([{ ...press, requireEffect: false }, keys])
  assert.deepEqual([aimed.isError, aimed.structuredContent.completed, waived.isError, waived.structuredContent.completed, keysSent()], [false, 2, false, 2, 3])
  // With nothing after it that needs the keyboard, a press that had nothing to do meets a requirement, as before.
  const last = await call([{ ...press, requireEffect: true }])
  assert.deepEqual([last.isError, last.structuredContent.completed, last.structuredContent.unverified], [false, 1, undefined])
  // A tab that is not showing after the press did not take it: the keys would go somewhere else.
  element = { role: 'AXRadioButton', value: '0' }
  const missed = await call([press, keys])
  assert.deepEqual([missed.isError, missed.structuredContent.failedAt, missed.structuredContent.results.length, missed.structuredContent.results[0].error.code, missed.structuredContent.results[0].error.retryable, missed.structuredContent.results[0].error.detail.already],
    [true, 0, 1, 'no_effect', false, undefined])

  // A check that could not be made stops the batch, and the step says what is known: delivered, not checked, why.
  listed = { refs: 0, text: '', omitted: 9 }
  helper.act = () => ({ method_used: 'ax', effect: 'changed' })
  const unsure = { ...press, expect: { ax: { exactName: 'Draft', exists: false }, waitMs: 0 } }
  // A batch that was told to go on ends there too: the press went out, and the keys were planned for what it left.
  for (const extra of [{}, { continueOnError: true }]) {
    const unchecked = await call([unsure, keys], extra)
    const step = unchecked.structuredContent.results[0]
    assert.deepEqual([unchecked.isError, unchecked.structuredContent.failedAt, unchecked.structuredContent.stopped, unchecked.structuredContent.results.length, step.ok, step.result.error.code, step.result.verification.reason, step.result.effect],
      [true, 0, true, 1, false, 'inconclusive', 'omitted', 'changed'], JSON.stringify(extra))
  }
  assert.equal(keysSent(), 3, 'the keys after the unchecked step were not sent')
  rt.session.close()
})

test('a batch told to go on still ends at a step whose input went out and is not known to have done what was asked', async () => {
  const helper = new ScriptedHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY, caller: 'tester' })
  type Batch = { ok: boolean; completed: number; failedAt: number; stopped?: boolean; results: { ok: boolean; error?: any; result?: any }[] }
  const batch = (...steps: object[]) => callTool(rt, 'desktop_batch', { steps, continueOnError: true }) as Promise<Batch>
  const write = (ref: string) => ({ tool: 'desktop_act', args: { act: 'set_value', window: 11, target: { ref }, text: 'Aft cabin' } })
  const field = (ref: string, extra: object = {}) => ({ tool: 'desktop_intent', args: { verb: 'set_field', window: 11, target: { ref }, text: 'Aft cabin', strategy: 'ax', ...extra } })
  const sent = () => helper.of('act').map(a => a.target.ref)

  // The value went into another field of the page than the one named, which has lost what it held. The write after
  // it was planned for a page that is not as it was: it is not sent, though the batch was told to go on.
  const elsewhere = { error: 'failed', retryable: false, reason: 'wrong_field', landed_in: { role: 'textField', label: 'Search' },
    detail: 'the value went into textField "Search", which has the page\'s focus, and not into textField "Cabin note": textField "Search" holds it now in place of what it had. Put textField "Search" right, then click textField "Cabin note" and send the value again' }
  helper.act = f => { if (f.target?.ref === 'e5') throw refusalFromHelper(elsewhere); return { method_used: 'ax', effect: 'changed' } }
  const astray = await batch(write('e5'), write('e3'))
  assert.deepEqual([astray.ok, astray.failedAt, astray.stopped, astray.results.length, astray.results[0]!.error.code, astray.results[0]!.error.retryable, astray.results[0]!.error.detail.reason],
    [false, 0, true, 1, 'unavailable', false, 'wrong_field'])
  assert.deepEqual(sent(), ['e5'], 'the write after it was not sent')
  // An intent carries the refusal in its result: the batch ends there as well.
  helper.calls = []
  const routed = await batch(field('e5'), field('e3'))
  assert.deepEqual([routed.ok, routed.failedAt, routed.stopped, routed.results.length, routed.results[0]!.result.error.retryable, routed.results[0]!.result.error.detail.reason], [false, 0, true, 1, false, 'wrong_field'])
  assert.deepEqual(sent(), ['e5'])

  // A submit that was sent and showed no sign is not known to have been taken, or to have been ignored. The field
  // lists its confirm action, so a submit pinned to strategy ax is sent.
  helper.calls = []
  helper.tree = f => ({ text: '', refs: 1, truncated: false, window: f.window, generation: 1, element: { ref: f.ref, role: 'AXTextField', value: 'Aft cabin', focused: true, actions: ['confirm'] } })
  helper.act = f => ({ method_used: 'ax', effect: 'unknown', ...(f.confirm ? { confirmed: 'ax_confirm' } : {}) })
  const unseen = await batch(field('e5', { submit: true }), field('e3'))
  assert.deepEqual([unseen.ok, unseen.failedAt, unseen.stopped, unseen.results.length, unseen.results[0]!.result.error.code, unseen.results[0]!.result.error.detail.reason], [false, 0, true, 1, 'inconclusive', 'submit_not_seen'])
  assert.deepEqual(sent(), ['e5'])

  // A step that was refused before anything went out still lets the batch go on.
  helper.calls = []
  helper.act = f => { if (f.target?.ref === 'e5') throw refusalFromHelper({ error: 'failed', retryable: false, reason: 'not_settable', detail: 'textField "Cabin note" is read-only; send key events with type or keys' }); return { method_used: 'ax', effect: 'changed' } }
  const onward = await batch(write('e5'), write('e3'))
  assert.deepEqual([onward.ok, onward.failedAt, onward.stopped, onward.results.map(r => r.ok), sent()], [false, 0, undefined, [false, true], ['e5', 'e3']])
  rt.session.close()
})

test('desktop_windows says why the native windows are missing when only attached pages answered', async () => {
  const { CdpBackend } = await import('../../core/src/index.ts')
  class Refusing extends MemoryHelper {
    refuse?: ScreenRefusal
    override async request(op: string, fields: Record<string, unknown> = {}): Promise<HelperReply> {
      if (op === 'windows' && this.refuse) { this.calls.push({ op, fields }); throw this.refuse }
      return super.request(op, fields)
    }
  }
  const helper = new Refusing()
  const rt = await createRuntime({ helper, policyPath: POLICY, caller: 'tester' })
  const page = rt.registry.attachCdp(Object.assign(new CdpBackend({ wsUrl: 'ws://page/1', bundle: 'com.google.Chrome', title: 'Timetable', webSocket: () => { throw new Error('the fake page has no socket') } }), {
    viewport: async () => ({ width: 1280, height: 800, scale: 1 }), pageInfo: async () => ({ title: 'Timetable', url: 'http://127.0.0.1:8793/' }),
  }))
  const list = async () => await callTool(rt, 'desktop_windows', {}) as { windows: { window: number }[]; nativeError?: { code: string; message: string } }
  const whole = await list()
  assert.deepEqual([whole.windows.map(w => w.window), 'nativeError' in whole], [[11, 12, page], false])
  helper.refuse = new ScreenRefusal('locked', 'the screen is locked or asleep')
  const locked = await list()
  assert.deepEqual([locked.windows.map(w => w.window), locked.nativeError], [[page], { code: 'locked', message: 'the screen is locked or asleep' }])
  assert.equal(toolFailed('desktop_windows', locked), false, 'the pages are an answer, so the call is not an error')
  // A helper that is not running reads the same way, and a listing with no page to show is refused as before.
  helper.refuse = new ScreenRefusal('unavailable', 'Clara Screen is not running', { retryable: true })
  assert.deepEqual((await list()).nativeError, { code: 'unavailable', message: 'Clara Screen is not running', retryable: true })
  rt.registry.detachCdp(page)
  await assert.rejects(list(), refusedAs('unavailable'))
  rt.session.close()
})

test('batch accepts the CLI menu path and refuses ambiguous intent names before acting', async () => {
  const helper = new ScriptedHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY })
  const menu = { tool: 'desktop_intent', args: { window: 11, verb: 'menu', path: 'File > Delete', strategy: 'ax' } }
  await assert.rejects(callTool(rt, 'desktop_batch', { steps: [menu, { ...menu, args: { ...menu.args, intent: 'click' } }] }), /conflicting verb/)
  assert.equal(helper.of('act').length, 0)
  helper.tree = fields => readMenuBar('e1 AXMenuBarItem "File"\n  e2 AXMenuItem "Delete"\ne3 AXMenuBarItem "Edit"\n  e4 AXMenuItem "Delete"', fields)
  const result = await callTool(rt, 'desktop_batch', { steps: [menu] }) as { ok: boolean }
  assert.equal(result.ok, true)
  assert.deepEqual(helper.of('act').map(f => f.target.ref), ['e2'], 'File is read, not pressed open')
  // The second name is looked up under the first: Edit has its own Delete.
  await callTool(rt, 'desktop_batch', { steps: [{ ...menu, args: { ...menu.args, path: 'Edit>Delete' } }] })
  assert.equal(helper.of('act').at(-1)!.target.ref, 'e4')
  type Refused = { ok: boolean; error: { code: string; message: string; detail: Record<string, unknown> } }
  const typo = await callTool(rt, 'desktop_intent', { ...menu.args, path: 'Edit > Dlete' }) as Refused
  assert.deepEqual([typo.ok, typo.error.code, typo.error.message, typo.error.detail.available], [false, 'not_found', 'no menu item "Dlete" in Edit; its items are in detail.available. Nothing was pressed.', ['Delete']])
  // A name left empty is not dropped: `Edit>Delete>` is a path with a nameless item, not Edit > Delete. The CLI
  // and the tool table split a path string the same way, so both refuse it. `›` separates as `>` does.
  for (const [typed, names] of [['Edit>Delete>', ['Edit', 'Delete', '']], ['Edit>>Delete', ['Edit', '', 'Delete']], ['>Delete', ['', 'Delete']], [' > ', ['', '']], ['Edit › Delete', ['Edit', 'Delete']], ['Edit›Delete', ['Edit', 'Delete']]] as [string, string[]][]) {
    const cli = toolCall(['intent', 'menu'], { window: '11', path: typed, strategy: 'ax' }).args
    assert.deepEqual(cli.path, names, typed)
    if (!names.includes('')) continue
    for (const args of [cli, { ...menu.args, path: typed }]) {
      const empty = await refusal(callTool(rt, 'desktop_intent', args))
      assert.deepEqual([empty.code, empty.message], ['bad_request', 'menu needs a path of item names'], typed)
    }
  }
  assert.equal(helper.of('act').length, 2, 'a name that is not there, or is empty, presses nothing')
  await callTool(rt, 'desktop_intent', { ...menu.args, path: 'Edit › Delete' })
  assert.equal(helper.of('act').at(-1)!.target.ref, 'e4')
  const help = (await run('help')).out
  for (const term of ['desktop_intent', 'desktop_ax', 'native drag needs --method foreground', 'Drink\\tPrice', 'unverified']) assert.ok(help.includes(term), term)
  rt.session.close()
})

test('a menu path copied as a menu shows it is read: › separates like >, in --path and in a path string', async () => {
  assert.deepEqual(toolCall(['intent', 'menu'], { window: '11', path: 'File › Export › PNG' }).args.path, ['File', 'Export', 'PNG'])
  assert.deepEqual(toolCall(['intent', 'menu'], { window: '11', path: 'Format›Font > Bold' }).args.path, ['Format', 'Font', 'Bold'])
  // Over MCP a path given as one string walks the menu bar as the same path given as a list does.
  const walked = async (path: unknown) => {
    const helper = new ScriptedHelper()
    const rt = await createRuntime({ helper, policyPath: POLICY })
    helper.tree = fields => readMenuBar('e1 AXMenuBarItem "File"\n  e2 AXMenuItem "Delete"', fields)
    const result = await callTool(rt, 'desktop_intent', { window: 11, verb: 'menu', path, strategy: 'ax' }) as { ok: boolean }
    await rt.session.close()
    return [result.ok, helper.of('act').map(f => f.target)]
  }
  assert.deepEqual(await walked('File › Delete'), await walked(['File', 'Delete']))
  assert.equal((await walked('File›Delete'))[0], true)
})

test('AX waits ignore stale hits and surface headers, return fresh matches, and stop a batch on timeout', async () => {
  const helper = new ScriptedHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY })
  const match = { text: 'e7 AXButton "Most stars"', refs: 1, cached: false }
  helper.tree = () => {
    switch (helper.of('ax_tree').length) {
      case 1: return { ...match, cached: true }
      case 2: return { text: 'open surfaces:\ne5 AXMenu ""', refs: 0, cached: false }
      default: return match
    }
  }
  const wait = toolCall(['ax'], { window: '11', query: 'Most stars', 'wait-ms': '5000' })
  const reply = await callTool(rt, wait.name, wait.args) as any
  assert.deepEqual([reply.text, reply.reads, reply.cached], [match.text, 3, false])
  assert.ok(helper.of('ax_tree').every(f => f.fresh === true && f.query === 'Most stars' && !('waitMs' in f)))
  // The last look is taken when the time is up, so what shows late in the budget is found, not timed out a rest early.
  helper.calls = []
  helper.tree = () => helper.of('ax_tree').length < 2 ? { text: '', refs: 0, cached: false } : match
  assert.equal((await callTool(rt, wait.name, { ...wait.args, waitMs: 120 }) as any).reads, 2)
  helper.tree = () => ({ text: '… incomplete', refs: 0, truncated: true, timed_out: true })
  const batch = await new McpServer(rt).handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
    name: 'desktop_batch', arguments: { steps: [
      { tool: 'desktop_ax', args: { window: 11, role: 'heading', waitMs: 0 } },
      { tool: 'desktop_act', args: { window: 11, act: 'keys', keys: ['return'] } },
    ] },
  } })
  const { isError, structuredContent } = batch!.result as any
  assert.deepEqual([isError, structuredContent.failedAt, structuredContent.stopped, helper.of('act').length], [true, 0, true, 0])
  const error = structuredContent.results[0].error
  assert.deepEqual([error.code, error.detail.reads, error.detail.truncated], ['timeout', 1, true])
  assert.equal((await callTool(rt, 'desktop_ax', { window: 11 }) as any).timedOut, true)
  const before = helper.calls.length
  for (const bad of [{ waitMs: -1 }, { waitMs: 30001 }, { waitMs: '100' }, { query: ' ' }, { skeleton: true }]) {
    await assert.rejects(callTool(rt, wait.name, { ...wait.args, ...bad }), (e: any) => e.code === 'bad_request')
  }
  assert.equal(helper.calls.length, before)
  rt.session.close()
})

test('an AX gone wait holds only on a fresh, complete read with no match, and a timeout says what is still there', async () => {
  const helper = new ScriptedHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY })
  const wait = toolCall(['ax'], { window: '11', query: 'Saving', gone: true, 'wait-ms': '5000' })
  assert.deepEqual(wait, { name: 'desktop_ax', args: { window: 11, query: 'Saving', gone: true, waitMs: 5000 } })
  const still = { text: 'e7 AXStaticText "Saving..."', refs: 1, cached: false }
  const none = { text: '', refs: 0, cached: false, generation: 4 }
  // Still there on the first look, gone on the second: the wait ends there, long before its budget.
  helper.tree = () => helper.of('ax_tree').length < 2 ? still : none
  const reply = await callTool(rt, wait.name, wait.args) as any
  assert.deepEqual([reply.gone, reply.refs, reply.text, reply.reads, reply.generation, reply.windowClosed, reply.neverSeen], [true, 0, '', 2, 4, undefined, undefined])
  assert.ok(reply.waitedMs >= 100 && reply.waitedMs < 4000, String(reply.waitedMs))
  // Every look is fresh and small: while the element is there, one line of it is enough.
  assert.ok(helper.of('ax_tree').every(f => f.fresh === true && f.query === 'Saving' && f.max_bytes === 1024 && !('gone' in f) && !('waitMs' in f)))
  await callTool(rt, wait.name, { ...wait.args, maxBytes: 4096 })
  assert.equal(helper.of('ax_tree').at(-1)!.max_bytes, 4096, 'a byte budget the caller gave is kept')
  // A wait that has seen no match says so. With no time to look again, the one look answers.
  helper.calls = []
  helper.tree = () => none
  const once = await callTool(rt, wait.name, { ...wait.args, waitMs: 0 }) as any
  assert.deepEqual([once.gone, once.neverSeen, once.reads, helper.of('ax_tree').length], [true, true, 1, 1])
  // The element shows in the tree a moment after the wait began: the second look finds it, and the wait is on.
  helper.calls = []
  helper.tree = () => helper.of('ax_tree').length === 2 ? still : none
  const trailing = await callTool(rt, wait.name, wait.args) as any
  assert.deepEqual([trailing.gone, trailing.neverSeen, trailing.reads], [true, undefined, 3])
  // A look that finds nothing proves nothing when it was cached, cut, timed out or left a menu bar host unread.
  for (const partial of [{ cached: true }, { truncated: true }, { timed_out: true }, { status_hosts_skipped: 1 }]) {
    helper.tree = () => ({ ...none, ...partial })
    await assert.rejects(callTool(rt, wait.name, { ...wait.args, waitMs: 0 }), (e: any) => {
      assert.deepEqual([e.code, e.retryable, e.detail.reads, 'still' in e.detail, 'matches' in e.detail], ['timeout', true, 1, false, false], JSON.stringify(partial))
      assert.match(e.message, /cannot show that it is gone/)
      return true
    })
  }
  // A read lists what is in view. Rows of a long list that it did not read are counted in the answer: the element
  // may be among them, which is not the same as gone.
  helper.tree = () => ({ text: '… at least 40 more elements not listed; scroll, or use query or ref\n', refs: 0, cached: false, omitted: 40 })
  const below = await callTool(rt, wait.name, { ...wait.args, waitMs: 0 }) as any
  assert.deepEqual([below.gone, below.omitted, below.truncated], [true, 40, false])
  assert.equal(((await callTool(rt, 'desktop_ax', { window: 11, query: 'Saving' })) as any).omitted, 40, 'a plain read says so too')
  // So is what lies outside the visible part of the window, where the helper counts it: an element that a page
  // scrolled away is gone from the read, and the answer says how much the read did not search.
  helper.tree = () => ({ text: '… at least 150 elements out of view not searched; scroll, or search with offscreen\n', refs: 0, cached: false, offscreen: 150 })
  const away = await callTool(rt, wait.name, { ...wait.args, waitMs: 0 }) as any
  assert.deepEqual([away.gone, away.offscreen, 'omitted' in away], [true, 150, false])
  helper.tree = () => none
  const bare = await callTool(rt, wait.name, { ...wait.args, waitMs: 0 }) as object
  assert.deepEqual(['omitted' in bare, 'offscreen' in bare], [false, false], 'nothing left out, nothing said')
  // Time up with the element there: the refusal carries the lines, so no second read is needed to see what stayed.
  helper.tree = () => ({ text: 'e7 AXStaticText "Saving..."\ne9 AXStaticText "Saving a copy"', refs: 2, cached: false })
  await assert.rejects(callTool(rt, wait.name, { ...wait.args, waitMs: 0 }), (e: any) => {
    assert.deepEqual([e.code, e.retryable, e.detail], ['timeout', true, { window: 11, reads: 1, waitedMs: e.detail.waitedMs, truncated: false, matches: 2, still: 'e7 AXStaticText "Saving..."\ne9 AXStaticText "Saving a copy"' }])
    assert.equal(e.message, 'A matching element was still there when the AX wait budget ended.')
    return true
  })
  // A widget that is collapsed, not removed, is still in the tree. It is not called gone, and the refusal says why it may look so.
  helper.tree = () => ({ text: 'e41 AXTextArea "Search orders" value="rolls" press,menu disabled @380,64 160×1 in Group "Search bar"', refs: 1, cached: false })
  await assert.rejects(callTool(rt, 'desktop_ax', { window: 11, role: 'AXTextArea', gone: true, waitMs: 0 }), (e: any) => {
    assert.deepEqual([e.code, e.detail.matches, e.detail.collapsed], ['timeout', 1, true])
    assert.match(e.message, /still there .* at most one point high or wide, so it may be hidden rather than removed/)
    return true
  })
  // With one match of a size to be seen, nothing is said about hiding.
  helper.tree = () => ({ text: 'e41 AXTextArea "Search orders" value="rolls" press,menu disabled @380,64 160×1 in Group "Search bar"\ne52 AXTextArea "Notes" press focused @20,120 300×80', refs: 2, cached: false })
  await assert.rejects(callTool(rt, 'desktop_ax', { window: 11, role: 'AXTextArea', gone: true, waitMs: 0 }), (e: any) => {
    assert.deepEqual([e.message, e.detail.matches, 'collapsed' in e.detail], ['A matching element was still there when the AX wait budget ended.', 2, false])
    return true
  })
  // In a batch the wait is a gate: the act after it runs once the sheet has gone, and not at all when it stays.
  const steps = [{ tool: 'desktop_ax', args: { window: 11, role: 'AXSheet', gone: true, wait_ms: 0 } }, { tool: 'desktop_act', args: { window: 11, act: 'keys', keys: ['return'] } }]
  helper.tree = () => none
  const passed = await callTool(rt, 'desktop_batch', { steps }) as any
  assert.deepEqual([passed.ok, passed.results[0].result.gone, passed.results[0].result.neverSeen, helper.of('act').length], [true, true, true, 1])
  assert.deepEqual(passed.unverified, [0, 1], 'the wait never saw a sheet: its step is listed, beside the keys whose effect is not known')
  helper.tree = () => ({ text: 'open surfaces:\ne2 AXSheet "" @0,22 480×300\ne2 AXSheet "" @0,22 480×300', refs: 1, cached: false })
  const held = await new McpServer(rt).handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'desktop_batch', arguments: { steps } } })
  const { isError, structuredContent } = held!.result as any
  assert.deepEqual([isError, structuredContent.failedAt, structuredContent.stopped, structuredContent.results[0].error.code, structuredContent.results[0].error.detail.matches, helper.of('act').length], [true, 0, true, 'timeout', 1, 1])
  assert.equal(structuredContent.results[0].error.detail.still, 'e2 AXSheet "" @0,22 480×300', 'the match, without the open surfaces a read lists first')
  // gone is a wait: without a budget, with a value that is not a switch or with nothing to look for, nothing is read.
  const before = helper.calls.length
  for (const bad of [{ waitMs: undefined }, { gone: 'yes' }, { gone: 1 }, { query: undefined }, { skeleton: true }]) {
    await assert.rejects(callTool(rt, wait.name, { ...wait.args, ...bad }), (e: any) => e.code === 'bad_request', JSON.stringify(bad))
  }
  assert.equal(helper.calls.length, before)
  assert.equal(((await callTool(rt, 'desktop_ax', { window: 11, query: 'Saving', gone: false })) as any).gone, undefined, 'gone: false is a plain read')
  // A page's outline lists controls, headings and labels only: text missing from it was never there to go.
  const headless = await createRuntime({ socket: 'off', cdpUrl: 'ws://127.0.0.1:9/devtools/page/x', policyPath: POLICY })
  await assert.rejects(callTool(headless, 'desktop_ax', { window: -1, query: 'Saving', gone: true, waitMs: 0 }), (e: any) => e.code === 'bad_request' && /outline/.test(e.message))
  headless.session.close()
  assert.equal((TOOLS.find(t => t.name === 'desktop_ax')!.inputSchema.properties.gone as { type: string }).type, 'boolean')
  assert.match((await run('help')).out, /\[--wait-ms n\] \[--gone\]/)
  rt.session.close()
})

test('a batch refuses a wait written on the step when the step is not for a new window: it would not wait', async () => {
  const { helper, rt } = await runtime()
  const key = { tool: 'desktop_act', args: { act: 'keys', window: 11, keys: ['return'] } }
  const said = async (...steps: object[]) => { const e = await refusal(callTool(rt, 'desktop_batch', { steps })); assert.equal(e.code, 'bad_request'); return e.message }
  const where = 'waitMs on a step is the wait for window "$new" or "$opened", which this step does not ask for'
  const inArgs = `${where}. A wait for a match or a listing goes in args`
  // A listing and a read take their wait in args. Beside tool and args it was dropped: the step looked once, and the
  // batch went on to the next act as if it had waited.
  assert.equal(await said({ tool: 'desktop_windows', args: { app: 'Mail', titleContains: 'export' }, waitMs: 5000 }, key), `steps[0]: ${inArgs}`)
  assert.equal(await said(key, { tool: 'desktop_windows', args: { app: 'Mail', gone: true }, waitMs: 5000 }, key), `steps[1]: ${inArgs}`)
  assert.equal(await said(key, { tool: 'desktop_ax', args: { window: 11, query: 'Saving', gone: true }, waitMs: 5000 }, key), `steps[1]: ${inArgs}`)
  assert.equal(await said({ tool: 'desktop_ax', args: { window: 11, query: 'Saved' }, waitMs: 5000 }, key), `steps[0]: ${inArgs}`)
  // Written both ways, the step's is still one that nothing reads.
  assert.equal(await said({ tool: 'desktop_windows', args: { app: 'Mail', titleContains: 'export', waitMs: 200 }, waitMs: 5000 }, key), `steps[0]: ${inArgs}`)
  // A tool with no wait of its own is told only what the step's is for.
  assert.equal(await said(key, { tool: 'desktop_look', args: { window: 11 }, waitMs: 500 }), `steps[1]: ${where}`)
  assert.equal(await said({ ...key, waitMs: 0 }), `steps[0]: ${where}`)
  assert.deepEqual([helper.calls, rt.session.leases.all()], [[], []], 'no step of any of them ran')
  // With no budget anywhere, gone says where one goes.
  for (const [tool, args] of [['desktop_ax', { window: 11, query: 'Saving', gone: true }], ['desktop_windows', { app: 'Mail', gone: true }]] as const) {
    assert.match((await refusal(callTool(rt, tool, args))).message, /^gone is a wait: give waitMs beside it, /, tool)
  }
  // In args the wait is the tool's, and it holds the batch: the key after it is not sent.
  const held = await callTool(rt, 'desktop_batch', { steps: [{ tool: 'desktop_windows', args: { app: 'Mail', titleContains: 'export', waitMs: 0 } }, key] }) as any
  assert.deepEqual([held.ok, held.failedAt, helper.of('act').length], [false, 0, 0])
  await rt.session.close()
})

test('a gone wait that has not seen its match goes on looking for a second before it says so, and a batch lists that step', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const helper = new ScriptedHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY, caller: 'tester' })
  const still = { text: 'e7 AXStaticText "Saving..."', refs: 1, cached: false }
  const none = { text: '', refs: 0, cached: false }
  const gone = { window: 11, query: 'Saving', gone: true, waitMs: 8000 }
  const ax = (args: Record<string, unknown>) => onClock(t, callTool(rt, 'desktop_ax', args)) as Promise<any>
  const at = () => Date.now()
  // How long a wait that has seen no match goes on looking: the session's own figure.
  const { NEVER_SEEN_MS } = await import('../../core/src/router/session.ts')
  assert.equal(NEVER_SEEN_MS, 1000)

  // Nothing ever matches. The wait looks every 150 ms for that second and once more when it is up, then says so.
  helper.tree = () => none
  const unseen = await ax(gone)
  assert.deepEqual([unseen.gone, unseen.neverSeen, unseen.waitedMs, unseen.reads], [true, true, NEVER_SEEN_MS, 8])
  // A budget below the second ends the looking when it ends.
  const short = await ax({ ...gone, waitMs: 400 })
  assert.deepEqual([short.gone, short.neverSeen, short.waitedMs, short.reads], [true, true, 400, 4])
  // The status shows 400 ms after the wait began, as after the press that starts the work, and stays 2 s: the wait
  // sees it, and answers when it has gone.
  let began = at()
  helper.tree = () => { const ms = at() - began; return ms >= 400 && ms < 2400 ? still : none }
  const late = await ax(gone)
  assert.deepEqual([late.gone, late.neverSeen, late.waitedMs], [true, undefined, 2400])
  // One that shows after the second is not waited for, and the answer says that the wait never saw it.
  began = at()
  helper.tree = () => at() - began >= 1200 ? still : none
  const missed = await ax(gone)
  assert.deepEqual([missed.gone, missed.neverSeen, missed.waitedMs], [true, true, NEVER_SEEN_MS])
  // A look that could not have found the element is no answer when the second is up: the next whole one is.
  began = at()
  helper.tree = () => at() - began < 1300 ? { ...none, truncated: true } : none
  const cut = await ax(gone)
  assert.deepEqual([cut.gone, cut.neverSeen, cut.waitedMs], [true, true, 1300])

  // A window, the same: none ever listed, one that opens late and closes, one that opens too late.
  const form = { window: 31, bundle: 'com.apple.Mail', app: 'Mail', title: 'Order Form', frame: { x: 0, y: 0, width: 520, height: 420 }, onscreen: true }
  const windows = (args: Record<string, unknown>) => onClock(t, callTool(rt, 'desktop_windows', args)) as Promise<any>
  const closes = { app: 'Mail', titleContains: 'order form', gone: true, waitMs: 8000 }
  helper.calls = []
  const never = await windows(closes)
  assert.deepEqual([never.windows, never.gone, never.neverSeen, never.waitedMs, helper.of('windows').length], [[], true, true, NEVER_SEEN_MS, 8])
  assert.deepEqual(await windows({ ...closes, waitMs: 400 }).then(r => [r.gone, r.neverSeen, r.waitedMs]), [true, true, 400])
  setTimeout(() => { helper.extraWindows = [form] }, 400)
  setTimeout(() => { helper.extraWindows = [] }, 2400)
  const closed = await windows(closes)
  assert.deepEqual([closed.windows, closed.gone, closed.neverSeen, closed.waitedMs], [[], true, undefined, 2400])
  setTimeout(() => { helper.extraWindows = [form] }, 1200)
  const tooLate = await windows(closes)
  assert.deepEqual([tooLate.gone, tooLate.neverSeen, tooLate.waitedMs], [true, true, NEVER_SEEN_MS])
  await onClock(t, new Promise(resolve => setTimeout(resolve, 300)))
  // Time up, to the millisecond: the last look is taken when the budget ends, and the refusal has what it found.
  const stayed = await refusal(windows({ ...closes, waitMs: 2000 }))
  assert.deepEqual([stayed.code, stayed.detail!.waitedMs, (stayed.detail!.windows as { window: number }[]).map(w => w.window)], ['timeout', 2000, [31]])
  helper.extraWindows = []
  const absent = await refusal(windows({ app: 'Mail', titleContains: 'order form', waitMs: 2000 }))
  assert.deepEqual([absent.code, absent.detail], ['timeout', { waitedMs: 2000, windows: [] }])

  // The Screen Recording grant goes during a gone wait: titles stop coming, and with them the windows of a hidden
  // app. The wait ends on that, not on a list it can no longer trust.
  helper.extraWindows = [form]
  const granted = helper.state.bind(helper)
  setTimeout(() => { helper.state = () => ({ ...granted(), hello: { grants: { ax: true, screen: false } } }); helper.extraWindows = [] }, 400)
  const dark = await refusal(windows({ app: 'Mail', gone: true, waitMs: 8000 }))
  assert.deepEqual([dark.code, dark.detail], ['no_grant', { grant: 'screen_recording' }])
  helper.state = granted
  // In a batch: a key, the wait, a key. The status shows 400 ms after the first key and stays 2 s. The second key
  // goes out when the status has gone, not before it showed.
  const sent: number[] = []
  let pressed: number | undefined
  helper.act = f => { pressed ??= at(); sent.push(at() - pressed); return { method_used: f.method ?? 'auto', effect: 'changed' } }
  helper.tree = () => { const ms = pressed === undefined ? -1 : at() - pressed; return ms >= 400 && ms < 2400 ? still : none }
  const key = { tool: 'desktop_act', args: { act: 'keys', window: 11, keys: ['return'] } }
  const steps = [key, { tool: 'desktop_ax', args: gone }, key]
  const batch = await onClock(t, callTool(rt, 'desktop_batch', { steps })) as any
  assert.deepEqual([batch.ok, batch.completed, batch.unverified, batch.results[1].result.gone, batch.results[1].result.neverSeen], [true, 3, undefined, true, undefined])
  assert.ok(sent[1]! >= 2400 && sent[1]! < 2700, `the second key went out ${sent[1]} ms after the first`)
  // The status never shows: the wait gives up looking after the second, the batch goes on, and the step is listed.
  sent.length = 0
  pressed = undefined
  helper.tree = () => none
  const blind = await onClock(t, callTool(rt, 'desktop_batch', { steps })) as any
  assert.deepEqual([blind.ok, blind.completed, blind.unverified, blind.results[1].result.neverSeen], [true, 3, [1], true])
  assert.ok(sent[1]! >= NEVER_SEEN_MS && sent[1]! < NEVER_SEEN_MS + 300, `the second key went out ${sent[1]} ms after the first`)
  const unlisted = await onClock(t, callTool(rt, 'desktop_batch', { steps: [key, { tool: 'desktop_windows', args: closes }, key] })) as any
  assert.deepEqual([unlisted.ok, unlisted.unverified, unlisted.results[1].result.neverSeen], [true, [1], true])
  rt.session.close()
})

test('a wait its caller cancels ends there: it reads no more, and a batch does not go on', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const helper = new ScriptedHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY, caller: 'tester' })
  helper.tree = () => ({ text: 'e7 AXStaticText "Saving..."', refs: 1, cached: false })
  const key = { tool: 'desktop_act', args: { act: 'keys', window: 11, keys: ['return'] } }
  const waits: [string, Record<string, unknown>, string][] = [
    ['desktop_ax', { window: 11, query: 'Saving', gone: true, waitMs: 8000 }, 'ax_tree'],
    ['desktop_ax', { window: 11, query: 'Saved', role: 'AXButton', waitMs: 8000 }, 'ax_tree'],
    ['desktop_windows', { app: 'Mail', titleContains: 'order form', waitMs: 8000 }, 'windows'],
    ['desktop_windows', { app: 'Mail', gone: true, waitMs: 8000 }, 'windows'],
  ]
  for (const [tool, args, op] of waits) {
    if (args.query === 'Saved') helper.tree = () => ({ text: '', refs: 0, cached: false })
    // Cancelled 400 ms into its 8 s: the wait is refused there and then, and the helper hears nothing more.
    helper.calls = []
    const cancel = new AbortController()
    setTimeout(() => cancel.abort(), 400)
    const began = Date.now()
    const ended = await refusal(onClock(t, callTool(rt, tool, args, cancel.signal)))
    assert.deepEqual([ended.code, ended.retryable, ended.detail?.reason, ended.detail?.waitedMs, Date.now() - began], ['stopped', true, 'cancelled', 400, 400], JSON.stringify(args))
    const looks = helper.of(op).length
    assert.equal(looks, 3, 'the looks at 0, 150 and 300 ms')
    await onClock(t, new Promise(resolve => setTimeout(resolve, 1000)))
    assert.equal(helper.of(op).length, looks, 'and none after it was cancelled')
    // Cancelled before it began, it does not look at all.
    helper.calls = []
    assert.equal((await refusal(callTool(rt, tool, args, cancel.signal))).code, 'stopped')
    assert.deepEqual(helper.calls, [])
    // As a step, it ends the batch: the key after it is not sent.
    const again = new AbortController()
    setTimeout(() => again.abort(), 400)
    const batch = await onClock(t, callTool(rt, 'desktop_batch', { steps: [{ tool, args }, key] }, again.signal)) as any
    assert.deepEqual([batch.ok, batch.failedAt, batch.results[0].error.code, batch.results[0].error.detail.reason, helper.of('act').length], [false, 0, 'stopped', 'cancelled', 0], JSON.stringify(args))
  }
  // A call nobody cancels is not changed by being able to be.
  helper.tree = () => ({ text: '', refs: 0, cached: false })
  const live = new AbortController()
  assert.equal(((await callTool(rt, 'desktop_ax', { window: 11, query: 'Saving', gone: true, waitMs: 0 }, live.signal)) as any).gone, true)
  rt.session.close()
})

test('a cancelled tools/call ends a wait that is in flight', async t => {
  const helper = new ScriptedHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY, caller: 'tester' })
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  helper.tree = () => ({ text: 'e7 AXStaticText "Saving..."', refs: 1, cached: false })
  for (const [name, args, op] of [['desktop_ax', { window: 11, query: 'Saving', gone: true, waitMs: 8000 }, 'ax_tree'], ['desktop_windows', { app: 'Mail', titleContains: 'order form', waitMs: 8000 }, 'windows']] as const) {
    helper.calls = []
    const server = new McpServer(rt)
    const began = Date.now()
    const pending = server.handle({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name, arguments: args } })
    setTimeout(() => { void server.handle({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 7, reason: 'the person stopped the turn' } }) }, 400)
    assert.equal(await onClock(t, pending), undefined, 'a cancelled request gets no reply')
    assert.ok(Date.now() - began < 1000, `${name} ended ${Date.now() - began} ms after it began`)
    const looks = helper.of(op).length
    await onClock(t, new Promise(resolve => setTimeout(resolve, 1000)))
    assert.equal(helper.of(op).length, looks, `${name} looked again after it was cancelled`)
  }
  rt.session.close()
})

test('in a batch a step whose expect a stop kept from being checked says that stop, and the batch ends there, told to go on or not', async () => {
  for (const continueOnError of [false, true]) {
    const helper = new EventfulHelper()
    // What the check waits for never shows, so it waits until the stop comes: 60 ms after the press went.
    helper.tree = () => ({ refs: 0, text: '' })
    let timer: ReturnType<typeof setTimeout> | undefined
    helper.act = f => { timer ??= setTimeout(() => { helper.hello = { ...helper.hello, armed: false }; helper.emit({ event: 'stop_key', reason: 'key' }) }, 60); return { method_used: f.method ?? 'auto' } }
    const rt = await createRuntime({ helper, policyPath: POLICY, caller: 'tester' })
    const steps = [
      { tool: 'desktop_act', args: { act: 'press', window: 11, target: 'ref:e3', expect: { ax: { exactName: 'Sent', exists: true }, waitMs: 2_000 } } },
      // Neither of the steps after it is keys for what the press was to open: those would end the batch by themselves.
      { tool: 'desktop_ax', args: { window: 12 } },
      { tool: 'desktop_act', args: { act: 'press', window: 12, target: 'ref:e3' } },
    ]
    const began = performance.now()
    const batch = await callTool(rt, 'desktop_batch', { steps, ...(continueOnError ? { continueOnError } : {}) }) as any
    const took = performance.now() - began
    clearTimeout(timer)
    await rt.session.close()
    // The step says the stop, by its code and its reason, and that its input went: not a check that was not made.
    const stopped = { code: 'stopped', retryable: false, detail: { reason: 'all_stopped', expect: 'not_checked' },
      message: 'Screen control is stopped. The user can re-arm it. The press had been delivered by auto before the stop and its expect was not checked: read the window before sending more input' }
    assert.deepEqual([batch.results[0].result.error, batch.results[0].result.sent, batch.results[0].result.verification.reason], [stopped, true, 'not_held'], `continueOnError ${continueOnError}`)
    // The batch ends there, as at any check that could not be made: the read and the press after it were planned
    // for what the first press was to do, and neither ran.
    assert.deepEqual([batch.ok, batch.completed, batch.total, batch.failedAt, batch.stopped, batch.results.length], [false, 0, 3, 0, true, 1], `continueOnError ${continueOnError}`)
    // It was a person's stop that ended it, and no client's cancel.
    assert.equal('cancelled' in batch, false, `continueOnError ${continueOnError}`)
    assert.deepEqual([helper.of('act').map(a => a.act), helper.of('ax_tree').filter(t => t.window === 12).length], [['press'], 0], `continueOnError ${continueOnError}`)
    assert.ok(took < 1_500, 'the wait ended at the stop, not at its limit')
  }
  // The help and the skill say it where they say what an expect answers, and the help where it lists what ends a
  // batch that was told to go on.
  const help = (await run('help')).out.replace(/\s+/g, ' ')
  for (const words of ['a stop that ended the hold on the window before the check is error stopped, with the stop\'s reason and detail.expect not_checked: the input went (sent true), and a batch ends there.',
    'focus_changed, an expect that a stop kept from being checked (detail.expect not_checked), a count in typedChars']) assert.ok(help.includes(words), words)
  assert.ok(skillSource.includes('A stop that ended the hold on the window before the check is not that error: it is `stopped` with the stop\'s reason and `error.detail.expect: "not_checked"`, the input went (`sent: true`), and a batch ends there.'))
})

test('a batch its client cancelled with steps still to run is not ok and says that it was cancelled, and the step the cancel ended is not looked at for what is in the way: the helper is asked nothing more', async () => {
  const type = (text: string) => ({ tool: 'desktop_act', args: { act: 'type', window: 11, text } })
  const read = { tool: 'desktop_ax', args: { window: 11 } }
  // Cancelled as the reply of an act comes home.
  const cancelledAfter = async (steps: object[]) => {
    const helper = new ScriptedHelper()
    const rt = await createRuntime({ helper, policyPath: POLICY, caller: 'tester' })
    const cancel = new AbortController()
    helper.act = f => { cancel.abort(); return { method_used: f.method ?? 'auto' } }
    const batch = await callTool(rt, 'desktop_batch', { steps }, cancel.signal) as any
    await rt.session.close()
    return { batch, typed: helper.of('act').map(a => a.text) }
  }
  // Between two steps: no step failed, and two were not run.
  const between = await cancelledAfter([type('one'), read, type('two')])
  assert.deepEqual([between.batch.ok, between.batch.completed, between.batch.total, between.batch.failedAt, between.batch.stopped, between.batch.cancelled, between.batch.results.length, between.typed],
    [false, 1, 3, undefined, true, true, 1, ['one']])
  // A batch whose last step had run when the cancel came did all it was asked, and says nothing of it.
  const last = await cancelledAfter([type('one')])
  assert.deepEqual([last.batch.ok, last.batch.completed, last.batch.total, 'stopped' in last.batch, 'cancelled' in last.batch], [true, 1, 1, false, false])
  // Cancelled inside a step that waits.
  const helper = new ScriptedHelper()
  helper.tree = () => ({ refs: 0, text: '' })
  const rt = await createRuntime({ helper, policyPath: POLICY, caller: 'tester' })
  const cancel = new AbortController()
  const waiting = callTool(rt, 'desktop_batch', { steps: [{ tool: 'desktop_ax', args: { window: 11, query: 'never there', waitMs: 20_000 } }, type('never typed')] }, cancel.signal) as Promise<any>
  await new Promise(resolve => setTimeout(resolve, 40))
  const asked = helper.calls.length
  cancel.abort()
  const ended = await waiting
  assert.deepEqual([ended.ok, ended.completed, ended.failedAt, ended.stopped, ended.cancelled, ended.results.map((r: any) => [r.error?.code, r.error?.detail?.reason])],
    [false, 0, 0, true, true, [['stopped', 'cancelled']]])
  // The step the cancel ended says the cancel and is not looked at for what is in the way: that look asks the helper.
  assert.deepEqual(helper.calls.slice(asked).map(c => c.op), [], 'nothing is asked of the helper after the cancel')
  await rt.session.close()
})

test('an AX gone wait takes a closed window for gone, not one it cannot read, and a locked screen ends any wait at once', async () => {
  const helper = new ScriptedHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY })
  const dialog = { window: 21, bundle: 'com.apple.Mail', app: 'Mail', title: 'Export orders', frame: { x: 0, y: 0, width: 460, height: 300 }, onscreen: true }
  const writing = { text: 'e4 AXStaticText "Writing 14 orders"', refs: 1, cached: false }
  const args = { window: 21, query: 'Writing', gone: true, waitMs: 5000 }
  // The dialog closes after the first look: the next read is refused, and a fresh look at the window finds none.
  helper.extraWindows = [dialog]
  helper.tree = () => {
    if (helper.of('ax_tree').length < 2) return writing
    helper.extraWindows = []
    throw new ScreenRefusal('no_window', 'window 21 is gone')
  }
  const closed = await callTool(rt, 'desktop_ax', args) as any
  assert.deepEqual([closed.gone, closed.windowClosed, closed.window, closed.refs, closed.text, closed.reads, closed.neverSeen], [true, true, 21, 0, '', 2, undefined])
  assert.ok(closed.waitedMs < 4000, String(closed.waitedMs))
  // A window that was never there is a wrong number, not something that went.
  await assert.rejects(callTool(rt, 'desktop_ax', { ...args, window: 99 }), refusedAs('no_window'))
  // Still listed but unreadable (closing, or its app is not answering) is not gone: the wait looks again, and says so when time is up.
  helper.extraWindows = [dialog]
  helper.calls = []
  helper.tree = () => { throw new ScreenRefusal('no_window', 'Mail exposes no accessibility window for 21') }
  await assert.rejects(callTool(rt, 'desktop_ax', { ...args, waitMs: 400 }), (e: any) => {
    assert.deepEqual([e.code, e.retryable, e.detail.window, e.detail.reason, e.detail.reads >= 2], ['timeout', true, 21, 'no_window', true])
    assert.match(e.message, /could not be read.*exposes no accessibility window/)
    return true
  })
  // A wait for something to appear is as before: the refusal of a read is its answer, at once.
  helper.calls = []
  await assert.rejects(callTool(rt, 'desktop_ax', { window: 21, query: 'Writing', waitMs: 5000 }), refusedAs('no_window'))
  assert.equal(helper.of('ax_tree').length, 1)
  // The screen locks during a wait: the wait ends with that refusal there and then, whichever way it was waiting.
  for (const gone of [false, true]) {
    helper.calls = []
    helper.tree = () => {
      if (helper.of('ax_tree').length > 1) throw new ScreenRefusal('locked', 'the screen is locked or asleep')
      return gone ? writing : { text: '', refs: 0, cached: false }
    }
    const started = Date.now()
    await assert.rejects(callTool(rt, 'desktop_ax', { window: 21, query: 'Writing', waitMs: 20000, gone }), refusedAs('locked'))
    assert.ok(Date.now() - started < 5000, 'long before the budget ran out')
    assert.equal(helper.of('ax_tree').length, 2)
  }
  rt.session.close()
})

test('an AX gone wait asks the helper for the one window when a read is refused, and takes its answer', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  // The shipped helper answers for one window by its number. The fakes above answer nothing, so a wait there reads the list.
  class OneWindowHelper extends ScriptedHelper {
    info: (window: number) => HelperReply = () => ({})
    override async request(op: string, fields: Record<string, unknown> = {}): Promise<HelperReply> {
      if (op !== 'window_info') return super.request(op, fields)
      this.calls.push({ op, fields })
      return this.info(Number(fields.window))
    }
  }
  const helper = new OneWindowHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY })
  const dialog = { window: 21, bundle: 'com.apple.Mail', app: 'Mail', title: 'Export orders', frame: { x: 0, y: 0, width: 460, height: 300 }, onscreen: true }
  const writing = { text: 'e4 AXStaticText "Writing 14 orders"', refs: 1, cached: false }
  const wait = (waitMs = 5000) => onClock(t, callTool(rt, 'desktop_ax', { window: 21, query: 'Writing', gone: true, waitMs })) as Promise<any>
  const listed = (): HelperReply => ({ window: dialog })
  const closed = (window: number): HelperReply => { throw new ScreenRefusal('no_window', `there is no window ${window}`) }
  const asked = () => [helper.of('window_info').map(f => f.window), helper.of('windows').length]

  // The dialog closes after the first look: the read is refused, and the helper says there is no such window.
  helper.info = listed
  helper.tree = () => {
    if (helper.of('ax_tree').length < 2) return writing
    helper.info = closed
    throw new ScreenRefusal('no_window', 'window 21 is gone')
  }
  const shut = await wait()
  assert.deepEqual([shut.gone, shut.windowClosed, shut.window, shut.refs, shut.reads, shut.neverSeen, shut.waitedMs], [true, true, 21, 0, 2, undefined, 150])
  assert.deepEqual(asked(), [[21, 21], 0], 'one look at the window when the wait began, one to tell whether it closed, and no list')

  // Still there but not to be read, as while it closes or its app is not answering: the helper answers for the
  // window, so it has not gone. The wait looks again, and says so when the time is up.
  helper.calls = []
  helper.info = listed
  helper.tree = () => { throw new ScreenRefusal('no_window', 'Mail exposes no accessibility window for 21') }
  await assert.rejects(wait(400), (e: any) => {
    assert.deepEqual([e.code, e.retryable, e.detail], ['timeout', true, { window: 21, reads: 4, waitedMs: 400, reason: 'no_window' }])
    assert.equal(e.message, 'Window 21 is still listed but could not be read when the AX wait budget ended, so the wait cannot tell: Mail exposes no accessibility window for 21')
    return true
  })
  assert.deepEqual(asked(), [[21, 21, 21, 21, 21], 0], 'asked after each refused read, and no list')

  // The helper's refusal of that look is an answer of its own: a screen that locked as the window went is not "gone".
  helper.calls = []
  helper.info = () => { if (helper.of('ax_tree').length) throw new ScreenRefusal('locked', 'the screen is locked or asleep'); return listed() }
  helper.tree = () => { throw new ScreenRefusal('no_window', 'window 21 is gone') }
  await assert.rejects(wait(), refusedAs('locked'))
  assert.equal(helper.of('ax_tree').length, 1)

  // A helper that does not know the op says so, and its list answers instead.
  helper.calls = []
  helper.info = () => { throw new ScreenRefusal('bad_request', 'unknown op "window_info"') }
  helper.extraWindows = [dialog]
  helper.tree = () => {
    if (helper.of('ax_tree').length < 2) return writing
    helper.extraWindows = []
    throw new ScreenRefusal('no_window', 'window 21 is gone')
  }
  const older = await wait()
  assert.deepEqual([older.gone, older.windowClosed, older.reads], [true, true, 2])
  assert.ok(helper.of('windows').length >= 2, 'the list told where the window was, and that it went')
  rt.session.close()
})

test('an exact-name act uses a fresh unique ref and generation, never asks for foreground on ambiguity', async () => {
  const helper = new ScriptedHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY })
  const named = toolCall(['act', 'press'], { window: '11', target: 'name:  Go Back  ' })
  assert.deepEqual(named.args.target, { exactName: 'Go Back' })
  const match = { refs: 1, unique_ref: 'e31', generation: 7, cached: false }
  helper.tree = () => match
  await callTool(rt, named.name, named.args)
  assert.deepEqual(helper.of('ax_tree').map(f => [f.fresh, f.exact_name]), [[true, 'Go Back']])
  assert.deepEqual(helper.of('act').map(f => [f.target, f.generation]), [[{ ref: 'e31' }, 7]])
  for (const bad of [{ refs: 0 }, { refs: 2 }, { unique_ref: undefined }, { truncated: true }, { cached: true }, { timed_out: true }, { generation: undefined }, { status_hosts_skipped: 1 }]) {
    helper.tree = () => ({ ...match, ...bad })
    await assert.rejects(callTool(rt, named.name, { ...named.args, target: { exactName: 'Go Back', role: 'button' }, method: 'foreground' }), (e: any) => e.code === 'stale_ref')
  }
  assert.equal(helper.of('ax_tree').at(-1)!.role, 'button')
  assert.equal(helper.of('act').length, 1)
  assert.equal(helper.of('lease_set').some(f => f.foreground), false)
  assert.match((await run('help')).out, /name:Go Back/)
  assert.ok(TOOLS.find(t => t.name === 'desktop_ax')!.inputSchema.properties.waitMs)
  rt.session.close()
})

test('a named act says which element it found, and tells none from several with the lines of the candidates', async () => {
  const helper = new ScriptedHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY })
  const press = { act: 'press', window: 11, target: 'name:Book' }
  // A ferry timetable with a Book button on every sailing.
  const lines = Array.from({ length: 10 }, (_, i) => `e${40 + i} AXButton "Book" press @700,${90 + i * 30} 60×22`)
  const read = { generation: 7, cached: false, truncated: false }
  helper.tree = () => ({ ...read, text: lines[2], refs: 1, unique_ref: 'e42' })
  const done = await callTool(rt, 'desktop_act', press) as any
  assert.deepEqual(done.found, { ref: 'e42', line: lines[2] }, 'the ref it resolved to and the line it stands on')
  assert.deepEqual(helper.of('act').map(f => f.target), [{ ref: 'e42' }])
  // A batch that leaves out the raw reply keeps it.
  const batch = await callTool(rt, 'desktop_batch', { compact: true, steps: [{ tool: 'desktop_act', args: press }] }) as any
  assert.deepEqual([batch.results[0].result.found.ref, 'raw' in batch.results[0].result], ['e42', false])

  helper.tree = () => ({ ...read, text: lines.join('\n'), refs: 10 })
  const several = await refusal(callTool(rt, 'desktop_act', press))
  assert.deepEqual([several.code, several.message], ['stale_ref', '10 elements are named "Book". Aim at one by its ref, or narrow by role.'])
  assert.deepEqual([several.retryable, several.detail], [false, { window: 11, reason: 'target_ambiguous', matches: 10, truncated: false, candidates: lines.slice(0, 8) }])
  helper.tree = () => ({ ...read, text: lines.slice(0, 2).join('\n'), refs: 2 })
  assert.equal((await refusal(callTool(rt, 'desktop_act', { ...press, target: { exactName: 'Book', role: 'AXButton' } }))).message, '2 elements are named "Book" with role AXButton. Aim at one by its ref.')
  helper.tree = () => ({ ...read, text: '', refs: 0 })
  const none = await refusal(callTool(rt, 'desktop_act', press))
  assert.deepEqual([none.code, none.message, none.detail], ['stale_ref', 'No element is named "Book". An exact name is the whole label, in the same case. Read the window for what is there.', { window: 11, reason: 'target_not_found', matches: 0, truncated: false }])
  assert.equal(none.retryable, false)
  // A read that was cut short cannot say either. It is refused in the words it always was, and they say it was cut.
  helper.tree = () => ({ ...read, text: `${lines[0]}\n… truncated at 8192 bytes; use query, role, ref, or raise maxBytes`, refs: 1, truncated: true })
  const cut = await refusal(callTool(rt, 'desktop_act', press))
  assert.deepEqual([cut.code, cut.message, cut.detail], ['stale_ref', 'No unique AX target: the read was cut short and may not list every match. Read the window and narrow by role or use a ref.', { window: 11, reason: 'target_unknown', matches: 1, truncated: true, candidates: [lines[0]] }])
  // Cut is cut again. A read that ran out of time, or was answered from a cache, may be whole the next time.
  assert.equal(cut.retryable, false)
  for (const flaw of [{ timed_out: true }, { cached: true }]) {
    helper.tree = () => ({ ...read, text: lines[0], refs: 1, ...flaw })
    const unsure = await refusal(callTool(rt, 'desktop_act', press))
    assert.deepEqual([unsure.code, unsure.retryable, unsure.detail?.reason], ['stale_ref', true, 'target_unknown'], JSON.stringify(flaw))
  }
  // The way an intent spells an exact name is not a ref. It is refused with the two spellings an act takes.
  const reads = helper.of('ax_tree').length
  const spelled = await refusal(callTool(rt, 'desktop_act', { ...press, target: 'exactName: Book ' }))
  assert.deepEqual([spelled.code, spelled.message], ['bad_request', 'target: "exactName:" is how desktop_intent spells an exact name. Here it is "name:Book" or {"exactName":"Book"}'])
  // A long name is not said back twice: the refusal stays short, and the spelling is still shown.
  const long = await refusal(callTool(rt, 'desktop_act', { ...press, target: `exactName:${'Book the 07:40 sailing '.repeat(4)}` }))
  assert.equal(long.message, 'target: "exactName:" is how desktop_intent spells an exact name. Here it is "name:..." or {"exactName":"..."}')
  for (const [key, args] of [['to', { act: 'drag', window: 11, target: 'e40', to: 'exactName:Book' }], ['target', { ...press, target: 'exactName: ' }]] as const) {
    assert.match((await refusal(callTool(rt, 'desktop_act', args))).message, new RegExp(`^${key} is \\{ref\\}, `), key)
  }
  // Before anything is asked of the desktop, and before the first step of a batch.
  const late = await refusal(callTool(rt, 'desktop_batch', { steps: [{ tool: 'desktop_act', args: { act: 'type', window: 11, text: 'Harbour' } }, { tool: 'desktop_act', args: { ...press, target: 'exactName:Book' } }] }))
  assert.match(late.message, /^steps\[1\]: target: "exactName:" is how desktop_intent spells an exact name\./)
  assert.equal(helper.of('ax_tree').length, reads)
  assert.equal(helper.of('act').length, 2, 'nothing was pressed for a name that is not one element')
  rt.session.close()
})

test('an act takes the words of an intent target: one element by a name, a text or a role, and the reason when it is none or several', async () => {
  const helper = new ScriptedHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY })
  const save = 'e5 AXButton "Save" press @700,90 60×22', saveAs = 'e6 AXButton "Save as" press @700,120 60×22', volume = 'e9 AXSlider "Volume" value="4" @20,300 200×20'
  const lines = [save, saveAs, volume]
  // Like the helper: a query keeps the lines that hold it, an exact name the one whose whole label it is.
  helper.tree = f => {
    const kept = f.exact_name ? lines.filter(l => l.split('"')[1] === f.exact_name) : lines.filter(l => !f.query || l.toLowerCase().includes(String(f.query).toLowerCase()))
    return { text: kept.join('\n'), refs: kept.length, truncated: false, cached: false, window: 11, generation: 7, ...(f.exact_name && kept.length === 1 ? { unique_ref: kept[0]!.split(' ')[0] } : {}) }
  }
  const press = (target: unknown) => callTool(rt, 'desktop_act', { act: 'press', window: 11, target }) as Promise<any>
  const pressed = () => helper.of('act').map(f => f.target.ref)
  const looked = () => helper.of('ax_tree').map(f => [f.query, f.role, f.fresh, f.exact_name])

  // A name in any case. The label that is the name comes before the one that only holds it, as on an intent.
  const done = await press({ name: 'save' })
  assert.deepEqual([done.found, pressed(), looked()], [{ ref: 'e5', line: save }, ['e5'], [['save', undefined, true, undefined]]])
  // A text, a role beside either, a role alone, and the string spelling.
  assert.deepEqual((await press({ text: 'as', role: 'AXButton' })).found, { ref: 'e6', line: saveAs })
  assert.deepEqual((await press({ role: 'AXSlider' })).found, { ref: 'e9', line: volume })
  assert.deepEqual((await press('text: Save as ')).found, { ref: 'e6', line: saveAs })
  assert.deepEqual(toolCall(['act', 'press'], { window: '11', target: 'text:Save as' }).args.target, { text: 'Save as' })
  assert.deepEqual(toolCall(['act', 'press'], { window: '11', target: '{"name":"save","role":"AXButton","in":"web"}' }).args.target, { name: 'save', role: 'AXButton', in: 'web' })
  assert.deepEqual([pressed(), looked().slice(1)], [['e5', 'e6', 'e9', 'e6'], [['as', 'AXButton', true, undefined], [undefined, 'AXSlider', true, undefined], ['Save as', undefined, true, undefined]]])
  // On an act the string name: is the whole label in the same case, as it always was.
  assert.deepEqual((await press('name:Save')).found, { ref: 'e5', line: save })
  assert.deepEqual(looked().at(-1), [undefined, undefined, true, 'Save'])
  assert.equal((await refusal(press('name:save'))).detail?.reason, 'target_not_found')

  // Several: none is pressed, and the refusal says which way the name is not one element, with their lines.
  const acts = helper.of('act').length
  const several = await refusal(press({ text: 'sav' }))
  assert.deepEqual([several.code, several.retryable, several.message], ['stale_ref', false, '2 AXButton elements match "sav". Aim at one by its ref.'])
  assert.deepEqual(several.detail, { window: 11, reason: 'target_ambiguous', matches: 2, candidates: [save, saveAs] })
  // None.
  const none = await refusal(press({ name: 'Print', role: 'AXButton' }))
  assert.deepEqual([none.code, none.retryable, none.message], ['stale_ref', false, 'No element matches "Print" with role AXButton. A name fits a label or a value that holds it, in any case. Read the window for what is there.'])
  assert.deepEqual(none.detail, { window: 11, reason: 'target_not_found', matches: 0 })
  assert.equal((await refusal(press({ role: 'AXTable' }))).message, 'No element has role AXTable. Read the window for what is there.')
  // No match in a read that fell short is not none: the refusal says that the read may not list every match, and
  // only one that ran out of time is worth the same call again.
  const whole = helper.tree!
  for (const [flaw, retryable] of [[{ truncated: true }, false], [{ timed_out: true }, true]] as const) {
    helper.tree = f => ({ ...whole(f), text: '', refs: 0, ...flaw })
    const unsure = await refusal(press({ name: 'Print' }))
    assert.deepEqual([unsure.code, unsure.retryable, unsure.detail], ['stale_ref', retryable, { window: 11, reason: 'target_unknown', matches: 0, truncated: true }], JSON.stringify(flaw))
  }
  // One match in a read that fell short is not known to be the only one either: nothing is pressed, and the refusal
  // has its line and its ref, by a name, by a text beside a role and by a role alone.
  for (const [flaw, fell, retryable] of [[{ truncated: true }, 'was cut short', false], [{ timed_out: true }, 'ran out of time', true]] as const) {
    helper.tree = f => ({ ...whole(f), ...flaw })
    const one = await refusal(press({ name: 'save as' }))
    assert.deepEqual([one.code, one.retryable, one.message], ['stale_ref', retryable, `One AXButton matches "save as" in a read that ${fell}, so it is not known to be the only one: aim at it by its ref (e6) if it is the one meant, or narrow the name, add a role, or read that part of the window.`], JSON.stringify(flaw))
    assert.deepEqual(one.detail, { window: 11, reason: 'target_unknown', matches: 1, truncated: true, candidates: [saveAs], ref: 'e6' }, JSON.stringify(flaw))
    const beside = await refusal(press({ text: 'as', role: 'AXButton' }))
    assert.deepEqual([beside.message, beside.detail?.ref], [`One AXButton matches "as" in a read that ${fell}, so it is not known to be the only one: aim at it by its ref (e6) if it is the one meant, or narrow the name, or read that part of the window.`, 'e6'], JSON.stringify(flaw))
    const alone = await refusal(press({ role: 'AXSlider' }))
    assert.deepEqual([alone.message, alone.detail], [`One element has role AXSlider in a read that ${fell}, so it is not known to be the only one: aim at it by its ref (e9) if it is the one meant, or add a name, or read that part of the window.`, { window: 11, reason: 'target_unknown', matches: 1, truncated: true, candidates: [volume], ref: 'e9' }], JSON.stringify(flaw))
  }
  helper.tree = whole
  assert.equal(helper.of('act').length, acts)
  // In a batch the step fails with the same error, and the steps after it are not run.
  const batch = await callTool(rt, 'desktop_batch', { steps: [{ tool: 'desktop_act', args: { act: 'press', window: 11, target: { text: 'sav' } } }, { tool: 'desktop_act', args: { act: 'press', window: 11, target: 'e5' } }] }) as any
  assert.deepEqual([batch.ok, batch.failedAt, batch.results[0].error.code, batch.results[0].error.detail.reason, helper.of('act').length], [false, 0, 'stale_ref', 'target_ambiguous', acts])

  // What is not a name: refused before the helper hears of it.
  const reads = helper.of('ax_tree').length
  const said = async (target: unknown, extra: Record<string, unknown> = {}) => { const e = await refusal(callTool(rt, 'desktop_act', { act: 'press', window: 11, target, ...extra })); assert.equal(e.code, 'bad_request', JSON.stringify(target)); return e.message }
  assert.equal(await said({ name: 'Save', ref: 'e5' }), 'target: name goes with role and in and nothing else, and ref was given beside it')
  assert.equal(await said({ name: 'Save', text: 'Save' }), 'target: name goes with role and in and nothing else, and text was given beside it')
  assert.equal(await said({ text: 'Save', point: { x: 1, y: 2 } }), 'target: text goes with role and in and nothing else, and point was given beside it')
  assert.equal(await said({ name: ' ' }), 'target: name, text and role are each a nonempty string')
  assert.equal(await said({ name: 'Save', role: 7 }), 'target: name, text and role are each a nonempty string')
  assert.equal(await said({ role: 'AXButton', in: 'page' }), 'target.in takes "web": only what is inside the window\'s web page')
  assert.equal(await said({ exactName: 'Save', in: 'page' }), 'target.in takes "web": only what is inside the window\'s web page')
  assert.equal(await said({ ref: 'e5', in: 'web' }), 'target.in narrows where a name is looked for: it goes with exactName, name, text or role')
  assert.match(await said('text: '), /^target is \{ref\}, /)
  assert.match((await refusal(callTool(rt, 'desktop_act', { act: 'drag', window: 11, target: 'e5', to: 'text:Save' }))).message, /^to is \{ref\}, /)
  // The other case of an intent's spelling is that spelling too, and not a ref.
  assert.equal(await said('exactname:Save'), 'target: "exactName:" is how desktop_intent spells an exact name. Here it is "name:Save" or {"exactName":"Save"}')
  // A page over DevTools has no tree to look a name up in.
  assert.match(await said({ name: 'Save' }, { method: 'cdp' }), /^a target by name is looked up in the accessibility tree of a window, /)
  assert.equal(helper.of('ax_tree').length, reads)
  // A role beside a ref is not a name: the ref is the aim, as it was.
  await press({ ref: 'e6', role: 'AXButton' })
  assert.deepEqual([pressed().at(-1), helper.of('ax_tree').length], ['e6', reads])
  rt.session.close()
  // The tool text and the help say both spellings, the reasons, and what marks a title bar button's line.
  const tools = Object.fromEntries(TOOLS.map(t => [t.name, t]))
  assert.match((tools.desktop_act!.inputSchema.properties.target as { description: string }).description, /"text:back" or \{name\|text, role\?\} for the one element those words fit, as on desktop_intent\. Either takes in:"web"\.$/)
  assert.match(tools.desktop_intent!.description, /Ambiguous matches return error\.detail\.candidates \(reason target_ambiguous\) before any route is tried\./)
  assert.match(tools.desktop_ax!.description, /running \(a Dock item\)\. titlebar marks the close, minimize, zoom and full screen buttons of the window itself\./)
  const help = (await run('help')).out
  for (const words of [
    'An act also takes the words of a name, as T does: --target text:back, or \'{"name":"back"}\'',
    'One element is acted on. Several, or none, are stale_ref\nwith detail.reason target_ambiguous or target_not_found.',
    'A name by any of these takes "in":"web"',
    'full screen buttons (a read marks their lines titlebar)\nanswer to their whole label only.',
    'They win no tie with another element of that whole name: both are listed, nothing is sent.',
    'scroll_until never takes one for its text.',
  ]) assert.ok(help.includes(words), words)
})

test("a title bar button answers to its whole label alone on an act by words, and wins no tie", async () => {
  const helper = new ScriptedHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY })
  const notice = 'e1 AXStaticText "Sailings today" @40,80 160×18', heading = 'e2 AXHeading "Close" @40,120 60×18'
  const close = 'e3 AXButton "close" press titlebar @8,8 14×14', minimize = 'e4 AXButton "minimize" press titlebar @28,8 14×14'
  let lines = [notice, close, minimize]
  // Like the helper: a query keeps the lines that hold it.
  helper.tree = f => {
    const kept = lines.filter(l => !f.query || l.toLowerCase().includes(String(f.query).toLowerCase()))
    return { text: kept.join('\n'), refs: kept.length, truncated: false, cached: false, window: 11, generation: 7 }
  }
  const press = (target: unknown) => callTool(rt, 'desktop_act', { act: 'press', window: 11, target }) as Promise<any>
  const pressed = () => helper.of('act').map(f => f.target.ref)
  // `Min` is in `minimize` and in nothing else: no element has it. The refusal names the button and lists its line.
  const part = await refusal(press({ name: 'Min' }))
  assert.deepEqual([part.code, part.retryable, part.message], ['stale_ref', false, `No element matches "Min". The title bar's own button "minimize" (e4) only holds those letters, and it answers to its whole label: aim at it by that label or by its ref if it is the one meant.`])
  assert.deepEqual(part.detail, { window: 11, reason: 'target_not_found', matches: 0, candidates: [minimize] })
  // Its whole label, in any case, presses it.
  assert.deepEqual((await press({ name: 'Minimize' })).found, { ref: 'e4', line: minimize })
  // Beside a heading of that whole name the close button wins no tie, and a role says which is meant.
  lines = [heading, close, minimize]
  const tie = await refusal(press({ text: 'Close' }))
  assert.deepEqual([tie.code, tie.message], ['stale_ref', `2 elements have the whole name "Close", the title bar's own button among them, and that button wins no tie. Aim at one by its ref, or add a role.`])
  assert.deepEqual(tie.detail, { window: 11, reason: 'target_ambiguous', matches: 2, candidates: [close, heading] })
  assert.deepEqual((await press({ name: 'close', role: 'AXButton' })).found, { ref: 'e3', line: close })
  assert.deepEqual(pressed(), ['e4', 'e3'])
  rt.session.close()
})

test('a name is looked for in the web page alone where the caller says so, on an act by either kind of name, and a helper that cannot do that is not asked', async () => {
  const helper = new ScriptedHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY })
  const own = 'e2 AXButton "Reload" press @40,40 28×28 in Toolbar "Main"', inPage = 'e7 AXButton "Reload" press @300,200 80×24 in WebArea "Timetable"'
  helper.tree = f => {
    const kept = f.in === 'web' ? [inPage] : [own, inPage]
    return { text: kept.join('\n'), refs: kept.length, truncated: false, cached: false, window: 11, generation: 7, ...(f.exact_name && kept.length === 1 ? { unique_ref: 'e7' } : {}) }
  }
  const press = (target: unknown) => callTool(rt, 'desktop_act', { act: 'press', window: 11, target }) as Promise<any>
  // A helper from before a read of the page alone would read the whole window all the same: refused, nothing read.
  for (const target of [{ name: 'Reload', in: 'web' }, { exactName: 'Reload', in: 'web' }]) {
    const old = await refusal(press(target))
    assert.deepEqual([old.code, old.detail?.reason, helper.of('ax_tree').length, helper.of('act').length], ['unavailable', 'in_unsupported', 0, 0], JSON.stringify(target))
  }
  helper.state = () => ({ connected: true, socket: 'memory', hello: { helper_version: '1.0.0', grants: { ax: true, screen: true }, armed: true, locked: false, capabilities: { ax_web_scope: true } } })
  // In the window the name is two buttons. In the page it is one.
  assert.equal((await refusal(press({ name: 'Reload' }))).detail?.reason, 'target_ambiguous')
  assert.equal((await refusal(press({ exactName: 'Reload' }))).detail?.reason, 'target_ambiguous')
  assert.deepEqual((await press({ name: 'Reload', in: 'web' })).found, { ref: 'e7', line: inPage })
  assert.deepEqual((await press({ exactName: 'Reload', in: 'web' })).found, { ref: 'e7', line: inPage })
  assert.deepEqual(helper.of('ax_tree').map(f => [f.query ?? f.exact_name, f.in]), [['Reload', undefined], ['Reload', undefined], ['Reload', 'web'], ['Reload', 'web']])
  assert.deepEqual(helper.of('act').map(f => f.target), [{ ref: 'e7' }, { ref: 'e7' }])
  rt.session.close()
})

test('an intent target takes exactName in every spelling, and a name that fits several comes back with its candidates', async () => {
  const helper = new ScriptedHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY })
  const lines = ['e10 AXButton "Close" press @328,6 16×16', 'e11 AXButton "Close" press @566,6 16×16', 'e12 AXButton "close" press titlebar @12,13 14×14']
  helper.tree = f => f.exact_name
    ? { text: lines.filter(l => l.includes(`"${f.exact_name}"`)).join('\n'), refs: lines.filter(l => l.includes(`"${f.exact_name}"`)).length, generation: 3, cached: false, truncated: false, ...(f.exact_name === 'close' ? { unique_ref: 'e12' } : {}) }
    : { text: lines.join('\n'), refs: 3, generation: 3, truncated: false }

  // The spellings: JSON on the command line, a string with the key in front, an object over MCP.
  const json = toolCall(['intent', 'click'], { window: '11', target: '{"exactName":"close","role":"AXButton"}' })
  assert.deepEqual(json.args.target, { exactName: 'close', role: 'AXButton' })
  assert.deepEqual(toolCall(['intent', 'click'], { window: '11', target: 'exactName: close ' }).args.target, { exactName: 'close' })
  for (const target of [json.args.target, 'exactName:close', { exactName: 'close' }]) {
    const result = await callTool(rt, 'desktop_intent', { verb: 'click', window: 11, target }) as any
    assert.deepEqual([result.ok, result.backendUsed, result.detail.ref], [true, 'ax', 'e12'], JSON.stringify(target))
  }
  assert.deepEqual(helper.of('ax_tree').map(f => [f.exact_name, f.role, f.fresh]), [['close', 'AXButton', true], ['close', undefined, true], ['close', undefined, true]])
  assert.deepEqual(helper.of('act').map(f => f.target), [{ ref: 'e12' }, { ref: 'e12' }, { ref: 'e12' }])

  // Several: the intent fails with their lines, over MCP as an error result, and presses nothing.
  const server = new McpServer(rt)
  const call = async (args: object) => (await server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'desktop_intent', arguments: { verb: 'click', window: 11, ...args } } }))!.result as any
  const named = await call({ target: 'Close' })
  assert.deepEqual([named.isError, named.structuredContent.error.code, named.structuredContent.error.message], [true, 'not_found', '2 AXButton elements match "Close". Aim at one by its ref.'])
  assert.deepEqual(named.structuredContent.error.detail, { reason: 'target_ambiguous', matches: 2, candidates: lines.slice(0, 2) }, "the title bar's own close button is not one of them")
  assert.equal(named.structuredContent.error.retryable, false)
  const exact = await call({ target: { exactName: 'Close' } })
  assert.deepEqual([exact.isError, exact.structuredContent.error.message, exact.structuredContent.error.detail], [true, '2 elements are named "Close". Aim at one by its ref, or narrow by role.', { reason: 'target_ambiguous', matches: 2, truncated: false, candidates: lines.slice(0, 2) }])
  assert.equal(helper.of('act').length, 3)

  // An exact name is the whole aim: refused beside another, before the helper hears of it, and before step one of a batch.
  const before = helper.calls.length
  const said = async (target: unknown, key = 'target') => { const e = await refusal(callTool(rt, 'desktop_intent', key === 'target' ? { verb: 'click', window: 11, target } : { verb: 'drag', window: 11, from: 'Card', to: target })); assert.equal(e.code, 'bad_request'); return e.message }
  const only = 'exactName goes with role and nothing else. It is the whole label of one element in the accessibility tree'
  for (const target of [{ exactName: 'close', name: 'close' }, { exactName: 'close', ref: 'e12' }, { exactName: 'close', point: { x: 1, y: 2 } }, { exactName: 'close', x: 1, y: 2 }, { exactName: ' ' }, { exactName: 7 }, { exactName: 'close', role: '' }, { exactName: 'close', role: 7 }, 'exactName:', 'exactName:  ']) {
    assert.equal(await said(target), `target: ${only}`, JSON.stringify(target))
  }
  assert.equal(await said({ exactName: 'Done', text: 'Done' }, 'to'), `to: ${only}`)
  // Nor beside a hint: a pointer model would act on the hint, and the name would never be looked up.
  const hinted = 'exactName does not go with hint. A pointer model aims by the hint and never reads the name: leave one of them out'
  assert.equal((await refusal(callTool(rt, 'desktop_intent', { verb: 'click', window: 11, target: 'exactName:close', count: 2, hint: 'the red dot' }))).message, `target: ${hinted}`)
  assert.equal((await refusal(callTool(rt, 'desktop_intent', { verb: 'drag', window: 11, from: 'Card', to: { exactName: 'Done' }, hint: 'the card onto the last column' }))).message, `to: ${hinted}`)
  assert.equal((await refusal(callTool(rt, 'desktop_intent', { verb: 'scroll_until', window: 11, container: { exactName: 'Sailings' }, targetText: 'Sailing 40', hint: 'scroll the list down' }))).message, `container: ${hinted}`)
  const hintedLate = await refusal(callTool(rt, 'desktop_batch', { steps: [{ tool: 'desktop_act', args: { act: 'type', window: 11, text: 'Harbour' } }, { tool: 'desktop_intent', args: { verb: 'click', window: 11, target: { exactName: 'close' }, hint: 'the red dot' } }] }))
  assert.equal(hintedLate.message, `steps[1]: target: ${hinted}`)
  assert.equal(await said({ exactName: 'close', rol: 'AXButton' }), 'target does not take rol (did you mean role?). It takes ref, role, name, exactName, text, selector, point, shotPoint, description, shot, x, y')
  const batch = await refusal(callTool(rt, 'desktop_batch', { steps: [{ tool: 'desktop_act', args: { act: 'type', window: 11, text: 'Harbour' } }, { tool: 'desktop_intent', args: { verb: 'click', window: 11, target: { exactName: 'close', name: 'close' } } }] }))
  assert.equal(batch.message, `steps[1]: target: ${only}`)
  assert.equal(helper.calls.length, before)
  const cli = await run(...OFF, 'intent', 'click', '--window', '11', '--target', '{"exactName":"close","name":"close"}')
  assert.deepEqual([cli.code, cli.out], [2, ''])
  assert.match(cli.err, /--target: exactName goes with role and nothing else/)
  // The help and the tool table say so.
  assert.match((await run('help')).out, /exactName:Go Back/)
  assert.match(TOOLS.find(t => t.name === 'desktop_intent')!.description, /\{exactName, role\?\}.*error\.detail\.candidates|error\.detail\.candidates.*\{exactName, role\?\}/)
  assert.match((TOOLS.find(t => t.name === 'desktop_intent')!.inputSchema.properties.target as { description: string }).description, / name, exactName, text/)
  // A hint beside an exact name is read by nothing where no pointer model takes the verb: a field is set by its name.
  const before2 = helper.of('act').length
  const field = await callTool(rt, 'desktop_intent', { verb: 'set_field', window: 11, target: { exactName: 'close' }, text: 'Quay 4', hint: 'the last field' }) as any
  assert.deepEqual([field.ok, helper.of('act').length - before2], [true, 1])
  rt.session.close()
})

test('windows --on-screen-only reaches the helper and filters a legacy listing in the session too', async () => {
  assert.deepEqual(toolCall(['windows'], { 'on-screen-only': true }), { name: 'desktop_windows', args: { onScreenOnly: true } })
  assert.match((await run('help')).out, /--on-screen-only/)
  const schema = TOOLS.find(t => t.name === 'desktop_windows')!.inputSchema as { properties: Record<string, { type: string }> }
  assert.equal(schema.properties.onScreenOnly?.type, 'boolean')
  const { helper, rt } = await runtime()
  const old = { app: 'Mail', bundle: 'com.apple.Mail', frame: { x: 0, y: 0, width: 800, height: 600 } }
  helper.extraWindows.push({ ...old, window: 13, onscreen: false }, { ...old, window: 14, minimized: true })
  const visible = await callTool(rt, 'desktop_windows', { app: 'Mail', onScreenOnly: true }) as { windows: { window: number }[] }
  assert.deepEqual(visible.windows.map(w => w.window), [11])
  assert.equal(helper.of('windows').at(-1)?.on_screen_only, true)
  assert.equal((await callTool(rt, 'desktop_windows', {}) as { windows: unknown[] }).windows.length, 4)
  await rt.session.close()
})

test('windows --lines says each window on a line with what it is picked by, and --no-system-chrome leaves out what sits above app windows', async () => {
  assert.deepEqual(toolCall(['windows'], { lines: true, 'no-system-chrome': true }), { name: 'desktop_windows', args: { lines: true, systemChrome: false } })
  // Both are switches: last on the line each stands alone and the command runs, here as far as the helper that is off.
  for (const option of ['--lines', '--no-system-chrome']) {
    const ran = await run(...OFF, 'windows', option)
    assert.deepEqual([ran.code, ran.json?.error?.code, ran.err], [1, 'unavailable', ''], option)
  }
  assert.equal((await run(...OFF, 'windows', '--lines', '--no-system-chrome', '--app', 'Ferry Desk')).code, 1)
  const help = (await run('help')).out
  for (const option of ['--lines', '--no-system-chrome']) assert.ok(help.includes(option), option)
  const schema = TOOLS.find(t => t.name === 'desktop_windows')!.inputSchema as { properties: Record<string, { type: string }> }
  assert.deepEqual([schema.properties.lines?.type, schema.properties.systemChrome?.type], ['boolean', 'boolean'])
  // The legend of a line is in the help, where it costs nothing, and says when a line names its display. The
  // schema goes to every client on every connection, and keeps to what the option is.
  assert.match(help.replace(/\s+/g, ' '), /what applies of front, minimized, offscreen, system, display N \(only when the list spans several displays\), panel for "App", held by "caller" and own \(a browser window this caller opened with open --url\)/)
  assert.ok(JSON.stringify(schema.properties.lines).length < 140 && !/minimized|display N/.test(JSON.stringify(schema.properties.lines)))

  const { helper, rt } = await runtime()
  const desk = { pid: 5300, bundle: 'com.example.ferrydesk', app: 'Ferry Desk', display: 1, front: false, minimized: false, onscreen: true }
  helper.extraWindows = [
    { ...desk, window: 61, pid: 410, bundle: 'com.apple.WindowServer', app: 'Window Server', title: 'Menubar', frame: { x: 0, y: 0, width: 1728, height: 37 }, system_chrome: true },
    { ...desk, window: 4800, title: 'Timetable: "Harbour" to Island', frame: { x: 40, y: 38.5, width: 1440, height: 900 }, front: true, held_by: 'agent-7' },
    { ...desk, window: 4801, title: '', frame: { x: -1200, y: 64, width: 980, height: 700 }, minimized: true, onscreen: false },
    { ...desk, window: 4802, pid: 5310, bundle: 'com.apple.appkit.xpc.openAndSavePanelService', app: 'Open and Save Panel Service', title: 'Save', frame: { x: 300, y: 200, width: 800, height: 500 }, panel_for: 'Ferry Desk' },
  ]
  const all = await callTool(rt, 'desktop_windows', {}) as { windows: { window: number }[] }
  const listed = await callTool(rt, 'desktop_windows', { lines: true }) as { lines: string[] }
  assert.deepEqual(listed, { lines: [
    '61 Window Server "Menubar" @0,0 1728×37 system',
    '4800 Ferry Desk "Timetable: \\"Harbour\\" to Island" @40,38.5 1440×900 front held by "agent-7"',
    '4801 Ferry Desk "" @-1200,64 980×700 minimized offscreen',
    '4802 Open and Save Panel Service "Save" @300,200 800×500 panel for "Ferry Desk"',
    '11 Mail "Inbox" @0,0 800×600',
    '12 Notes "Notes" @0,0 600×400',
  ] })
  // The same windows in the same order as the objects, and every line starts with the number to use.
  assert.deepEqual(listed.lines.map(line => Number(line.split(' ')[0])), all.windows.map(w => w.window))
  assert.ok(JSON.stringify(listed).length * 2 < JSON.stringify(all).length, 'less than half the bytes')

  // A window whose owner has no name is called by its bundle id, and by ? when it has neither.
  const kept = helper.extraWindows
  helper.extraWindows = [{ ...desk, window: 70, app: '', title: 'Kiosk', frame: { x: 0, y: 0, width: 100, height: 100 } }, { ...desk, window: 71, app: '', bundle: '', title: 'Kiosk', frame: { x: 0, y: 0, width: 100, height: 100 } }]
  assert.deepEqual((await callTool(rt, 'desktop_windows', { lines: true, app: 'ferrydesk' }) as { lines: string[] }).lines, ['70 com.example.ferrydesk "Kiosk" @0,0 100×100'])
  assert.deepEqual((await callTool(rt, 'desktop_windows', { lines: true }) as { lines: string[] }).lines[1], '71 ? "Kiosk" @0,0 100×100')
  helper.extraWindows = kept

  // A display is named only when the list spans several, and then on every line that has one.
  helper.extraWindows[1] = { ...helper.extraWindows[1], display: 2 }
  const spanning = await callTool(rt, 'desktop_windows', { lines: true, app: 'ferry' }) as { lines: string[] }
  assert.deepEqual(spanning.lines.map(line => / display (\d+)/.exec(line)?.[1]), ['2', '1', '1'])

  const waited = await callTool(rt, 'desktop_windows', { systemChrome: false, lines: true, titleContains: 'Menubar', gone: true, waitMs: 0 }) as { lines: string[], gone: boolean, neverSeen: boolean }
  assert.deepEqual(waited.lines, [])
  assert.ok(waited.gone && waited.neverSeen)
  const apps = await callTool(rt, 'desktop_windows', { systemChrome: false }) as { windows: { window: number }[] }
  assert.deepEqual(apps.windows.map(w => w.window), [4800, 4801, 4802, 11, 12])
  assert.deepEqual((await callTool(rt, 'desktop_windows', { systemChrome: false, lines: true, onScreenOnly: true }) as { lines: string[] }).lines.map(line => line.split(' ')[0]), ['4800', '4802', '11', '12'])
  // Only the answer is narrowed: the helper is asked as before, so a status item is still found by naming its app.
  assert.equal(helper.calls.some(c => 'system_chrome' in c.fields), false)
  assert.deepEqual((await callTool(rt, 'desktop_windows', { app: 'Window Server', lines: true }) as { lines: string[] }).lines, ['61 Window Server "Menubar" @0,0 1728×37 system'])

  // What goes is whatever the helper marks, and that is more than macOS's own: an app's status item and a menu it
  // has open sit above the app windows too. The option's description says so.
  const above = [
    { ...desk, window: 4810, title: '', frame: { x: 1500, y: 0, width: 30, height: 24 }, system_chrome: true },
    { ...desk, window: 4811, title: '', frame: { x: 60, y: 90, width: 220, height: 300 }, system_chrome: true },
  ]
  helper.extraWindows.push(...above)
  const own = (await callTool(rt, 'desktop_windows', { app: 'ferry', lines: true }) as { lines: string[] }).lines
  assert.deepEqual(own.slice(-2), ['4810 Ferry Desk "" @1500,0 30×24 system display 1', '4811 Ferry Desk "" @60,90 220×300 system display 1'])
  assert.deepEqual((await callTool(rt, 'desktop_windows', { app: 'ferry', systemChrome: false }) as { windows: { window: number }[] }).windows.map(w => w.window), [4800, 4801, 4802])
  assert.match((schema.properties.systemChrome as { description?: string }).description ?? '', /above app windows.*status items.*open menus/)

  // It narrows this one answer and nothing else. A prompt it left out is still named by desktop_health and on an intent.
  helper.extraWindows.push({ ...desk, window: 77, pid: 640, bundle: 'com.apple.UserNotificationCenter', app: 'UserNotificationCenter', title: '', frame: { x: 644, y: 220, width: 440, height: 300 }, system_chrome: true })
  assert.equal((await callTool(rt, 'desktop_windows', { systemChrome: false }) as { windows: { window: number }[] }).windows.some(w => w.window === 77), false)
  assert.equal((await callTool(rt, 'desktop_intent', { verb: 'click', window: 11, target: 'Save' }) as { blocker?: { window?: number } }).blocker?.window, 77)
  assert.equal((await callTool(rt, 'desktop_health') as { blocker?: { window?: number } }).blocker?.window, 77)
  helper.extraWindows.splice(-3)

  // Over MCP the lines are the result itself, so a client that hands its model either copy hands it the short one.
  const reply = await new McpServer(rt).handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'desktop_windows', arguments: { lines: true, systemChrome: false } } })
  const result = reply!.result as { content: { text: string }[]; structuredContent: { lines: string[] } }
  assert.equal(result.structuredContent.lines.length, 5)
  assert.deepEqual(JSON.parse(result.content[0]!.text), result.structuredContent)
  await rt.session.close()
})

// Orient: one call that starts a task in a window. Its import stands here so that all of it is one block.
import { MAX_ORIENT_OTHERS, MAX_ORIENT_REPLY_BYTES, ORIENT_LOOK_BYTES } from '../src/mcp.ts'

const FERRY = { pid: 5300, bundle: 'com.example.ferrydesk', app: 'Ferry Desk', display: 1, front: false, minimized: false, onscreen: true }
const FERRY_TREE = ['e1 AXWindow "Timetable" @40,38 1440x900', ...Array.from({ length: 40 }, (_, i) => `  e${i + 2} AXButton "Sailing ${i + 1} to Island" @${60 + i * 7},${90 + i * 20} 220x24 press`)].join('\n')
const NOTHING_DOWN_BUT = { cdp: 'unconfigured', vla: 'unconfigured' }

/**
 * A helper with two windows of one app ahead of the two every MemoryHelper lists, the first of them in front. A read
 * of one of its windows answers with a tree of forty-one lines, cut at the size asked for as the helper cuts one,
 * and an annotated picture carries that tree. `refuse` makes an op fail.
 */
class FerryHelper extends MemoryHelper {
  tree = FERRY_TREE
  /** Answers a read with all of the tree whatever size was asked for, as a helper from before `max_bytes` would. */
  whole = false
  refuse: Record<string, Error> = {}
  override extraWindows: Record<string, unknown>[] = [
    { ...FERRY, window: 4800, title: 'Timetable', frame: { x: 40, y: 38, width: 1440, height: 900 }, front: true },
    { ...FERRY, window: 4802, title: 'Fares', frame: { x: 300, y: 200, width: 800, height: 500 } },
  ]
  override async request(op: string, fields: Record<string, unknown> = {}): Promise<HelperReply> {
    const refused = this.refuse[op]
    if (refused) { this.calls.push({ op, fields }); throw refused }
    const reply = await super.request(op, fields)
    if (op === 'ax_tree' && Number(fields.window) >= 4800) {
      const text = this.whole ? this.tree : Buffer.from(this.tree).subarray(0, Number(fields.max_bytes ?? 8192)).toString()
      return { ...reply, text, refs: text.split('\n').length, truncated: text.length < this.tree.length }
    }
    return op === 'capture' && fields.annotate ? { ...reply, ax: this.tree, refs: 41 } : reply
  }
}

type OrientPart = Record<string, any>
type Oriented = {
  lines: string[]; linesOmitted?: number; waitedMs?: number
  orient: {
    window?: number; rule?: string; own?: boolean; held?: boolean; heldBy?: string; others?: { window: number; own?: boolean; held?: boolean; heldBy?: string }[]; othersMore?: number
    reason?: string; message?: string; dialog?: OrientPart; blocker?: OrientPart; wall?: OrientPart; down: OrientPart
    policy?: { profile: string; may: Record<string, string>; idleOnlyForeground?: boolean }; ax?: OrientPart; look?: OrientPart; warnings?: string[]
  }
}
let ferryPolicies = 0
/** A runtime on a FerryHelper: under the test policy file, or under one with these app rules and a profile of its own as the default. */
async function ferry(options: { profile?: string; effects?: Record<string, string>; bundles?: Record<string, string>; auditPath?: string } = {}) {
  const helper = new FerryHelper()
  let policyPath = POLICY
  if (options.effects || options.bundles) {
    policyPath = join(scratch, `orient-policy-${++ferryPolicies}.json`)
    const effects = { 'observe.metadata': 'allow', 'observe.ax': 'allow', 'observe.pixels': 'allow', 'act.background': 'allow', 'act.foreground': 'allow', 'act.sensitive': 'prompt', clipboard: 'prompt', ...options.effects }
    writeFileSync(policyPath, JSON.stringify({ version: 1, bundles: options.bundles ?? {}, ...(options.effects ? { profiles: { [options.profile!]: { name: options.profile, effects } } } : {}) }))
  }
  const rt = await createRuntime({ helper, policyPath, caller: 'tester', ...noApps, ...(options.profile ? { profile: options.profile } : {}), ...(options.auditPath ? { auditPath: options.auditPath } : {}) })
  const orient = (args: Record<string, unknown> = { app: 'Ferry' }) => callTool(rt, 'desktop_windows', { orient: true, ...args }) as Promise<Oriented>
  return { helper, rt, orient }
}
const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value))

test('windows --orient lists the windows and reads the best one in the same call: which it is, the others that fit, what is down, what policy allows there and a first read', async () => {
  assert.deepEqual(toolCall(['windows'], { orient: true, look: true, app: 'Ferry Desk' }), { name: 'desktop_windows', args: { app: 'Ferry Desk', orient: true, look: true } })
  // Both are switches: the command runs, here as far as the helper that is off.
  const off = await run(...OFF, 'windows', '--app', 'Ferry Desk', '--orient', '--look')
  assert.deepEqual([off.code, off.json?.error?.code, off.err], [1, 'unavailable', ''])
  const help = (await run('help')).out.replace(/\s+/g, ' ')
  for (const words of ['[--orient [--look]]', 'a window this caller opened itself when one fits (own), else the one in front when it fits, else the first on screen and not minimized', 'rule (own, front or first), own: false when the window is not this caller\'s', 'each with window, own, held or heldBy', 'A part that could not be read has error in its place', `The reply is at most ${MAX_ORIENT_REPLY_BYTES} bytes`]) assert.ok(help.includes(words), words)
  const tool = TOOLS.find(t => t.name === 'desktop_windows')!
  const properties = tool.inputSchema.properties as Record<string, { type: string; description: string }>
  assert.deepEqual([properties.orient?.type, properties.look?.type], ['boolean', 'boolean'])
  // The schema goes to every client on every connection: each option in a line, with the cap where the option is.
  for (const key of ['orient', 'look']) assert.ok(JSON.stringify(properties[key]).length < 140, key)
  assert.ok(properties.orient!.description.includes(`at most ${MAX_ORIENT_REPLY_BYTES} bytes`))
  assert.match(tool.description, /orient: true with app or titleContains also reads the best window \(yours, else in front, else first on screen\)/)
  assert.deepEqual([MAX_ORIENT_REPLY_BYTES, MAX_ORIENT_OTHERS], [12_288, 8])

  const { helper, rt, orient } = await ferry()
  const reply = await orient()
  assert.deepEqual(reply, {
    lines: ['4800 Ferry Desk "Timetable" @40,38 1440×900 front', '4802 Ferry Desk "Fares" @300,200 800×500'],
    orient: {
      window: 4800, rule: 'front', own: false, others: [{ window: 4802 }], down: NOTHING_DOWN_BUT,
      policy: { profile: 'concurrent', may: { 'observe.metadata': 'allow', 'observe.ax': 'allow', 'observe.pixels': 'allow', 'act.background': 'allow', 'act.foreground': 'allow', 'act.sensitive': 'prompt', clipboard: 'prompt' }, idleOnlyForeground: true },
      ax: { window: 4800, text: FERRY_TREE, refs: 41, truncated: false, generation: 1 },
    },
  })

  // Each part is what the call it stands for answers.
  const listed = await callTool(rt, 'desktop_windows', { app: 'Ferry', lines: true }) as { lines: string[] }
  const health = await callTool(rt, 'desktop_health') as { backends: Record<string, { available: boolean; reason?: string }> }
  const read = await callTool(rt, 'desktop_ax', { window: 4800 })
  assert.deepEqual([reply.lines, reply.orient.ax], [listed.lines, read])
  assert.deepEqual(reply.orient.down, Object.fromEntries(Object.entries(health.backends).filter(([, backend]) => !backend.available).map(([id, backend]) => [id, backend.reason])))
  for (const [actionClass, effect] of Object.entries(reply.orient.policy!.may)) {
    const check = await callTool(rt, 'desktop_policy', { action: 'check', actionClass, bundle: 'com.example.ferrydesk', userActive: false }) as { effect: string }
    assert.equal(check.effect, effect, actionClass)
  }
  // One reply in place of four, in fewer bytes than the four, and the helper read the window once, at the default size.
  const four = [listed, health, await callTool(rt, 'desktop_policy', {}), read]
  assert.ok(jsonBytes(reply) < four.map(jsonBytes).reduce((sum, bytes) => sum + bytes, 0))
  helper.calls.length = 0
  await orient()
  assert.deepEqual(helper.of('ax_tree').map(f => [f.window, 'max_bytes' in f]), [[4800, false]])
  assert.deepEqual([helper.of('capture').length, helper.of('act').length], [0, 0])

  // Part of a title picks the window too. The app's front window does not fit it, so this is the first on screen.
  const fares = await orient({ titleContains: 'fares' })
  assert.deepEqual([fares.lines, fares.orient.window, fares.orient.rule, 'others' in fares.orient], [['4802 Ferry Desk "Fares" @300,200 800×500'], 4802, 'first', false])
  // A wait for a window to be there comes first, and what it says of itself stays.
  const waited = await orient({ app: 'Ferry', waitMs: 0 })
  assert.deepEqual([typeof waited.waitedMs, waited.orient.window, waited.orient.ax?.refs], ['number', 4800, 41])

  // What policy allows is said for the app of that window. Notes is look-only in this policy file, and the
  // clipboard is no app's: it is decided as a clipboard call is.
  const notes = await orient({ app: 'Notes' })
  assert.deepEqual([notes.orient.window, notes.orient.ax?.window], [12, 12])
  assert.deepEqual(notes.orient.policy, { profile: 'concurrent', may: { 'observe.metadata': 'allow', 'observe.ax': 'allow', 'observe.pixels': 'allow', 'act.background': 'deny', 'act.foreground': 'deny', 'act.sensitive': 'deny', clipboard: 'prompt' } })
  // A caller that may only look reads all the same, and is told that it may not act.
  const readonly = await ferry({ profile: 'readonly' })
  const seen = await readonly.orient()
  assert.deepEqual(seen.orient.policy, { profile: 'readonly', may: { 'observe.metadata': 'allow', 'observe.ax': 'allow', 'observe.pixels': 'allow', 'act.background': 'deny', 'act.foreground': 'deny', 'act.sensitive': 'deny', clipboard: 'deny' } })
  assert.equal(seen.orient.ax?.text, FERRY_TREE)

  // What the runtime warned of when it started is in the block, as desktop_health and desktop_policy have it.
  rt.warnings.push('policy: an entry was not read')
  assert.deepEqual((await orient()).orient.warnings, ['policy: an entry was not read'])
  for (const made of [rt, readonly.rt]) await made.session.close()
})

test('an orient call reads the window in front when it fits, else the first on screen, an app window before a status item, and names the others that fit', async () => {
  const { helper, rt, orient } = await ferry()
  const at = (window: number, title: string, extra: object = {}) => ({ ...FERRY, window, title, frame: { x: 0, y: 0, width: 400, height: 300 }, ...extra })
  const picked = async (args?: Record<string, unknown>) => { const { orient: block } = await orient(args); return [block.window, block.rule, block.others?.map(other => other.window), block.othersMore] }

  // The window in front, wherever it stands in the list: a status item of the app is listed ahead of it.
  helper.extraWindows = [at(4810, '', { system_chrome: true }), at(4802, 'Fares'), at(4800, 'Timetable', { front: true })]
  assert.deepEqual(await picked(), [4800, 'front', [4810, 4802], undefined])
  assert.equal(helper.of('ax_tree').at(-1)!.window, 4800)
  // No window of the app is in front: the first that is on screen and not minimized, an app window before a status item.
  helper.extraWindows = [at(4810, '', { system_chrome: true }), at(4801, 'Crew', { minimized: true, onscreen: false }), at(4803, 'Berths', { onscreen: false }), at(4802, 'Fares'), at(4800, 'Timetable')]
  assert.deepEqual(await picked(), [4802, 'first', [4810, 4800], undefined])
  assert.equal(helper.of('ax_tree').at(-1)!.window, 4802)
  // Only what sits above app windows fits: the first of those.
  helper.extraWindows.unshift({ ...FERRY, window: 61, pid: 410, bundle: 'com.apple.WindowServer', app: 'Window Server', title: 'Menubar', frame: { x: 0, y: 0, width: 1728, height: 37 }, system_chrome: true })
  assert.deepEqual(await picked({ app: 'Window Server' }), [61, 'first', undefined, undefined])

  // More than eight others: the first eight by number and a count of the rest. Every one of them has its line.
  helper.extraWindows = Array.from({ length: 12 }, (_, i) => at(4800 + i, `Deck ${i}`, i === 3 ? { front: true } : {}))
  const many = await orient()
  assert.deepEqual([many.orient.window, many.orient.others!.map(other => other.window), many.orient.othersMore, many.lines.length], [4803, [4800, 4801, 4802, 4804, 4805, 4806, 4807, 4808], 3, 12])

  // No window on screen that fits: nothing is read and no picture is taken, and the reply says which it is and what to call.
  helper.extraWindows = [at(4801, 'Crew', { minimized: true, onscreen: false })]
  helper.calls.length = 0
  assert.deepEqual(await orient({ app: 'Ferry', look: true }), {
    lines: ['4801 Ferry Desk "Crew" @0,0 400×300 minimized offscreen'],
    orient: { reason: 'none_on_screen', message: 'every window that fits is minimized or off screen, so none was read. desktop_window with action "restore" brings a minimized one back', down: NOTHING_DOWN_BUT },
  })
  helper.extraWindows = []
  assert.deepEqual(await orient({ app: 'Ferry', look: true }), { lines: [], orient: { reason: 'no_window', message: 'no window fits, so none was read. desktop_open starts an app that is not running', down: NOTHING_DOWN_BUT } })
  assert.deepEqual([helper.of('ax_tree').length, helper.of('capture').length], [0, 0])
  // The call that restores a window is named only to a caller policy lets make it.
  const readonly = await ferry({ profile: 'readonly' })
  readonly.helper.extraWindows = [at(4801, 'Crew', { minimized: true, onscreen: false })]
  assert.equal((await readonly.orient()).orient.message, 'every window that fits is minimized or off screen, so none was read')
  for (const made of [rt, readonly.rt]) await made.session.close()
})

/** The start of an orient block: which window was read, by which rule, whose it is and the others that fit. */
const orientHead = ({ down: _down, policy: _policy, ax: _ax, look: _look, ...head }: Oriented['orient']) => head

test('an orient call reads a window its caller opened itself before the one in front and before the first listed, pictures that one, and asks the helper nothing of the other', async () => {
  const { helper, rt, orient } = await ferry()
  const at = (window: number, title: string, extra: object = {}) => ({ ...FERRY, window, title, frame: { x: 0, y: 0, width: 400, height: 300 }, ...extra })
  // The mark the helper lists on a window this caller opened.
  const mine = { opened_by: openerMark('tester') }
  const block = async (args?: Record<string, unknown>) => orientHead((await orient(args)).orient)
  // What the helper was asked that names a window, in any field.
  const askedOf = (asked: MemoryHelper, window: number) => asked.calls.filter(c => new RegExp(`\\b${window}\\b`).test(JSON.stringify(c.fields))).map(c => c.op)

  // The person's window is in front and first in the list, the caller's own is behind it. The own one is read and
  // pictured, and the helper is asked for no tree and no picture of the person's.
  helper.extraWindows = [at(4800, 'Timetable', { front: true }), at(4802, 'Fares', mine)]
  helper.calls.length = 0
  const reply = await orient({ app: 'Ferry', look: true })
  assert.deepEqual(reply.lines, ['4800 Ferry Desk "Timetable" @0,0 400×300 front', '4802 Ferry Desk "Fares" @0,0 400×300 own'])
  assert.deepEqual(orientHead(reply.orient), { window: 4802, rule: 'own', others: [{ window: 4800 }] })
  assert.deepEqual([reply.orient.ax?.window, reply.orient.look?.path, reply.orient.policy?.may['act.background']], [4802, SHOT, 'allow'])
  assert.deepEqual([helper.of('capture').map(f => [f.target.window, f.annotate]), helper.of('ax_tree').map(f => f.window)], [[[4802, true]], [4802]])
  assert.deepEqual([askedOf(helper, 4802), askedOf(helper, 4800)], [['capture', 'ax_tree'], []])
  // Over MCP the picture that is attached is the own window's.
  helper.calls.length = 0
  const sent = (await new McpServer(rt).handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'desktop_windows', arguments: { orient: true, app: 'Ferry', look: true } } }))!.result as { content: { type: string }[]; structuredContent: Oriented }
  assert.deepEqual([sent.content.map(c => c.type), sent.structuredContent.orient.window, helper.of('capture').map(f => f.target.window), askedOf(helper, 4800)], [['text', 'image'], 4802, [4802], []])

  // No window of the app is in front, and the own one is not the first listed: it is read all the same.
  helper.extraWindows = [at(4800, 'Timetable'), at(4802, 'Fares', mine)]
  assert.deepEqual(await block(), { window: 4802, rule: 'own', others: [{ window: 4800 }] })
  assert.equal(helper.of('ax_tree').at(-1)!.window, 4802)
  // Several of its own: the one in front among them, else the first of them. Those left come first among the others.
  helper.extraWindows = [at(4800, 'Timetable'), at(4801, 'Crew', mine), at(4802, 'Fares', { ...mine, front: true })]
  assert.deepEqual(await block(), { window: 4802, rule: 'own', others: [{ window: 4801, own: true }, { window: 4800 }] })
  helper.extraWindows = [at(4800, 'Timetable', { front: true }), at(4801, 'Crew', mine), at(4802, 'Fares', mine)]
  assert.deepEqual(await block(), { window: 4801, rule: 'own', others: [{ window: 4802, own: true }, { window: 4800 }] })
  // A window another caller holds or opened fares as the person's does, in front too: it is never ahead of an own one.
  helper.extraWindows = [at(4800, 'Timetable', { front: true, held_by: 'agent-7' }), at(4801, 'Crew', { opened_by: openerMark('another') }), at(4802, 'Fares', mine)]
  helper.calls.length = 0
  assert.deepEqual(await block({ app: 'Ferry', look: true }), { window: 4802, rule: 'own', others: [{ window: 4800, heldBy: 'agent-7' }, { window: 4801 }] })
  assert.deepEqual([askedOf(helper, 4802), askedOf(helper, 4800), askedOf(helper, 4801)], [['capture', 'ax_tree'], [], []])

  // The whole way: a page opened with desktop_open is in a window of the caller's own, behind the browser window the
  // person has in front, and an orient call for that browser reads the own one. To another caller it is not its own.
  const pages = new PageHelper()
  pages.extraWindows = [{ window: 4660, pid: 9, bundle: 'com.apple.Safari', app: 'Safari', title: 'Tide tables', frame: { x: 0, y: 0, width: 900, height: 700 }, onscreen: true, front: true }]
  const launcher = { bundleOf: async () => 'com.apple.Safari', launch: async () => { throw new Error('no app is started here') } }
  const addressProbe = { addresses: () => ['192.0.2.10'], names: () => ['harbor-mac.local'], resolve: async () => ['198.51.100.7'] }
  const opener = await createRuntime({ helper: pages, policyPath: POLICY, caller: 'tester', launcher, addressProbe })
  const opened = await callTool(opener, 'desktop_open', { url: 'https://example.com/a' }) as { window: number }
  pages.calls.length = 0
  const own = await callTool(opener, 'desktop_windows', { orient: true, app: 'Safari', look: true }) as Oriented
  assert.deepEqual([opened.window, orientHead(own.orient), own.orient.ax?.window], [70, { window: 70, rule: 'own', others: [{ window: 4660 }] }, 70])
  assert.deepEqual([askedOf(pages, 70), askedOf(pages, 4660)], [['capture', 'ax_tree'], []])
  const visitor = { ...opener, caller: { id: 'visitor', name: 'visitor' } }
  const theirs = await callTool(visitor, 'desktop_windows', { orient: true, app: 'Safari' }) as Oriented
  assert.deepEqual(orientHead(theirs.orient), { window: 4660, rule: 'front', own: false, others: [{ window: 70 }] })
  for (const made of [rt, opener]) await made.session.close()
})

test('with no window of its own on screen an orient call reads the one in front or the first as before and says that it is not the caller\'s, and the others say which are its own, which it holds and which another caller holds', async () => {
  const { helper, rt, orient } = await ferry()
  const at = (window: number, title: string, extra: object = {}) => ({ ...FERRY, window, title, frame: { x: 0, y: 0, width: 400, height: 300 }, ...extra })
  const mine = { opened_by: openerMark('tester') }
  const block = async (args?: Record<string, unknown>, as: Runtime = rt) => orientHead((await callTool(as, 'desktop_windows', { orient: true, app: 'Ferry', ...args }) as Oriented).orient)

  // No window of the caller's own: the one in front as before, else the first, and the block says it is not the caller's.
  helper.extraWindows = [at(4802, 'Fares'), at(4800, 'Timetable', { front: true })]
  assert.deepEqual(await block(), { window: 4800, rule: 'front', own: false, others: [{ window: 4802 }] })
  assert.equal(helper.of('ax_tree').at(-1)!.window, 4800)
  helper.extraWindows = [at(4802, 'Fares'), at(4800, 'Timetable')]
  assert.deepEqual(await block(), { window: 4802, rule: 'first', own: false, others: [{ window: 4800 }] })
  assert.deepEqual(await block({ titleContains: 'timetable' }), { window: 4800, rule: 'first', own: false })
  // One another caller opened is not this caller's own, in front or among the others.
  helper.extraWindows = [at(4800, 'Timetable', { front: true, opened_by: openerMark('another') }), at(4802, 'Fares', { opened_by: openerMark('a third') })]
  assert.deepEqual(await block(), { window: 4800, rule: 'front', own: false, others: [{ window: 4802 }] })
  // Its own window that is minimized or off screen is not read, as no such window is. Its line still says whose it is.
  helper.extraWindows = [at(4800, 'Timetable', { front: true }), at(4801, 'Crew', { ...mine, minimized: true, onscreen: false }), at(4803, 'Berths', { ...mine, onscreen: false })]
  const away = await orient()
  assert.deepEqual(orientHead(away.orient), { window: 4800, rule: 'front', own: false })
  assert.deepEqual(away.lines.slice(1), ['4801 Ferry Desk "Crew" @0,0 400×300 minimized offscreen own', '4803 Ferry Desk "Berths" @0,0 400×300 offscreen own'])

  // Who holds a window, as the helper's list names a holder: the caller itself, or another caller by that name.
  helper.extraWindows = [at(4800, 'Timetable', { front: true, held_by: 'tester' }), at(4801, 'Crew', { held_by: 'agent-7' }), at(4802, 'Fares', { held_by: 'tester' }), at(4803, 'Berths')]
  assert.deepEqual(await block(), { window: 4800, rule: 'front', own: false, held: true, others: [{ window: 4801, heldBy: 'agent-7' }, { window: 4802, held: true }, { window: 4803 }] })
  // The one that is read says it of itself too: another caller's lease is in the way of an act there.
  helper.extraWindows = [at(4800, 'Timetable', { front: true, held_by: 'agent-7' }), at(4802, 'Fares')]
  assert.deepEqual(await block(), { window: 4800, rule: 'front', own: false, heldBy: 'agent-7', others: [{ window: 4802 }] })
  helper.extraWindows = [at(4800, 'Timetable', { front: true }), at(4802, 'Fares', { ...mine, held_by: 'agent-7' }), at(4803, 'Berths', { ...mine, held_by: 'tester' })]
  assert.deepEqual(await block(), { window: 4802, rule: 'own', heldBy: 'agent-7', others: [{ window: 4803, own: true, held: true }, { window: 4800 }] })

  // And as the session knows it, where the list names no holder: a lease this caller took, and one that another
  // caller of the same session took. Each of the two is told its own as held and the other's by name, the name a
  // list of windows gives a holder (its id), as on the last window, which the list says the second caller holds.
  helper.extraWindows = [at(4800, 'Timetable', { front: true }), at(4801, 'Crew'), at(4802, 'Fares'), at(4803, 'Berths', { held_by: 'second' })]
  const second = { ...rt, caller: { id: 'second', name: 'Second caller' } }
  await callTool(rt, 'desktop_lease', { window: 4801, action: 'hold' })
  await callTool(second, 'desktop_lease', { window: 4802, action: 'hold' })
  assert.deepEqual(await block(), { window: 4800, rule: 'front', own: false, others: [{ window: 4801, held: true }, { window: 4802, heldBy: 'second' }, { window: 4803, heldBy: 'second' }] })
  assert.deepEqual(await block({}, second), { window: 4800, rule: 'front', own: false, others: [{ window: 4801, heldBy: 'tester' }, { window: 4802, held: true }, { window: 4803, held: true }] })
  // Two callers whose ids a list shows alike: the session tells them apart by the id itself, so neither is told
  // that it holds what the other does.
  const alike = (end: string) => ({ ...rt, caller: { id: 'harbour-agent-'.padEnd(40, '0') + end, name: `Harbour agent ${end}` } })
  const [one, two] = [alike('a'), alike('b')]
  assert.equal(shown(one.caller.id), shown(two.caller.id))
  helper.extraWindows = [at(4800, 'Timetable', { front: true, held_by: shown(two.caller.id) }), at(4803, 'Berths', { held_by: shown(one.caller.id) })]
  await callTool(two, 'desktop_lease', { window: 4800, action: 'hold' })
  await callTool(one, 'desktop_lease', { window: 4803, action: 'hold' })
  assert.deepEqual(await block({}, one), { window: 4800, rule: 'front', own: false, heldBy: shown(two.caller.id), others: [{ window: 4803, held: true }] })
  assert.deepEqual(await block({}, two), { window: 4800, rule: 'front', own: false, held: true, others: [{ window: 4803, heldBy: shown(one.caller.id) }] })

  // More than eight others: the caller's own come first, so the count that cuts the list takes them last.
  helper.extraWindows = Array.from({ length: 12 }, (_, i) => at(4810 + i, `Deck ${i}`, i === 3 ? { front: true } : i >= 10 ? mine : {}))
  const many = await orient()
  assert.deepEqual([many.orient.window, many.orient.rule, many.orient.others, many.orient.othersMore],
    [4820, 'own', [{ window: 4821, own: true }, ...[4810, 4811, 4812, 4813, 4814, 4815, 4816].map(window => ({ window }))], 3])

  // The skill says what the fields mean, and what to do in a browser window that is not the caller's own.
  const skill = skillSource.replace(/\s+/g, ' ')
  for (const words of [
    'a window you opened yourself when one fits, else the window in front when it fits, else the first on screen',
    'With `front` or `first` it says `own: false`: you did not open that window. In a browser it is then the person\'s or another caller\'s, and so are the pages in it, so open a page of your own (`desktop_open` with `url`) and work there',
    '`others` lists the rest that fit, yours first, each with its `window` number and `own: true` on one you opened',
    '`held: true` means that you hold its lease and `heldBy` names another caller that does',
    'An orient call for the browser reads a window of yours before the one in front (`rule: "own"`), and where it read another it says `own: false`',
  ]) assert.ok(skill.includes(words), words)
  await rt.session.close()
})

test('an orient call says a blocker in full, the wall of the page in that window too, and its caller counts as told', async () => {
  const prompt = { window: 77, bundle: 'com.apple.UserNotificationCenter', app: 'UserNotificationCenter', title: '', frame: { x: 0, y: 0, width: 300, height: 200 }, onscreen: true }
  const { helper, rt, orient } = await ferry()
  assert.equal('blocker' in (await orient()).orient, false)
  helper.extraWindows.push(prompt)
  const whole = await rt.session.blocker()
  assert.deepEqual([whole?.kind, whole?.window, typeof whole?.message], ['tcc_modal', 77, 'string'])
  // All of it, as desktop_health says it. The rest is read all the same: a blocker is no reason to say less.
  const blocked = await orient()
  assert.deepEqual(blocked.orient.blocker, whole)
  assert.deepEqual(blocked.orient.blocker, (await callTool(rt, 'desktop_health') as { blocker?: unknown }).blocker)
  assert.deepEqual([blocked.orient.window, blocked.orient.ax?.text], [4800, FERRY_TREE])

  // Told here, a caller is told by its kind alone on the next result that succeeds, as after desktop_health.
  const again = await ferry()
  again.helper.extraWindows.push(prompt)
  await again.orient()
  const click = await callTool(again.rt, 'desktop_intent', { verb: 'click', window: 11, target: 'Save' }) as { ok: boolean; blocker?: unknown }
  assert.deepEqual([click.ok, click.blocker], [true, { kind: 'tcc_modal' }])

  // A page's wall is found only through its window, and desktop_health does not see it: the window that is read is asked.
  const paged = await ferry()
  const wall = { kind: 'verification_gate', message: 'a human verification page is waiting for a person (Just a moment)', surface: 'local-macos', detectedBy: 'page_text', title: 'Just a moment' }
  paged.rt.registry.attachCdp(Object.assign(new CdpBackend({ wsUrl: 'ws://page/1', bundle: 'com.example.ferrydesk', title: 'Timetable', webSocket: () => { throw new Error('the fake page has no socket') } }), { blocker: async () => wall as BlockerInfo }), { window: 4800 })
  assert.equal((await callTool(paged.rt, 'desktop_health') as { blocker?: unknown }).blocker, undefined)
  assert.deepEqual((await paged.orient()).orient.blocker, { ...wall, window: 4800 })
  // The app's other window shows no page and has no wall.
  assert.equal('blocker' in (await paged.orient({ titleContains: 'Fares' })).orient, false)
  for (const made of [rt, again.rt, paged.rt]) await made.session.close()
})

/** A prompt only a person can clear, among the windows on screen. */
const ORIENT_PROMPT = { window: 77, bundle: 'com.apple.UserNotificationCenter', app: 'UserNotificationCenter', title: '', frame: { x: 0, y: 0, width: 300, height: 200 }, onscreen: true }
/** What the helper is asked, with its look at what is on screen told apart from a listing. */
const orientAsk = (op: string, fields: Record<string, unknown>): string => op === 'windows' && fields.on_screen_only ? 'windows on screen' : op
const orientAsked = (helper: MemoryHelper, from = 0): string[] => helper.calls.slice(from).map(c => orientAsk(c.op, c.fields))
/** A page with no socket, attached to one of the windows of a FerryHelper or listed as a window of its own. */
const ferryPage = (title: string, extra: object = {}, bundle = 'com.example.ferrydesk'): CdpBackend =>
  Object.assign(new CdpBackend({ wsUrl: `ws://page/${title}`, bundle, title, webSocket: () => { throw new Error('the fake page has no socket') } }), extra)
/**
 * A runtime on a FerryHelper that can keep one answer back: `cancelledAt` runs a call, cancels it once the helper
 * has answered what `part` names (the second such answer with `nth` 2), lets that answer go, and says what the call
 * came to and what the helper was asked after the cancel.
 */
async function ferryHeld() {
  const made = await ferry()
  const request = made.helper.request.bind(made.helper)
  let hold: { part: string; nth: number; reached: () => void; go: Promise<void> } | undefined
  made.helper.request = async (op, fields = {}) => {
    const reply = await request(op, fields)
    const now = hold
    if (now && orientAsk(op, fields) === now.part && --now.nth === 0) { hold = undefined; now.reached(); await now.go }
    return reply
  }
  const cancelledAt = async <T>(part: string, call: () => Promise<T>, cancel: () => unknown, nth = 1): Promise<{ came: T | ScreenRefusal; after: string[] }> => {
    let reached!: () => void, go!: () => void
    const there = new Promise<void>(resolve => { reached = resolve })
    hold = { part, nth, reached, go: new Promise<void>(resolve => { go = resolve }) }
    const running = call().then(value => value, (error: unknown) => { assert.ok(error instanceof ScreenRefusal, String(error)); return error })
    await there
    const from = made.helper.calls.length
    await cancel()
    go()
    return { came: await running, after: orientAsked(made.helper, from) }
  }
  return { ...made, cancelledAt }
}

test('an orient call its client cancelled starts no part it has left: nothing more is asked of the helper or of the page, whichever part the cancel finds it in, and it gets no reply', async () => {
  const look = { orient: true, app: 'Ferry', look: true }
  const parts = (helper: MemoryHelper): string[] => orientAsked(helper).filter(ask => ask !== 'hello' && ask !== 'windows')
  // The cancel finds the call in each part in turn: the listing, the look at the backends, the look for a wall on
  // the page in the window (the second look at what is on screen), the picture, the read. After it the helper is
  // asked nothing and the page is not asked, and the call is refused, read to its end or not.
  const all = ['windows on screen', 'windows on screen', 'capture', 'ax_tree']
  for (const [part, nth, done, page] of [['windows', 1, 0, 0], ['windows on screen', 1, 1, 0], ['windows on screen', 2, 2, 1], ['capture', 1, 3, 1], ['ax_tree', 1, 4, 1]] as const) {
    const { helper, rt, cancelledAt } = await ferryHeld()
    let pageAsked = 0
    rt.registry.attachCdp(ferryPage('Timetable', { blocker: async () => { pageAsked += 1; return undefined } }), { window: 4800 })
    const cancel = new AbortController()
    helper.calls.length = 0
    const { came, after } = await cancelledAt(part, () => callTool(rt, 'desktop_windows', look, cancel.signal), () => cancel.abort(), nth)
    assert.ok(came instanceof ScreenRefusal, `${part} ${nth}`)
    assert.deepEqual(came.toJSON(), { code: 'stopped', message: 'The client cancelled this call. Nothing more was read for it', retryable: true, detail: { reason: 'cancelled' } }, `${part} ${nth}`)
    // What had been asked by then, and nothing after.
    assert.deepEqual([parts(helper), after, pageAsked], [all.slice(0, done), [], page], `${part} ${nth}`)
    // The same call, not cancelled, asks for all of it.
    helper.calls.length = 0
    const whole = await callTool(rt, 'desktop_windows', look) as Oriented
    assert.deepEqual([parts(helper), whole.orient.window, typeof whole.orient.look?.shot, whole.orient.ax?.refs], [all, 4800, 'string', 41], `${part} ${nth}`)
    await rt.session.close()
  }

  // Over MCP the call gets no reply, and the helper is asked for no picture and no tree.
  const { helper, rt, cancelledAt } = await ferryHeld()
  const server = new McpServer(rt)
  const sent = await cancelledAt('windows on screen', () => server.handle({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'desktop_windows', arguments: look } }),
    () => server.handle({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 7 } }))
  assert.deepEqual([sent.came, sent.after, helper.of('capture').length, helper.of('ax_tree').length], [undefined, [], 0, 0])
  // As a step of a batch the step is refused as cancelled: no picture and no tree for it, and the step after it is not run.
  const cancel = new AbortController()
  const batch = await cancelledAt('windows on screen', () => callTool(rt, 'desktop_batch', { steps: [{ tool: 'desktop_windows', args: look }, { tool: 'desktop_ax', args: { window: 4800 } }] }, cancel.signal), () => cancel.abort())
  const ended = batch.came as { completed: number; stopped?: boolean; results: { error?: { code: string; detail?: { reason?: string } } }[] }
  assert.deepEqual([ended.completed, ended.stopped, ended.results.map(r => [r.error?.code, r.error?.detail?.reason]), helper.of('capture').length, helper.of('ax_tree').length], [0, true, [['stopped', 'cancelled']], 0, 0])
  await rt.session.close()
})

test('an orient call tells its caller of a blocker by its answer alone: one that ends with no answer leaves what the caller had been told as it was, so the next result says the blocker in full', async () => {
  const look = { orient: true, app: 'Ferry', look: true }
  type Held = Awaited<ReturnType<typeof ferryHeld>>
  const click = async (rt: Runtime) => (await callTool(rt, 'desktop_intent', { verb: 'click', window: 11, target: 'Save' }) as { ok: boolean; blocker?: unknown }).blocker
  const cancelledIn = async ({ rt, cancelledAt }: Held, part: string) => {
    const cancel = new AbortController()
    const { came } = await cancelledAt(part, () => callTool(rt, 'desktop_windows', look, cancel.signal), () => cancel.abort())
    assert.ok(came instanceof ScreenRefusal && came.detail?.reason === 'cancelled', part)
  }
  // Calls that end with no answer after they have read the blocker: one cancelled while it looks at what is in the
  // way, one cancelled in its picture, on a window with a page (which is looked at for a wall as well), one
  // cancelled when all of it was read, and one refused for its bytes, whose refusal names no blocker.
  const unanswered: [string, (made: Held) => void, (made: Held) => Promise<void>][] = [
    ['cancelled in the look at what is in the way', () => {}, made => cancelledIn(made, 'windows on screen')],
    ['cancelled in the picture of a window with a page', made => { made.rt.registry.attachCdp(ferryPage('Timetable', { blocker: async () => undefined }), { window: 4800 }) }, made => cancelledIn(made, 'capture')],
    ['cancelled in the read', () => {}, made => cancelledIn(made, 'ax_tree')],
    ['refused for its bytes', () => {}, async ({ helper, rt }) => {
      const windows = helper.extraWindows
      helper.extraWindows = [{ ...FERRY, window: 5000, title: 'T'.repeat(13_000), frame: { x: 0, y: 0, width: 400, height: 300 }, front: true }, ORIENT_PROMPT]
      const refused = await refusal(callTool(rt, 'desktop_windows', look))
      assert.deepEqual([refused.detail?.reason, 'blocker' in (refused.detail ?? {})], ['over_budget', false])
      helper.extraWindows = windows
    }],
  ]
  for (const [which, setUp, call] of unanswered) {
    // A prompt is up and the caller has been told of none. The call read it and never answered, so the next intent
    // says all of it, as it would have with no such call before it.
    const fresh = await ferryHeld()
    setUp(fresh)
    fresh.helper.extraWindows.push(ORIENT_PROMPT)
    const whole = await fresh.rt.session.blocker()
    await call(fresh)
    assert.deepEqual([whole?.kind, await click(fresh.rt)], ['tcc_modal', whole], which)
    // Told in full now, the caller is told by the kind alone, and a call that never answered does not change that.
    await call(fresh)
    assert.deepEqual(await click(fresh.rt), { kind: 'tcc_modal' }, which)
    // An orient call that answers tells, as it did, and one after it that does not answer takes nothing back.
    const told = await ferryHeld()
    setUp(told)
    told.helper.extraWindows.push(ORIENT_PROMPT)
    assert.deepEqual((await told.orient()).orient.blocker, whole, which)
    await call(told)
    assert.deepEqual(await click(told.rt), { kind: 'tcc_modal' }, which)
    for (const made of [fresh, told]) await made.rt.session.close()
  }
})

test('an orient call names the dialog the page in its window waits on, says when that page was not asked for a wall, and says when the windows could not be listed', async () => {
  const { rt, orient } = await ferry()
  // A page that can be reached, and answers what a page answers while it shows a dialog and after.
  const up = { health: async () => ({ id: 'cdp' as const, available: true, surface: 'local-macos' as const, checkedAt: 0 }) }
  let open: { type: string; message: string } | undefined = { type: 'confirm', message: 'Leave the timetable?' }
  let asked = 0
  const timetable = ferryPage('Timetable', { ...up, blocker: async () => { asked += 1; if (open) throw new ScreenRefusal('dialog_open', 'the page is showing a JavaScript confirm', { retryable: false, detail: { reason: 'not_sent', dialog: open } }); return undefined } })
  Object.defineProperty(timetable, 'dialog', { get: () => open })
  rt.registry.attachCdp(timetable, { window: 4800 })

  // The dialog is on the window in a listing of objects, and the lines have no word for it: the block names it,
  // and says that the page was not asked for a wall.
  const held = await orient()
  const objects = await callTool(rt, 'desktop_windows', { app: 'Ferry' }) as { windows: { window: number; dialog?: unknown }[] }
  assert.deepEqual([held.orient.dialog, objects.windows.find(w => w.window === 4800)?.dialog, held.lines], [open, open, ['4800 Ferry Desk "Timetable" @40,38 1440×900 front', '4802 Ferry Desk "Fares" @300,200 800×500']])
  assert.deepEqual(held.orient.wall, { error: { code: 'dialog_open', message: 'the page in window 4800 waits on a JavaScript dialog (dialog has it) and answers nothing else until that is answered, so it was not asked whether it shows a wall', retryable: false } })
  assert.deepEqual(['blocker' in held.orient, 'cdp' in held.orient.down, held.orient.window, asked], [false, false, 4800, 1])
  // Once it is answered the page is asked, and it shows no wall: neither is said.
  open = undefined
  const answered = await orient()
  assert.deepEqual(['dialog' in answered.orient, 'wall' in answered.orient, 'blocker' in answered.orient, asked], [false, false, false, 2])
  // The app's other window shows no page: nothing of a page is said for it.
  open = { type: 'alert', message: 'Sold out' }
  const fares = await orient({ titleContains: 'Fares' })
  assert.deepEqual([fares.orient.window, 'dialog' in fares.orient, 'wall' in fares.orient], [4802, false, false])
  await rt.session.close()

  // A page that cannot be reached answers nothing. Alone, the pages are down and say why. Beside a page of another
  // window that is up they are not down, and the block still says that this window's page was not asked.
  const unreached = await ferry()
  unreached.rt.registry.attachCdp(ferryPage('Timetable'), { window: 4800 })
  const notAsked = { error: { code: 'unavailable', message: 'the page in window 4800 could not be reached, so it was not asked whether it shows a wall', retryable: true } }
  const alone = await unreached.orient()
  assert.deepEqual([alone.orient.wall, alone.orient.down.cdp, 'dialog' in alone.orient], [notAsked, 'the fake page has no socket', false])
  unreached.rt.registry.attachCdp(ferryPage('Fares', up), { window: 4802 })
  const beside = await unreached.orient()
  assert.deepEqual([beside.orient.wall, 'cdp' in beside.orient.down, beside.orient.window], [notAsked, false, 4800])
  // The window whose page is up has nothing said of it, and a page that answers with a wall was asked.
  assert.equal('wall' in (await unreached.orient({ titleContains: 'Fares' })).orient, false)
  const gate = { kind: 'verification_gate', message: 'a human verification page is waiting for a person (Just a moment)', surface: 'local-macos', detectedBy: 'page_text', title: 'Just a moment' }
  const walled = await ferry()
  walled.rt.registry.attachCdp(ferryPage('Timetable', { blocker: async () => gate as BlockerInfo }), { window: 4800 })
  const shown = await walled.orient()
  assert.deepEqual([shown.orient.blocker, 'wall' in shown.orient], [{ ...gate, window: 4800 }, false])

  // The helper cannot list (the screen is locked) on a host that has a page attached: only the pages answer, and
  // none fits. Whether a window fits is not known, so the block says that and does not point to an app to start.
  const locked = await ferry()
  locked.rt.registry.attachCdp(ferryPage('Pages', { viewport: async () => ({ width: 1280, height: 800, scale: 1 }), pageInfo: async () => ({ title: 'Pages', url: 'http://127.0.0.1:8793/' }) }, 'com.example.browser'))
  locked.helper.hello = { ...locked.helper.hello, locked: true }
  locked.helper.refuse.windows = new ScreenRefusal('locked', 'the screen is locked or asleep')
  const unlisted = await locked.orient() as Oriented & { nativeError?: unknown }
  assert.deepEqual([unlisted.nativeError, unlisted.lines, unlisted.orient.reason, unlisted.orient.message, unlisted.orient.blocker?.kind],
    [{ code: 'locked', message: 'the screen is locked or asleep' }, [], 'not_listed', 'the windows of this desktop could not be listed, so none was read. nativeError says why', 'locked'])
  // Where the helper lists and nothing fits, it is no_window as before.
  delete locked.helper.refuse.windows
  locked.helper.hello = { ...locked.helper.hello, locked: false }
  locked.helper.extraWindows = []
  const none = await locked.orient()
  assert.deepEqual([none.orient.reason, none.orient.message, 'nativeError' in none], ['no_window', 'no window fits, so none was read. desktop_open starts an app that is not running', false])
  for (const made of [unreached, walled, locked]) await made.rt.session.close()

  // The skill and the help say the fields.
  const skill = skillSource.replace(/\s+/g, ' ')
  for (const words of [
    '`dialog` when the page in that window waits on a JavaScript dialog (answer it first: the page takes nothing else until then)',
    '`wall` with an `error` where that page could not be asked whether it shows a verification wall',
    '`not_listed` when the windows of the desktop could not be listed (`nativeError` says why, so do not start the app for it)',
  ]) assert.ok(skill.includes(words), words)
  const help = (await run('help')).out.replace(/\s+/g, ' ')
  for (const words of ['(not_listed: the windows could not be listed, and nativeError says why)', 'dialog is the JavaScript dialog the page in that window waits on, and wall has error where that page was not asked for a wall']) assert.ok(help.includes(words), words)
})

test('a part of an orient reply that could not be read has the refusal in its place, and the listing and the other parts stand', async () => {
  const { helper, rt, orient } = await ferry()
  const whole = await orient()
  const without = (reply: Oriented, part: 'ax' | 'look' | 'down') => { const { [part]: _left, ...others } = reply.orient; return { ...reply, orient: others } }
  const refusedBy = async (tool: string, args: Record<string, unknown>) => ({ error: (await refusal(callTool(rt, tool, args))).toJSON() })

  // The read: what the helper refused is said as desktop_ax says it, never left out as if the window were empty.
  helper.refuse.ax_tree = new ScreenRefusal('no_grant', 'Clara Screen has no Accessibility grant', { detail: { grant: 'accessibility' } })
  const unread = await orient()
  assert.deepEqual(unread.orient.ax, await refusedBy('desktop_ax', { window: 4800 }))
  assert.equal(unread.orient.ax!.error.code, 'no_grant')
  assert.deepEqual(without(unread, 'ax'), without(whole, 'ax'))
  // The listing answered, so the call did not fail: the part says what did.
  assert.equal(toolFailed('desktop_windows', unread), false)
  // What failed without a refusal is said too.
  helper.refuse.ax_tree = new Error('the socket closed')
  assert.deepEqual((await orient()).orient.ax, { error: { code: 'failed', message: 'the socket closed' } })
  delete helper.refuse.ax_tree

  // The picture: refused, look says so, and the read beside it stands.
  helper.refuse.capture = new ScreenRefusal('no_grant', 'Clara Screen has no Screen Recording grant', { detail: { grant: 'screen_recording' } })
  const unseen = await orient({ app: 'Ferry', look: true })
  assert.deepEqual(unseen.orient.look, await refusedBy('desktop_look', { window: 4800, annotate: true }))
  assert.equal(unseen.orient.look!.error.code, 'no_grant')
  assert.deepEqual(without(unseen, 'look'), whole)
  delete helper.refuse.capture

  // The backends: a health read that failed is said in down, and what is in the way is still looked for.
  helper.extraWindows.push({ window: 77, bundle: 'com.apple.UserNotificationCenter', app: 'UserNotificationCenter', title: '', frame: { x: 0, y: 0, width: 300, height: 200 }, onscreen: true })
  const health = rt.session.health.bind(rt.session)
  rt.session.health = async () => { throw new ScreenRefusal('unavailable', 'the helper did not answer', { retryable: true }) }
  const unsure = await orient()
  assert.deepEqual(unsure.orient.down, { error: { code: 'unavailable', message: 'the helper did not answer', retryable: true } })
  assert.deepEqual([unsure.orient.blocker?.kind, unsure.orient.window, unsure.orient.ax?.refs, unsure.orient.policy?.profile], ['tcc_modal', 4800, 41, 'concurrent'])
  rt.session.health = health
  await rt.session.close()
})

test('an orient call shows a caller nothing that the calls it stands for refuse it: an app policy hides, a picture or a read its profile forbids', async () => {
  // An app policy hides is in no listing, so it is never the window that is read, and the helper is asked nothing about it.
  const hidden = await ferry({ bundles: { 'com.example.ferrydesk': 'hidden' } })
  hidden.helper.extraWindows.push({ ...FERRY, window: 4803, title: 'Inbox rules', frame: { x: 0, y: 0, width: 400, height: 300 } })
  const none = await hidden.orient({ app: 'Ferry', look: true })
  assert.deepEqual(none, { lines: [], orient: { reason: 'no_window', message: 'no window fits, so none was read. desktop_open starts an app that is not running', down: NOTHING_DOWN_BUT } })
  assert.deepEqual(none.lines, (await callTool(hidden.rt, 'desktop_windows', { app: 'Ferry', lines: true }) as { lines: string[] }).lines)
  assert.equal((await refusal(callTool(hidden.rt, 'desktop_ax', { window: 4800 }))).code, 'hidden_app')
  // A title that a hidden window and one that is not both have picks the one that is not, though a hidden one is in front.
  const inbox = await hidden.orient({ titleContains: 'inbox', look: true })
  assert.deepEqual([inbox.lines, inbox.orient.window, inbox.orient.rule, 'others' in inbox.orient], [['11 Mail "Inbox" @0,0 800×600'], 11, 'first', false])
  assert.deepEqual(hidden.helper.calls.filter(c => c.op === 'ax_tree' || c.op === 'capture').map(c => [c.op, c.fields.window ?? c.fields.target.window]), [['capture', 11], ['ax_tree', 11]])
  assert.doesNotMatch(JSON.stringify([none, inbox]), /480\d|Timetable|Fares|Inbox rules|ferrydesk/i)

  // A profile that forbids pictures: the look is refused as desktop_look is and none is taken. The read stands.
  const blind = await ferry({ profile: 'blind', effects: { 'observe.pixels': 'deny' } })
  const unseen = await blind.orient({ app: 'Ferry', look: true })
  const noLook = await refusal(callTool(blind.rt, 'desktop_look', { window: 4800, annotate: true }))
  assert.deepEqual([noLook.code, unseen.orient.look], ['policy_denied', { error: noLook.toJSON() }])
  assert.deepEqual([blind.helper.of('capture').length, unseen.orient.ax?.text, unseen.orient.policy?.may['observe.pixels']], [0, FERRY_TREE, 'deny'])
  const sent = await new McpServer(blind.rt).handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'desktop_windows', arguments: { orient: true, app: 'Ferry', look: true } } })
  assert.deepEqual((sent!.result as { content: { type: string }[] }).content.map(c => c.type), ['text'], 'and no picture is attached')

  // A profile that forbids the tree: the read is refused as desktop_ax is, and the helper is not asked for one. The
  // picture it may take is annotated, and the tree the helper sends with that is not passed on in the read's place.
  const treeless = await ferry({ profile: 'pictures', effects: { 'observe.ax': 'deny' } })
  const pictured = await treeless.orient({ app: 'Ferry', look: true })
  const noRead = await refusal(callTool(treeless.rt, 'desktop_ax', { window: 4800 }))
  assert.deepEqual([noRead.code, pictured.orient.ax, pictured.orient.policy?.may['observe.ax']], ['policy_denied', { error: noRead.toJSON() }, 'deny'])
  assert.deepEqual([treeless.helper.of('ax_tree').length, treeless.helper.of('capture').length, pictured.orient.look?.path, 'ax' in pictured.orient.look!], [0, 1, SHOT, false])
  assert.doesNotMatch(JSON.stringify(pictured), /AXButton|Sailing/)

  // A profile that forbids the listing: the call is refused whole, as desktop_windows is.
  const listless = await ferry({ profile: 'unlisted', effects: { 'observe.metadata': 'deny' } })
  const noList = await refusal(callTool(listless.rt, 'desktop_windows', { app: 'Ferry' }))
  assert.deepEqual([noList.code, (await refusal(listless.orient({ app: 'Ferry', look: true }))).toJSON()], ['policy_denied', noList.toJSON()])
  assert.equal(listless.helper.calls.some(c => ['windows', 'ax_tree', 'capture'].includes(c.op)), false)

  // A read that waits on a person's yes, with nobody set up to ask: said as desktop_ax says it, and may says prompt.
  const asking = await ferry({ profile: 'asking', effects: { 'observe.ax': 'prompt' } })
  const unasked = await asking.orient()
  const noYes = await refusal(callTool(asking.rt, 'desktop_ax', { window: 4800 }))
  assert.deepEqual([noYes.code, unasked.orient.ax, unasked.orient.policy?.may['observe.ax']], ['approval_unavailable', { error: noYes.toJSON() }, 'prompt'])
  assert.equal(asking.helper.of('ax_tree').length, 0)
  for (const made of [hidden, blind, treeless, listless, asking]) await made.rt.session.close()
})

test('the page in a window is read for a wall only for a caller that policy lets read that window: a failed step and an orient call name none on the page of an app policy hides, or to a caller whose reads are denied or would go to a person', async () => {
  type Failure = { code: string; detail?: { blocker?: unknown } }
  type Batch = { results: { ok: boolean; result?: { blocker?: unknown; error?: Failure }; error?: Failure }[] }
  const wall = { kind: 'verification_gate', message: 'a human verification page is waiting for a person (Just a moment)', surface: 'local-macos', detectedBy: 'page_text', title: 'Just a moment' }
  /** A runtime whose window 4800 shows a page that is a wall. `looks` is how often the page was asked whether it is one. */
  const walled = async (options: Parameters<typeof ferry>[0] = {}) => {
    const made = await ferry(options)
    let looks = 0
    made.rt.registry.attachCdp(Object.assign(new CdpBackend({ wsUrl: 'ws://page/1', bundle: 'com.example.ferrydesk', title: 'Timetable', webSocket: () => { throw new Error('the fake page has no socket') } }), { blocker: async () => { looks += 1; return wall as BlockerInfo } }), { window: 4800 })
    return { ...made, looks: () => looks }
  }
  // A press that the helper takes and that shows no change: the batch fails the step, and looks for what is in the way.
  const press = { tool: 'desktop_act', args: { act: 'press', window: 4800, target: 'ref:e3' }, requireEffect: 'changed' }
  /** What the one step of that batch says: whether it passed, its code, and the blocker it names. */
  const step = async (rt: Runtime) => {
    const { results } = await callTool(rt, 'desktop_batch', { steps: [press] }) as Batch
    const said = results[0]!
    return [said.ok, said.error?.code ?? said.result?.error?.code, said.error?.detail?.blocker ?? said.result?.error?.detail?.blocker ?? said.result?.blocker]
  }

  // A caller that may read the window: the failed step names the wall of its page, and so does an orient call.
  const open = await walled()
  assert.deepEqual([await step(open.rt), (await open.orient()).orient.blocker], [[false, 'no_effect', { ...wall, window: 4800 }], { ...wall, window: 4800 }])

  // An app that policy hides: the step is refused, and the page in its window is asked nothing.
  const hidden = await walled({ bundles: { 'com.example.ferrydesk': 'hidden' } })
  assert.deepEqual([await step(hidden.rt), hidden.looks()], [[false, 'hidden_app', undefined], 0])

  // A profile that denies the read of a window, or puts it to a person with nobody set up to ask: the press goes and
  // the step fails as it did, and neither it nor an orient call reads the page for a wall. The replies have no blocker.
  for (const [profile, reads] of [['unread', 'deny'], ['unasked', 'prompt']] as const) {
    const blind = await walled({ profile, effects: { 'observe.ax': reads } })
    const oriented = await blind.orient()
    assert.deepEqual([await step(blind.rt), 'blocker' in oriented.orient, blind.looks()], [[false, 'no_effect', undefined], false, 0], reads)
    await blind.rt.session.close()
  }
  for (const made of [open, hidden]) await made.rt.session.close()
})

test('an orient call is recorded as the calls it stands for are: the same lines on the audit trail, in the order it makes them', async () => {
  const trail = async (calls: (made: Awaited<ReturnType<typeof ferry>>) => Promise<unknown>) => {
    const auditPath = join(scratch, `orient-audit-${++ferryPolicies}.jsonl`)
    const made = await ferry({ auditPath })
    await calls(made)
    await made.rt.session.close()
    return readFileSync(auditPath, 'utf8').trim().split('\n').map(line => { const { event, actionClass, bundle, effect } = JSON.parse(line); return [event, actionClass, bundle, effect] })
  }
  const one = await trail(made => made.orient({ app: 'Ferry', look: true }))
  const each = await trail(async ({ rt }) => {
    await callTool(rt, 'desktop_windows', { app: 'Ferry', lines: true })
    await callTool(rt, 'desktop_health')
    await callTool(rt, 'desktop_look', { window: 4800, annotate: true })
    await callTool(rt, 'desktop_ax', { window: 4800 })
  })
  assert.ok(one.length >= 3, JSON.stringify(one))
  assert.deepEqual(one, each)
})

test('an orient reply stays within its bytes: lines past half of them are counted and not sent, the read gets what is left, and a read that does not fit is left out and said', async () => {
  const { helper, rt, orient } = await ferry()
  const fleet = (count: number, title = 'Sailings from the harbour to the outer islands, summer') => Array.from({ length: count }, (_, i) => ({ ...FERRY, window: 5000 + i, title: `${title} ${i}`, frame: { x: 10 * i, y: 20, width: 1200, height: 800 }, ...(i === count - 1 ? { front: true } : {}) }))
  const long = Array.from({ length: 2000 }, (_, i) => `  e${i + 2} AXButton "Sailing ${i + 1} to Island" @60,${90 + i * 20} 220x24 press`).join('\n')
  helper.tree = long

  // One window: the read is asked for as desktop_ax asks, with no size, and the reply has room for all 8,192 bytes of it.
  helper.extraWindows = fleet(1)
  const alone = await orient()
  assert.deepEqual([helper.of('ax_tree').at(-1)!.max_bytes, Buffer.byteLength(alone.orient.ax!.text), alone.orient.ax!.truncated, 'linesOmitted' in alone], [undefined, 8192, true, false])
  assert.ok(jsonBytes(alone) <= MAX_ORIENT_REPLY_BYTES)

  // Two hundred windows, the one in front last: its line is kept, with the lines from the front of the list that fit
  // in half the bytes. The rest are counted.
  helper.extraWindows = fleet(200)
  const crowd = await orient()
  assert.equal(crowd.orient.window, 5199)
  assert.ok(crowd.lines[0]!.startsWith('5000 ') && crowd.lines.at(-1)!.startsWith('5199 '), crowd.lines.at(-1))
  assert.deepEqual(crowd.lines.slice(0, -1), (await callTool(rt, 'desktop_windows', { app: 'Ferry', lines: true }) as { lines: string[] }).lines.slice(0, crowd.lines.length - 1))
  assert.ok(crowd.linesOmitted! > 100 && crowd.lines.length + crowd.linesOmitted! === 200)
  assert.ok(jsonBytes(crowd.lines.slice(0, -1)) <= MAX_ORIENT_REPLY_BYTES / 2)
  assert.deepEqual([crowd.orient.others!.length, crowd.orient.othersMore], [MAX_ORIENT_OTHERS, 199 - MAX_ORIENT_OTHERS])
  // The read is asked for what is left, so the reply holds a read and is within its bytes.
  const asked = helper.of('ax_tree').at(-1)!.max_bytes
  assert.ok(asked >= 512 && asked < 8192, String(asked))
  assert.deepEqual([Buffer.byteLength(crowd.orient.ax!.text), crowd.orient.ax!.truncated], [asked, true])
  assert.ok(jsonBytes(crowd) <= MAX_ORIENT_REPLY_BYTES && jsonBytes(crowd) > MAX_ORIENT_REPLY_BYTES * 0.8, String(jsonBytes(crowd)))

  // A read that outgrows its room once it is written as JSON, or a helper that sends all of a tree whatever size was
  // asked: what it answered is left out, the part says so with the bytes, and the rest stands.
  for (const [tree, whole] of [['"'.repeat(60_000), false], [long, true]] as const) {
    Object.assign(helper, { tree, whole })
    const cut = await orient()
    assert.deepEqual([cut.orient.ax!.error.code, cut.orient.ax!.error.detail.reason, cut.orient.ax!.error.retryable], ['unavailable', 'over_budget', false])
    assert.match(cut.orient.ax!.error.message, /^what the first read of window 5199 answered is left out: with it this reply is \d+ bytes, over its 12288\. Read the window with desktop_ax$/)
    assert.ok(cut.orient.ax!.error.detail.bytes > MAX_ORIENT_REPLY_BYTES && jsonBytes(cut) <= MAX_ORIENT_REPLY_BYTES)
    assert.deepEqual([cut.orient.window, cut.lines, cut.orient.policy?.profile], [5199, crowd.lines, 'concurrent'])
  }
  Object.assign(helper, { tree: long, whole: false })

  // A listing that is over with no read in it (a title of many kilobytes) is refused before a picture is taken or the
  // window is read, and the refusal names the calls to make.
  helper.extraWindows = [{ ...FERRY, window: 5000, title: 'T'.repeat(13_000), frame: { x: 0, y: 0, width: 400, height: 300 }, front: true }]
  helper.calls.length = 0
  const over = await refusal(orient({ app: 'Ferry', look: true }))
  assert.deepEqual(over.toJSON(), { code: 'unavailable', message: 'an orient reply for these windows is over its 12288 bytes with no read in it. Narrow app or titleContains, or call desktop_windows, desktop_health and desktop_ax one by one', retryable: false, detail: { reason: 'over_budget' } })
  assert.deepEqual([helper.of('ax_tree').length, helper.of('capture').length], [0, 0])

  // Whatever the windows and the tree are, a reply is within its bytes or the call is refused for them.
  const trees = [FERRY_TREE, long, '"'.repeat(60_000), 'é'.repeat(30_000), '\u0001'.repeat(20_000)]
  for (const count of [1, 30, 150]) for (const title of ['Deck', 'T'.repeat(400)]) for (const tree of trees) for (const whole of [false, true]) {
    Object.assign(helper, { tree, whole, extraWindows: fleet(count, title) })
    const bytes = await orient({ app: 'Ferry', look: true }).then(jsonBytes, (error: unknown) => { assert.ok(error instanceof ScreenRefusal && error.detail?.reason === 'over_budget', String(error)); return 0 })
    assert.ok(bytes <= MAX_ORIENT_REPLY_BYTES, `${count} windows, a title of ${title.length}, a tree of ${tree.length}: ${bytes} bytes`)
  }
  // So it is where the listing alone only just fits, and what stands in for the read that was left out no longer does.
  Object.assign(helper, { tree: long, whole: false })
  const outcomes = new Set<string>()
  for (let length = 11_000; length <= 12_400; length += 20) {
    helper.extraWindows = fleet(1, 'T'.repeat(length))
    helper.calls.length = 0
    const made = await orient().then(reply => reply, (error: unknown) => { assert.ok(error instanceof ScreenRefusal && error.detail?.reason === 'over_budget', String(error)); return undefined })
    const bytes = made ? jsonBytes(made) : 0
    assert.ok(bytes <= MAX_ORIENT_REPLY_BYTES, `a title of ${length}: ${bytes} bytes`)
    // A call that is refused read nothing: the line that says a read is left out is counted before the read is made.
    assert.equal(helper.of('ax_tree').length, made ? 1 : 0, `a title of ${length}`)
    outcomes.add(!made ? 'refused' : made.orient.ax!.error ? 'read left out' : 'read')
  }
  assert.deepEqual([...outcomes].sort(), ['read', 'read left out', 'refused'])
  // With a picture asked for, a call that is refused took no picture either: room for the picture's part is held
  // before one is taken, ORIENT_LOOK_BYTES of it, and the part takes no more than that.
  assert.equal(ORIENT_LOOK_BYTES, 512)
  const pictured = new Set<string>()
  for (let length = 10_200; length <= 12_400; length += 20) {
    helper.extraWindows = fleet(1, 'T'.repeat(length))
    helper.calls.length = 0
    const made = await orient({ app: 'Ferry', look: true }).then(reply => reply, (error: unknown) => { assert.ok(error instanceof ScreenRefusal && error.detail?.reason === 'over_budget', String(error)); return undefined })
    assert.ok((made ? jsonBytes(made) : 0) <= MAX_ORIENT_REPLY_BYTES, `a picture and a title of ${length}`)
    assert.deepEqual([helper.of('capture').length, helper.of('ax_tree').length], made ? [1, 1] : [0, 0], `a picture and a title of ${length}`)
    // What was held for the picture's part is no less than the part took.
    if (made) assert.ok(jsonBytes({ look: made.orient.look }) <= ORIENT_LOOK_BYTES, `a picture's part of ${jsonBytes({ look: made.orient.look })} bytes`)
    pictured.add(!made ? 'refused' : made.orient.ax!.error ? 'read left out' : 'read')
  }
  assert.ok(pictured.has('read') && pictured.has('refused'), [...pictured].join())
  // A picture's part that takes more than was held for it (here a path of 600 characters) can still put the reply
  // over once the picture is taken. The call is refused for its bytes then: no reply goes out over them.
  const request = helper.request.bind(helper)
  helper.request = async (op, fields) => { const reply = await request(op, fields); return op === 'capture' ? { ...reply, path: `/${'p'.repeat(600)}.jpg` } : reply }
  const late = new Set<string>()
  for (let length = 10_200; length <= 11_400; length += 20) {
    helper.extraWindows = fleet(1, 'T'.repeat(length))
    helper.calls.length = 0
    const made = await orient({ app: 'Ferry', look: true }).then(reply => reply, (error: unknown) => { assert.ok(error instanceof ScreenRefusal && error.detail?.reason === 'over_budget', String(error)); return undefined })
    assert.ok((made ? jsonBytes(made) : 0) <= MAX_ORIENT_REPLY_BYTES, `a long path and a title of ${length}: ${made ? jsonBytes(made) : 0} bytes`)
    late.add(made ? 'answered' : helper.of('capture').length ? 'refused with its picture taken' : 'refused before it')
  }
  assert.deepEqual([...late].sort(), ['answered', 'refused before it', 'refused with its picture taken'])
  helper.request = request
  await rt.session.close()
})

test('without orient every reply of desktop_windows is what it was, byte for byte, and orient or look given wrongly is refused before the helper hears of it', async () => {
  const { helper, rt } = await runtime()
  const say = async (args: Record<string, unknown>) => JSON.stringify(await callTool(rt, 'desktop_windows', args))
  // The bytes this tool answered with before it took orient.
  const plain = '{"windows":[{"window":11,"frame":{"x":0,"y":0,"width":800,"height":600},"bundle":"com.apple.Mail","app":"Mail","title":"Inbox","onScreen":true},{"window":12,"frame":{"x":0,"y":0,"width":600,"height":400},"bundle":"com.apple.Notes","app":"Notes","title":"Notes","onScreen":true}]}'
  const lines = '{"lines":["11 Mail \\"Inbox\\" @0,0 800×600","12 Notes \\"Notes\\" @0,0 600×400"]}'
  assert.deepEqual([await say({}), await say({ lines: true })], [plain, lines])
  // Off is as left out.
  for (const off of [{ orient: false }, { look: false }, { orient: false, look: false }]) assert.deepEqual([await say(off), await say({ ...off, lines: true })], [plain, lines], JSON.stringify(off))
  helper.extraWindows = [
    { ...FERRY, window: 61, pid: 410, bundle: 'com.apple.WindowServer', app: 'Window Server', title: 'Menubar', frame: { x: 0, y: 0, width: 1728, height: 37 }, system_chrome: true },
    { ...FERRY, window: 4800, title: 'Timetable', frame: { x: 40, y: 38, width: 1440, height: 900 }, front: true, held_by: 'agent-7' },
    { ...FERRY, window: 4801, title: '', frame: { x: -1200, y: 64, width: 980, height: 700 }, minimized: true, onscreen: false },
    { ...FERRY, window: 4802, title: 'Fares', frame: { x: 300, y: 200, width: 800, height: 500 } },
  ]
  assert.equal(await say({ app: 'Ferry' }), '{"windows":[{"window":4800,"frame":{"x":40,"y":38,"width":1440,"height":900},"pid":5300,"bundle":"com.example.ferrydesk","app":"Ferry Desk","title":"Timetable","display":1,"minimized":false,"onScreen":true,"front":true,"heldBy":"agent-7"},{"window":4801,"frame":{"x":-1200,"y":64,"width":980,"height":700},"pid":5300,"bundle":"com.example.ferrydesk","app":"Ferry Desk","title":"","display":1,"minimized":true,"onScreen":false,"front":false},{"window":4802,"frame":{"x":300,"y":200,"width":800,"height":500},"pid":5300,"bundle":"com.example.ferrydesk","app":"Ferry Desk","title":"Fares","display":1,"minimized":false,"onScreen":true,"front":false}]}')
  assert.equal(await say({ app: 'Ferry', lines: true, onScreenOnly: true }), '{"lines":["4800 Ferry Desk \\"Timetable\\" @40,38 1440×900 front held by \\"agent-7\\"","4802 Ferry Desk \\"Fares\\" @300,200 800×500"]}')
  assert.equal(await say({ titleContains: 'fares', systemChrome: false }), '{"windows":[{"window":4802,"frame":{"x":300,"y":200,"width":800,"height":500},"pid":5300,"bundle":"com.example.ferrydesk","app":"Ferry Desk","title":"Fares","display":1,"minimized":false,"onScreen":true,"front":false}]}')
  assert.equal(await say({ app: 'Nowhere' }), '{"windows":[]}')

  // What is asked wrongly is refused as it is read: the helper is not asked, and a batch knows before its first step.
  helper.calls.length = 0
  const said = async (args: Record<string, unknown>) => { const refused = await refusal(callTool(rt, 'desktop_windows', args)); return [refused.code, refused.message] }
  const which = ['bad_request', 'orient needs app or titleContains: say which window to start in']
  assert.deepEqual([await said({ orient: true }), await said({ orient: true, app: '  ', lines: true })], [which, which])
  assert.deepEqual(await said({ orient: true, app: 'Mail', gone: true, waitMs: 0 }), ['bad_request', 'orient reads a window that is there, and gone waits until none is: leave one of them out'])
  assert.deepEqual(await said({ look: true, app: 'Mail' }), ['bad_request', 'look is the picture of the window an orient call reads: give orient: true beside it. desktop_look takes a picture of any window'])
  const batch = await refusal(callTool(rt, 'desktop_batch', { steps: [{ tool: 'desktop_act', args: { act: 'press', window: 11, target: 'ref:e3' } }, { tool: 'desktop_windows', args: { orient: true } }] }))
  assert.deepEqual([batch.code, batch.message], ['bad_request', `steps[1]: ${which[1]}`])
  assert.equal(helper.calls.length, 0)
  const cli = await run(...OFF, 'windows', '--orient')
  assert.deepEqual([cli.code, cli.json?.error?.code, cli.json?.error?.message], [1, ...which])
  assert.equal((await run(...OFF, 'windows', '--look', '--app', 'Mail')).json?.error?.code, 'bad_request')
  await rt.session.close()
})

test('over MCP an orient call with look attaches its picture, and the server and the skill teach orient, then one batch that ends with its check', async () => {
  const { helper, rt } = await ferry()
  const server = new McpServer(rt)
  type Sent = { content: { type: string; text?: string; data?: string; mimeType?: string }[]; structuredContent: any; isError: boolean }
  const call = async (args: Record<string, unknown>, name = 'desktop_windows') => (await server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }))!.result as Sent
  const pictured = await call({ orient: true, app: 'Ferry', look: true })
  assert.deepEqual(pictured.content.map(c => [c.type, c.mimeType]), [['text', undefined], ['image', 'image/jpeg']])
  assert.equal(pictured.content[1]!.data, readFileSync(SHOT).toString('base64'))
  assert.deepEqual(JSON.parse(pictured.content[0]!.text!), pictured.structuredContent)
  // The picture's part has what a look says of one. The tree an annotated look carries is the read, said once.
  const { shot, ...look } = (pictured.structuredContent as Oriented).orient.look!
  assert.match(shot, /^shot_/)
  assert.deepEqual(look, { path: SHOT, size: { width: 1600, height: 1200 }, scale: 2, generation: 1 })
  assert.deepEqual(helper.of('capture').map(f => [f.target.window, f.annotate]), [[4800, true]])
  assert.deepEqual([pictured.isError, pictured.structuredContent.orient.ax.text], [false, FERRY_TREE])

  // Without look the text goes alone. An orient call that is a step of a batch has its picture attached as a look
  // step has: after the text, under a line that names its step and its shot.
  assert.deepEqual((await call({ orient: true, app: 'Ferry' })).content.map(c => c.type), ['text'])
  const pictures = async (...steps: object[]) => {
    const batch = await call({ steps }, 'desktop_batch')
    return { batch, blocks: batch.content.slice(1).map(c => c.type === 'image' ? [c.type, c.mimeType, c.data] : [c.type, c.text]), omitted: batch.structuredContent.imagesOmitted }
  }
  const oriented = { tool: 'desktop_windows', args: { orient: true, app: 'Ferry', look: true } }
  const jpeg = ['image', 'image/jpeg', readFileSync(SHOT).toString('base64')]
  const step = await pictures(oriented)
  const stepLook = step.batch.structuredContent.results[0].result.orient.look
  assert.deepEqual([step.batch.structuredContent.ok, stepLook.path, step.blocks, step.omitted], [true, SHOT, [['text', `steps[0] ${stepLook.shot}`], jpeg], undefined])
  // It is one of the batch's pictures: a look after it that wrote the same file is the one attached, and the step is in imagesOmitted.
  const two = await pictures(oriented, { tool: 'desktop_look', args: { window: 4800 } })
  assert.deepEqual([two.blocks, two.omitted], [[['text', `steps[1] ${two.batch.structuredContent.results[1].result.shot}`], jpeg], [0]])
  // A step that asked for no picture, one that only lists and one whose picture was refused attach none.
  helper.refuse.capture = new ScreenRefusal('no_grant', 'Clara Screen has no Screen Recording grant', { detail: { grant: 'screen_recording' } })
  const none = await pictures({ tool: 'desktop_windows', args: { orient: true, app: 'Ferry' } }, { tool: 'desktop_windows', args: { app: 'Ferry', lines: true } }, oriented)
  assert.deepEqual([none.batch.structuredContent.ok, none.batch.structuredContent.results[2].result.orient.look.error.code, none.blocks, none.omitted], [true, 'no_grant', [], undefined])
  delete helper.refuse.capture
  assert.ok(skillSource.includes('`look: true` (CLI `--look`) adds an annotated picture, attached over MCP, also when the orient call is a step of a batch.'))

  const init = await server.handle({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: MCP_PROTOCOL_VERSIONS[0] } })
  const { instructions } = init!.result as { instructions: string }
  assert.match(instructions, /Start with desktop_windows: with orient: true and an app or part of a title, that one call lists the windows and reads the best one, with any blocker and what policy lets you do there/)
  assert.match(instructions, /Then send the steps you have planned as one desktop_batch that ends with its check: an expect, a read or a look\. Read again when it stopped or lists a step as unverified\./)
  // The skill says the same of both surfaces, and keeps the calls one by one for what orient leaves out.
  const skill = skillSource.replace(/\s+/g, ' ')
  for (const words of ['**Start with one orient call.** `desktop_windows` with `orient: true` and `app` or `titleContains` (CLI `windows --app "Ferry Desk" --orient`)', 'A part that could not be read has `error` in its place', 'End a batch with its own check: an `expect`', 'Read again in a call of its own only when the batch stopped or lists a step in `unverified`', '1. Call `desktop_windows` with `lines: true`', '2. Call `desktop_health`', '3. Call `desktop_policy`']) assert.ok(skill.includes(words), words)
  await rt.session.close()
})

test('over MCP, in a batch, from the tool table and in an orient call, an annotated look gives its legend only to a caller that may read the tree', async () => {
  type Sent = { content: { type: string; text?: string }[]; structuredContent: any; isError: boolean }
  const call = async (rt: Runtime, name: string, args: object) =>
    (await new McpServer(rt).handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }))!.result as Sent
  const look = { window: 4800, annotate: true }
  // The helper sends the window's tree with an annotated picture (FerryHelper): a line for each element.
  const OF_TREE = /AXButton|Sailing/

  // The tool list names both keys where it says what annotate does, and the skill says what they are.
  const annotate = (TOOLS.find(t => t.name === 'desktop_look')!.inputSchema.properties as Record<string, { description?: string }>).annotate!
  assert.match(annotate.description!, /\(ax, or axWithheld\)/)
  assert.ok(skillSource.includes('The result has `ax`, the list of them, or `axWithheld`, which says why policy keeps that text from you'))

  // A caller that may read the tree gets the legend over MCP, as before.
  const reader = await ferry()
  const told = await call(reader.rt, 'desktop_look', look)
  assert.deepEqual([told.isError, told.structuredContent.ax, 'axWithheld' in told.structuredContent], [false, FERRY_TREE, false])
  await reader.rt.session.close()

  // A caller that may look and may not read the tree: by a rule that denies the read, and by one that needs a
  // person's yes for it. The stock runtime has nothing set up to ask, so that read is refused there, and the word
  // is the code it is refused with.
  for (const [ax, word] of [['deny', 'policy_denied'], ['prompt', 'approval_unavailable']] as const) {
    const made = await ferry({ profile: 'pictures', effects: { 'observe.ax': ax } })
    // tools/call: the picture with its marks and the word, and no line of the tree in what the server says.
    const seen = await call(made.rt, 'desktop_look', look)
    assert.deepEqual([seen.isError, seen.structuredContent.path, seen.structuredContent.axWithheld, 'ax' in seen.structuredContent, seen.content.map(c => c.type)], [false, SHOT, word, false, ['text', 'image']], ax)
    assert.doesNotMatch(seen.content[0]!.text!, OF_TREE)
    // A step of a batch.
    const batch = await call(made.rt, 'desktop_batch', { steps: [{ tool: 'desktop_look', args: look }] })
    const step = batch.structuredContent.results[0] as { ok: boolean; result: Record<string, unknown> }
    assert.deepEqual([batch.isError, step.ok, step.result.axWithheld, 'ax' in step.result], [false, true, word, false], ax)
    assert.doesNotMatch(JSON.stringify(batch.structuredContent), OF_TREE)
    // The tool table, which the CLI's look command calls.
    assert.deepEqual(toolCall(['look'], { window: '4800', annotate: true }), { name: 'desktop_look', args: look })
    const direct = await callTool(made.rt, 'desktop_look', look) as Record<string, unknown>
    assert.deepEqual([direct.axWithheld, 'ax' in direct, OF_TREE.test(JSON.stringify(direct))], [word, false, false], ax)
    // An orient call with look: its picture has the word, and the read beside it is refused with that code.
    const oriented = await made.orient({ app: 'Ferry', look: true })
    assert.deepEqual([oriented.orient.look?.axWithheld, 'ax' in oriented.orient.look!, oriented.orient.ax?.error?.code], [word, false, word], ax)
    assert.doesNotMatch(JSON.stringify(oriented), OF_TREE)
    // The helper drew the marks each time, and was asked for no read.
    assert.deepEqual([made.helper.of('capture').map(f => f.annotate), made.helper.of('ax_tree').length], [[true, true, true, true], 0], ax)
    await made.rt.session.close()
  }
})

test('over MCP, in a batch and from the tool table, an act names what it acted on only to a caller that may read the tree', async () => {
  // A helper that names what it acted on, as the real one does: the element's role and label, and the line of what was pressed.
  const SAILING = 'Sailing 3 to Island'
  const OF_ELEMENT = /Sailing|button/
  const naming = (made: Awaited<ReturnType<typeof ferry>>) => {
    const request = made.helper.request.bind(made.helper)
    made.helper.request = async (op, fields) => {
      const reply = await request(op, fields)
      return op === 'act' ? { ...reply, effect: 'changed', acted: { role: 'button', label: SAILING }, picked: `button "${SAILING}"` } : reply
    }
    return made
  }
  const press = { act: 'press', window: 4800, target: { ref: 'e3' } }
  const call = async (rt: Runtime, name: string, args: object) =>
    (await new McpServer(rt).handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }))!.result as { isError: boolean; structuredContent: any }

  // A caller that may read the tree is told the element over MCP, as before.
  const reader = naming(await ferry())
  const told = await call(reader.rt, 'desktop_act', press)
  assert.deepEqual([told.isError, told.structuredContent.acted, 'axWithheld' in told.structuredContent], [false, { role: 'button', label: SAILING }, false])
  await reader.rt.session.close()

  // A caller that may act and may not read the tree: by a rule that denies the read, and by one that needs a
  // person's yes for it. The stock runtime has nothing set up to ask, so that read is refused there, and the word
  // is the code it is refused with.
  for (const [ax, word] of [['deny', 'policy_denied'], ['prompt', 'approval_unavailable']] as const) {
    const made = naming(await ferry({ profile: 'acts', effects: { 'observe.ax': ax } }))
    // tools/call: the answer has the word, and neither the role nor the label is in anything the server sends.
    const done = await call(made.rt, 'desktop_act', press)
    assert.deepEqual([done.isError, done.structuredContent.axWithheld, 'acted' in done.structuredContent, done.structuredContent.effect, done.structuredContent.sent], [false, word, false, 'changed', true], ax)
    // The steps of a batch, whole and compact, by a ref and by a point.
    for (const compact of [false, true]) {
      const batch = await call(made.rt, 'desktop_batch', { compact, steps: [{ tool: 'desktop_act', args: press }, { tool: 'desktop_act', args: { act: 'click', window: 4800, target: { point: { x: 60, y: 80 } } } }] })
      const results = batch.structuredContent.results as { ok: boolean; result?: { axWithheld?: string } }[]
      assert.deepEqual([batch.isError, results.map(step => [step.ok, step.result?.axWithheld])], [false, [[true, word], [true, word]]], `${ax}, compact ${compact}`)
      assert.doesNotMatch(JSON.stringify(batch), OF_ELEMENT)
    }
    // A refusal: its code and whether it can be sent again reach the client, and the helper's sentence does not.
    made.helper.refuse.act = refusalFromHelper({ error: 'stale_ref', detail: `e3 changed since it was read: its name was "Sailing 2 to Island" and is now "${SAILING}"; read it again`, retryable: true })
    const refused = await call(made.rt, 'desktop_act', press)
    const error = refused.structuredContent.error as { code: string; retryable?: boolean; sent?: boolean; detail: Record<string, unknown> }
    assert.deepEqual([refused.isError, error.code, error.retryable, error.sent, error.detail.axWithheld], [true, 'stale_ref', true, false, word], ax)
    assert.doesNotMatch(JSON.stringify([done, refused]), OF_ELEMENT)
    // The tool table, which the CLI's act command calls, answers the same.
    delete made.helper.refuse.act
    assert.equal(toolCall(['act', 'press'], { window: '4800', target: 'e3' }).name, 'desktop_act')
    const direct = await callTool(made.rt, 'desktop_act', press) as Record<string, unknown>
    assert.deepEqual([direct.axWithheld, 'acted' in direct, OF_ELEMENT.test(JSON.stringify(direct))], [word, false, false], ax)
    // Nothing was read for any of it.
    assert.equal(made.helper.of('ax_tree').length, 0, ax)
    await made.rt.session.close()
  }
})

test('batch reports its final handback and leaves an explicit replacement foreground lease alone', async () => {
  const { helper, rt } = await runtime()
  const request = helper.request.bind(helper)
  helper.request = async (op, fields) => {
    const reply = await request(op, fields)
    return op === 'lease_clear' ? { focus_restored: false } : reply
  }
  const act = { tool: 'desktop_act', args: { window: 11, act: 'focus', method: 'foreground' } }
  const lease = (action: string) => ({ tool: 'desktop_lease', args: { window: 'foreground', action } })
  const batch = (...steps: object[]) => callTool(rt, 'desktop_batch', { steps }) as Promise<{ ok: boolean; focusRestored?: boolean }>
  const plain = await batch(act)
  assert.deepEqual([plain.ok, plain.focusRestored], [true, false])
  const changed = await batch(act, lease('release'), lease('hold'))
  assert.deepEqual([changed.ok, changed.focusRestored], [true, undefined])
  assert.equal(rt.session.leases.holds('foreground', rt.caller.id), true)
  await rt.session.close()
})

test('CLI and MCP deliver the same checked act, intent and batch with failures visible to callers', async () => {
  const helper = new ScriptedHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY })
  const server = new McpServer(rt)
  const expect = { ax: { exactName: 'Ready', exists: false }, waitMs: 0 }
  const flags = { window: '11', target: 'ref:e3', expect: JSON.stringify(expect) }
  const calls = [toolCall(['act', 'click'], flags), toolCall(['intent', 'click'], flags),
    toolCall(['batch'], { steps: JSON.stringify([{ tool: 'desktop_act', args: { window: 11, act: 'keys', keys: ['tab'] } }]), compact: true, expect: flags.expect })]
  for (const call of calls) {
    assert.deepEqual(call.args.expect, expect)
    assert.ok(TOOLS.find(t => t.name === call.name)?.inputSchema.properties.expect)
    for (const exists of [false, true]) {
      helper.tree = () => exists ? { text: 'e5 AXButton "Ready"', refs: 1 } : { refs: 0, text: '' }
      const reply = await server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: call.name, arguments: call.args } })
      const { isError, structuredContent: result } = reply!.result as any
      assert.deepEqual([isError, toolFailed(call.name, result), result.ok, result.verification.outcome], [exists, exists, !exists, exists ? 'failed' : 'verified'])
    }
  }
  assert.equal(helper.of('act').length, 6)
  assert.equal((await run('act', 'click', '--expect', '{', ...OFF)).code, 2)
  assert.equal((await run('help')).out.includes('--expect'), true)
  await rt.session.close()
})

test('batch checks validate before input and compact receipts retain focus, evidence and failed raw responses', async () => {
  const helper = new ScriptedHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY })
  const action = { tool: 'desktop_act', args: { window: 11, act: 'click', method: 'foreground', target: 'point:3,4' } }
  const expect = { ax: { exactName: 'Done', focused: true }, waitMs: 0 }
  for (const invalid of [null, {}, { ax: {} }, { ax: { role: 'row', selected: 'true' } }, { window: { closed: true }, waitMs: 30001 },
    { ax: { role: 'row', exists: false, focused: true } }, { ...expect, extraneous: true }]) {
    await assert.rejects(callTool(rt, 'desktop_batch', { steps: [action, { ...action, expect: invalid }] }), refusedAs('bad_request'))
  }
  assert.equal(helper.of('act').length, 0)
  const request = helper.request.bind(helper)
  helper.request = async (op, fields) => op === 'lease_clear' ? { focus_restored: true } : request(op, fields)
  helper.act = () => ({ method_used: 'foreground', effect: 'unknown', took_focus: true, focus_restored: false, diagnostic: 'raw' })
  helper.tree = () => ({ text: 'e2 AXButton "Done" focused', refs: 1 })
  const batch = await callTool(rt, 'desktop_batch', { compact: true, steps: [
    { ...action, expect }, { ...action, args: { ...action.args, expect: { ax: { role: 'button', focused: false }, waitMs: 0 } } }, action,
  ] }) as any
  assert.deepEqual([batch.failedAt, batch.stopped, batch.unverified, batch.focusRestored], [1, true, undefined, true])
  const [good, failed] = batch.results.map((e: any) => e.result)
  assert.deepEqual([good.tookFocus, good.focusRestored, good.raw, good.verification.outcome], [true, undefined, undefined, 'verified'])
  assert.deepEqual([failed.tookFocus, failed.raw.diagnostic, failed.verification.outcome], [true, 'raw', 'failed'])
  assert.equal(helper.of('act').length, 2)
  await rt.session.close()
})

test('choose reaches the helper from an intent and from an act, a compact receipt keeps what was chosen, and a miss keeps what is offered', async () => {
  const helper = new ScriptedHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY })
  const sent: Record<string, any>[] = []
  helper.tree = () => ({ text: 'e1 AXStaticText "Deck"\ne2 AXPopUpButton "Deck" value="Main deck"', refs: 2 })
  helper.act = f => { sent.push(f); return { method_used: 'ax', effect: 'changed', took_focus: false, chosen: 'Upper deck', value_after: 'Upper deck', verified: true, delivery: 'ax_press' } }
  const intent = await callTool(rt, 'desktop_intent', { verb: 'choose', window: 11, target: 'Deck', text: 'upper' }) as any
  assert.deepEqual([intent.ok, intent.backendUsed, intent.detail.ref, intent.detail.chosen, intent.detail.valueAfter, intent.detail.verified], [true, 'ax', 'e2', 'Upper deck', 'Upper deck', true])
  assert.deepEqual([sent[0]!.act, sent[0]!.name, sent[0]!.text, sent[0]!.target, sent[0]!.method], ['action', 'choose', 'upper', { ref: 'e2' }, undefined])
  // Pinned to accessibility it may press and select, and sends no key.
  await callTool(rt, 'desktop_intent', { intent: 'choose', window: 11, target: 'ref:e2', text: 'Upper deck', strategy: 'ax' })
  assert.deepEqual([sent[1]!.method, sent[1]!.text], ['ax', 'Upper deck'])

  const batch = await callTool(rt, 'desktop_batch', { compact: true, steps: [{ tool: 'desktop_act', args: { window: 11, act: 'action', name: 'choose', target: 'ref:e2', text: 'Upper deck' } }] }) as any
  assert.deepEqual([batch.ok, batch.results[0].result.choice, batch.results[0].result.raw], [true, { chosen: 'Upper deck', valueAfter: 'Upper deck', verified: true, delivery: 'ax_press' }, undefined])

  helper.act = () => { throw refusalFromHelper({ error: 'failed', retryable: false, detail: 'no option matches "Lower": it offers Main deck, Upper deck. Nothing was chosen.', reason: 'option_not_found', options: ['Main deck', 'Upper deck'] }) }
  const miss = await callTool(rt, 'desktop_intent', { verb: 'choose', window: 11, target: 'Deck', text: 'Lower' }) as any
  assert.deepEqual([miss.ok, miss.error.code, miss.error.detail.options, miss.triedBackends], [false, 'not_found', ['Main deck', 'Upper deck'], ['ax']])
  const act = await callTool(rt, 'desktop_act', { window: 11, act: 'action', name: 'choose', target: 'ref:e2', text: 'Lower' }).catch(e => e) as ScreenRefusal
  assert.deepEqual([act.code, act.detail?.reason, act.detail?.options], ['unavailable', 'option_not_found', ['Main deck', 'Upper deck']])
  const blank = await refusal(callTool(rt, 'desktop_intent', { verb: 'choose', window: 11, target: 'Deck' }))
  assert.deepEqual([blank.code, blank.message], ['bad_request', 'choose needs a target and text: the option to choose'])

  // A text that fits several options comes back as not_found with the candidates, and their places where they read the same.
  helper.act = () => { throw refusalFromHelper({ error: 'failed', retryable: false, detail: '2 options read "Main deck" and cannot be told apart by their text: they are number 1 and 3 of the 3 that were read. choose takes no position. Read the control and press the one that is meant by its ref. Nothing was sent.',
    reason: 'option_ambiguous', matches: 2, candidates: ['Main deck', 'Main deck'], positions: [1, 3] }) }
  const twins = await callTool(rt, 'desktop_intent', { verb: 'choose', window: 11, target: 'Deck', text: 'Main deck' }) as any
  assert.deepEqual([twins.ok, twins.error.code, twins.error.retryable, twins.error.detail.matches, twins.error.detail.candidates, twins.error.detail.positions, twins.triedBackends],
    [false, 'not_found', false, 2, ['Main deck', 'Main deck'], [1, 3], ['ax']])
  // A list read in part is not a miss, and the route with the window in front is tried.
  helper.act = () => { throw refusalFromHelper({ error: 'failed', retryable: false, detail: 'no option matches "Lower" among the 1000 entries that could be read, and the list was not read in full, so the option may be in the rest.', reason: 'options_unread', options: ['Main deck'], read: 1000 }) }
  const partly = await callTool(rt, 'desktop_intent', { verb: 'choose', window: 11, target: 'Deck', text: 'Lower' }) as any
  assert.deepEqual([partly.ok, partly.error.code, partly.error.detail.reason, partly.error.detail.read, partly.triedBackends[0]], [false, 'unavailable', 'options_unread', 1000, 'ax'])
  // choose takes no position: an argument that names one is refused, and nothing is sent for it.
  const before = sent.length
  for (const extra of [{ index: 2 }, { position: 2 }]) {
    await assert.rejects(callTool(rt, 'desktop_intent', { verb: 'choose', window: 11, target: 'Deck', text: 'Main deck', ...extra }), { code: 'bad_request' }, JSON.stringify(extra))
  }
  assert.equal(sent.length, before)
  await rt.session.close()
})

test('a batch lists a choice that its control did not read back, whatever was seen to change', async () => {
  const helper = new ScriptedHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY })
  helper.tree = () => ({ text: 'e1 AXStaticText "Cabin"\ne2 AXComboBox "Cabin class" value="Suite"', refs: 2 })
  // The list went away on the press and the field shows the name the call typed there: something was seen to
  // change, and the control did not read the option as chosen.
  let said: HelperReply = { effect: 'changed', verified: false, filtered: true }
  helper.act = () => ({ method_used: 'ax', took_focus: false, chosen: 'Suite', value_after: 'Suite', delivery: 'ax_press', ...said })
  const intent = { tool: 'desktop_intent', args: { verb: 'choose', window: 11, target: 'ref:e2', text: 'Suite' } }
  const act = { tool: 'desktop_act', args: { act: 'action', name: 'choose', window: 11, target: 'ref:e2', text: 'Suite' } }
  /** What a batch of these steps lists as unverified, once every step of it passed. */
  const unverified = async (steps: unknown[]): Promise<number[] | undefined> => {
    const batch = await callTool(rt, 'desktop_batch', { steps }) as any
    assert.deepEqual([batch.ok, batch.completed], [true, steps.length], JSON.stringify(batch.results))
    return batch.unverified
  }
  const alone = await callTool(rt, 'desktop_batch', { steps: [intent, act] }) as any
  assert.deepEqual([alone.ok, alone.unverified], [true, [0, 1]])
  assert.deepEqual([alone.results[0].result.detail.verified, alone.results[0].result.detail.effect, alone.results[1].result.choice.verified, alone.results[1].result.effect], [false, 'changed', false, 'changed'])
  // A step that requires an effect has one, and is listed all the same: what changed is the list that went away.
  assert.deepEqual(await unverified([{ ...intent, requireEffect: 'changed' }, { ...act, requireEffect: true }]), [0, 1])
  // A step's own check is the caller's proof: one that passed is not listed.
  const expect = { ax: { exactName: 'Cabin class', exists: true }, waitMs: 0 }
  assert.deepEqual(await unverified([{ ...intent, expect }, { ...act, expect }]), undefined)
  // A choice that its control read back is not listed. Neither is an option that was found chosen, with nothing sent.
  said = { effect: 'changed', verified: true }
  assert.deepEqual(await unverified([intent, act]), undefined)
  said = { effect: 'no_effect', verified: true, already: true, delivery: 'none' }
  assert.deepEqual(await unverified([intent, act]), undefined)
  await rt.session.close()
})

test('incidental title or chrome changes cannot carry a click or double click through a guarded batch', async () => {
  const helper = new ScriptedHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY })
  const keys = { tool: 'desktop_act', args: { window: 11, act: 'keys', keys: ['tab'] } }
  for (const tool of ['desktop_act', 'desktop_intent']) {
    for (const [count, change] of [[1, { chrome_opened: [92] }], [2, { window_title: '* Budget' }]] as const) {
      const args = { window: 11, target: 'point:10,20', count, ...(tool === 'desktop_act' ? { act: 'click' } : { verb: 'click', strategy: 'event' }) }
      helper.act = () => ({ method_used: 'event', effect: 'changed', ...change })
      for (const requireEffect of [undefined, true, 'changed']) {
        const result = await callTool(rt, 'desktop_batch', { steps: [{ tool, args, requireEffect }, keys] }) as any
        assert.deepEqual([result.failedAt, result.results.length, result.results[0].error.detail.incidentalChange, result.results[0].error.detail.reason], [0, 1, true, 'click_unseen'])
      }
      const menu = await callTool(rt, tool, { ...args, button: 'right', count: 1 }) as any
      assert.equal(menu.effect ?? menu.detail.effect, 'changed')
    }
  }
  assert.equal(helper.of('act').some(f => f.act === 'keys'), false)
  await rt.session.close()
})

test('a click the helper saw change at its target carries a batch on, whatever else changed', async () => {
  const helper = new ScriptedHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY })
  const keys = { tool: 'desktop_act', args: { window: 11, act: 'keys', keys: ['tab'] } }
  const click = { tool: 'desktop_act', args: { window: 11, act: 'click', target: 'point:10,20' } }
  const run = async (reply: Record<string, unknown>) => {
    helper.act = f => f.act === 'click' ? { method_used: 'event', effect: 'changed', ...reply } : { method_used: 'event' }
    return await callTool(rt, 'desktop_batch', { steps: [click, keys] }) as any
  }
  // The menu bar's capture mark used to come back as chrome_opened on every background click. With the picture
  // around the point changed too, the keys follow.
  const seen = await run({ chrome_opened: [92, 93], basis: ['pixels', 'chrome'] })
  assert.deepEqual([seen.ok, seen.completed, seen.results[0].result.effect, seen.results[0].result.basis], [true, 2, 'changed', ['pixels', 'chrome']])
  const retitled = await run({ window_title: '* Budget', basis: ['pixels'] })
  assert.deepEqual([retitled.ok, retitled.completed], [true, 2])
  // A verdict that rests on a window above the app alone still stops them.
  const elsewhere = await run({ chrome_opened: [92], basis: ['chrome'] })
  assert.deepEqual([elsewhere.failedAt, elsewhere.results[0].error.code, elsewhere.results[0].error.detail.incidentalChange], [0, 'no_effect', true])
  assert.equal(helper.of('act').filter(f => f.act === 'keys').length, 2)
  await rt.session.close()
})

test('keys with no target do not follow a click that left its control closed, and such a click is listed as unverified', async () => {
  const helper = new ScriptedHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY })
  // What the helper answers a click that it delivered and whose control still reads closed. Anything that painted
  // in the window during its watch stands beside that as a change.
  let reply: HelperReply = { method_used: 'ax', effect: 'changed', basis: ['window_pixels'], still_closed: true }
  helper.act = f => f.act === 'keys' || f.act === 'type' ? { method_used: 'event', effect: 'unknown' } : reply
  const click = { tool: 'desktop_act', args: { window: 11, act: 'click', target: 'ref:e3' } }
  const routed = { tool: 'desktop_intent', args: { window: 11, verb: 'click', target: 'ref:e3', strategy: 'ax' } }
  const keys = { tool: 'desktop_act', args: { window: 11, act: 'keys', keys: ['down'] } }
  const type = { tool: 'desktop_act', args: { window: 11, act: 'type', text: 'Harbour' } }
  const followed = (): number => helper.of('act').filter(a => a.act === 'keys' || a.act === 'type').length
  const batch = (steps: object[], extra: object = {}) => callTool(rt, 'desktop_batch', { steps, ...extra }) as Promise<any>
  const closedOf = (result: any): unknown => result.stillClosed ?? result.detail?.stillClosed

  // The smallest case: the click, then a key for the list it was to open. The list did not open, so the key would
  // go to whatever has the keyboard. The batch ends at the click, by the rule alone or by the caller's own word.
  for (const first of [click, routed]) {
    for (const blind of [keys, type]) {
      for (const required of [{}, { requireEffect: true }, { requireEffect: 'changed' }]) {
        const label = `${first.tool} then ${blind.args.act} ${JSON.stringify(required)}`
        const before = followed()
        const stopped = await batch([{ ...first, ...required }, blind])
        const step = stopped.results[0]
        assert.deepEqual([stopped.ok, stopped.completed, stopped.failedAt, stopped.stopped, stopped.results.length, stopped.unverified, followed() - before],
          [false, 0, 0, true, 1, undefined, 0], label)
        assert.deepEqual([step.ok, closedOf(step.result), step.error.code, step.error.retryable, step.error.detail.stillClosed, step.error.detail.effect, step.error.detail.step],
          [false, true, 'no_effect', false, true, 'changed', 0], label)
        assert.equal(toolFailed('desktop_batch', stopped), true, label)
      }
    }
  }
  const stopped = await batch([click, keys])
  assert.deepEqual(stopped.results[0].error.detail, { step: 0, effect: 'changed', reason: 'click_unseen', required: 'not_no_effect', stillClosed: true, methodUsed: 'ax' })
  assert.equal(stopped.results[0].error.message, 'steps[0] was delivered by ax and its control still reads closed: what else was seen to change does not show that it opened. The keys after it name no target and would go wherever the keyboard is. Look at the window first, or set requireEffect false on this step to let them follow.')

  // With nothing else seen to change the helper says unknown beside it, which lets keys follow any other click.
  reply = { method_used: 'event', effect: 'unknown', still_closed: true }
  const noSign = await batch([click, keys])
  assert.deepEqual([noSign.failedAt, noSign.results.length, noSign.results[0].error.detail], [0, 1, { step: 0, effect: 'unknown', reason: 'click_unseen', required: 'not_no_effect', stillClosed: true, methodUsed: 'event' }])
  assert.equal(noSign.results[0].error.message, 'steps[0] was delivered by event and its control still reads closed. The keys after it name no target and would go wherever the keyboard is. Look at the window first, or set requireEffect false on this step to let them follow.')
  // A control that still reads closed is said as that, also where keyboard focus is all that was seen to move.
  reply = { method_used: 'event', effect: 'changed', basis: ['focus'], still_closed: true }
  const both = await batch([click, keys])
  assert.deepEqual([both.failedAt, both.results[0].error.detail], [0, { step: 0, effect: 'changed', reason: 'click_unseen', required: 'not_no_effect', stillClosed: true, methodUsed: 'event' }])
  reply = { method_used: 'event', effect: 'unknown' }
  const plain = await batch([click, keys])
  assert.deepEqual([plain.ok, plain.completed], [true, 2], 'a click that says nothing of a closed control is judged as it was')

  // A step that asks for no effect is taken at its word: the keys follow, and the click is listed as not verified,
  // although its reply says that something changed.
  reply = { method_used: 'ax', effect: 'changed', basis: ['window_pixels'], still_closed: true }
  const sent = followed()
  const waived = await batch([{ ...click, requireEffect: false }, keys])
  assert.deepEqual([waived.ok, waived.completed, waived.unverified, followed() - sent], [true, 2, [0, 1], 1])
  // Keys that name their target need nothing of the click, and neither does a batch that ends with it. The click
  // is listed there too: what changed beside a control that still reads closed is not the click seen to work.
  const aimed = await batch([click, { tool: 'desktop_act', args: { window: 11, act: 'type', text: '2.5', target: 'ref:e5' } }])
  assert.deepEqual([aimed.ok, aimed.completed, aimed.unverified?.includes(0)], [true, 2, true])
  for (const first of [click, routed]) {
    for (const required of [{}, { requireEffect: true }, { requireEffect: 'changed' }]) {
      const last = await batch([{ ...first, ...required }])
      assert.deepEqual([last.ok, last.completed, last.unverified, closedOf(last.results[0].result)], [true, 1, [0], true], `${first.tool} ${JSON.stringify(required)}`)
    }
  }
  // The same change beside a control that opened is the click seen to work.
  reply = { method_used: 'ax', effect: 'changed', basis: ['window_pixels'] }
  const opened = await batch([click, keys])
  assert.deepEqual([opened.ok, opened.completed, opened.unverified], [true, 2, [1]])
  await rt.session.close()
})

test('keys with no target do not follow a click of which only keyboard focus was seen to move', async () => {
  const helper = new ScriptedHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY })
  const keys = { tool: 'desktop_act', args: { window: 11, act: 'keys', keys: ['tab'] } }
  const type = { tool: 'desktop_act', args: { window: 11, act: 'type', text: 'Rye' } }
  const click = { tool: 'desktop_act', args: { window: 11, act: 'click', target: 'point:10,20' } }
  const after = (): number => helper.of('act').filter(f => f.act === 'keys' || f.act === 'type').length
  // What the helper says of the click: how it was sent, and what its verdict rests on.
  let said: Record<string, unknown> = {}
  helper.act = f => f.act === 'click' ? { method_used: 'event', effect: 'changed', ...said } : { method_used: 'event', effect: 'changed' }
  const run = async (steps: unknown[], reply: Record<string, unknown>, options: Record<string, unknown> = {}) => {
    said = reply
    const sent = after()
    const batch = await callTool(rt, 'desktop_batch', { steps, ...options }) as any
    return { batch, followed: after() - sent, error: batch.results[0].error }
  }

  // A grid that takes the keyboard and keeps the cell it had selected: the click changed nothing where it landed.
  // What changed elsewhere in the window does not show that it arrived either, and a new title beside it does not.
  for (const reply of [{ basis: ['focus'] }, { basis: ['window_pixels', 'focus'] }, { basis: ['chrome', 'focus'], chrome_opened: [92] }, { basis: ['focus'], window_title: '* Budget' }]) {
    for (const next of [keys, type]) {
      for (const requireEffect of [undefined, true, 'changed']) {
        const label = `${reply.basis} ${next.args.act} ${requireEffect}`
        const { batch, followed, error } = await run([{ ...click, ...(requireEffect === undefined ? {} : { requireEffect }) }, next], reply)
        assert.deepEqual([batch.ok, batch.failedAt, batch.stopped, batch.results.length, followed, error.code, error.retryable, error.detail],
          [false, 0, true, 1, 0, 'no_effect', false, { step: 0, effect: 'changed', reason: 'click_unseen', basis: reply.basis, methodUsed: 'event' }], label)
        assert.match(error.message, /^steps\[0\] was delivered by event and changed nothing where it clicked: keyboard focus moved, which does not show that the click arrived\. The keys after it have no target/, label)
      }
    }
  }
  // The same through an intent, which names its route.
  const routed = await run([{ tool: 'desktop_intent', args: { verb: 'click', window: 11, target: 'point:10,20', strategy: 'event' } }, keys], { basis: ['focus'] })
  assert.deepEqual([routed.batch.failedAt, routed.followed, routed.error.code, routed.error.detail],
    [0, 0, 'no_effect', { step: 0, effect: 'changed', reason: 'click_unseen', basis: ['focus'], methodUsed: 'window_event' }])
  // With continueOnError the batch ends there all the same: the keys are held back in either mode.
  const onward = await run([click, keys], { basis: ['focus'] }, { continueOnError: true })
  assert.deepEqual([onward.batch.ok, onward.batch.failedAt, onward.batch.stopped, onward.batch.results.map((r: { ok: boolean }) => r.ok), onward.followed], [false, 0, true, [false], 0])

  // Anything else at the target carries the keys, as it did.
  for (const basis of [['pixels'], ['pixels', 'chrome'], ['menu'], ['windows'], ['window_closed']]) {
    const seen = await run([click, keys], { basis })
    assert.deepEqual([seen.batch.ok, seen.batch.completed, seen.followed], [true, 2, 1], String(basis))
  }
  // An element pressed through accessibility is answered by the app, and focus is named for it only when it went
  // somewhere else than that element: what the press led to. So the keys follow.
  const byRef = { tool: 'desktop_act', args: { window: 11, act: 'click', target: 'ref:e3' } }
  for (const how of ['ax', 'ax_focus_key']) {
    const pressed = await run([byRef, keys], { method_used: how, basis: ['focus'] })
    assert.deepEqual([pressed.batch.ok, pressed.batch.completed, pressed.followed], [true, 2, 1], how)
  }
  // The same ref reached by a pointer event at its middle can be dropped like any click at a point. And a click
  // aimed by a point is held to it however the helper sent it: pressing what it found under the point included.
  const pointer = await run([byRef, keys], { method_used: 'event', basis: ['focus'] })
  assert.deepEqual([pointer.batch.failedAt, pointer.followed, pointer.error.detail], [0, 0, { step: 0, effect: 'changed', reason: 'click_unseen', basis: ['focus'], methodUsed: 'event' }])
  for (const target of ['point:10,20', '10,20', { point: { x: 10, y: 20 } }, { x: 10, y: 20 }]) {
    const picked = await run([{ tool: 'desktop_act', args: { window: 11, act: 'click', target } }, keys], { method_used: 'ax', picked: 'row "Rye"', basis: ['focus'] })
    assert.deepEqual([picked.batch.failedAt, picked.followed, picked.error.detail], [0, 0, { step: 0, effect: 'changed', reason: 'click_unseen', basis: ['focus'], methodUsed: 'ax' }], JSON.stringify(target))
  }
  // The caller's own word, keys that name their target, and a click that no keys follow.
  const optedOut = await run([{ ...click, requireEffect: false }, keys], { basis: ['focus'] })
  assert.deepEqual([optedOut.batch.ok, optedOut.batch.completed, optedOut.followed], [true, 2, 1])
  const aimed = await run([click, { tool: 'desktop_act', args: { window: 11, act: 'type', text: 'Rye', target: 'ref:e3' } }], { basis: ['focus'] })
  assert.deepEqual([aimed.batch.ok, aimed.batch.completed, aimed.followed], [true, 2, 1])
  const alone = await run([click], { basis: ['focus'] })
  assert.deepEqual([alone.batch.ok, alone.batch.completed], [true, 1])
  // Asked for an effect with no keys after it, such a click passes as it did: it changed something.
  const asked = await run([{ ...click, requireEffect: 'changed' }], { basis: ['focus'] })
  assert.deepEqual([asked.batch.ok, asked.batch.completed], [true, 1])
  // A step with a check of its own is judged by that check: it holds here, so the keys follow.
  helper.tree = () => ({ text: 'e2 AXButton "Done" focused', refs: 1 })
  const checked = await run([{ ...click, expect: { ax: { exactName: 'Done', focused: true }, waitMs: 0 } }, keys], { basis: ['focus'] })
  assert.deepEqual([checked.batch.ok, checked.batch.completed, checked.batch.results[0].result.verification.outcome, checked.followed], [true, 2, 'verified', 1])
  // The caller's own requireEffect beside that check asks for the effect as well, so the click is held to it there.
  const both = await run([{ ...click, requireEffect: true, expect: { ax: { exactName: 'Done', focused: true }, waitMs: 0 } }, keys], { basis: ['focus'] })
  assert.deepEqual([both.batch.failedAt, both.followed, both.error.code, both.error.detail.reason], [0, 0, 'no_effect', 'click_unseen'])
  // A press that only found its tab selected is a stop of the same rule: it names the reason beside already.
  helper.tree = f => f.ref && f.max_depth === 1
    ? { text: '', refs: 1, truncated: false, window: f.window, generation: 1, element: { ref: f.ref, role: 'AXRadioButton', value: '1' } }
    : { text: 'e3 AXRadioButton "Timetable" press', refs: 1, truncated: false, window: f.window, generation: 1 }
  helper.act = f => f.act === 'press' ? { method_used: 'ax', effect: 'no_effect' } : { method_used: 'event', effect: 'changed' }
  const selected = await run([{ tool: 'desktop_act', args: { window: 11, act: 'press', target: 'ref:e3', method: 'ax' } }, keys], {})
  assert.deepEqual([selected.batch.failedAt, selected.followed, selected.error.retryable, selected.error.detail],
    [0, 0, false, { step: 0, effect: 'no_effect', reason: 'click_unseen', required: 'not_no_effect', already: true, methodUsed: 'ax' }])
  // And where a batch is written: the tool's description and the skill name the reason.
  assert.match(TOOLS.find(t => t.name === 'desktop_batch')!.description, /a click by point, or one sent to an element as a pointer event, that only moved keyboard focus.*detail\.reason click_unseen/)
  assert.match(skillSource, /`error\.detail\.reason: "click_unseen"`/)
  await rt.session.close()
})

test('keys with no target stay the click\'s to answer for past a step that leaves the keyboard where it is, and a step that places it takes them over', async () => {
  const helper = new ScriptedHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY })
  // What the helper answers the first click or press of a batch, the one under test: here it was delivered and its
  // list still reads closed. Every step after it is answered as done, with something seen to change where it went.
  let first: HelperReply = { method_used: 'ax', effect: 'changed', basis: ['window_pixels'], still_closed: true }
  let answered = false
  helper.act = f => {
    if (f.act === 'keys' || f.act === 'type') return { method_used: 'event', effect: 'unknown' }
    if ((f.act === 'click' || f.act === 'press') && !answered) { answered = true; return first }
    return { method_used: f.method ?? 'auto', effect: 'changed', basis: ['pixels'] }
  }
  const act = (args: object) => ({ tool: 'desktop_act', args: { window: 11, ...args } })
  const intent = (args: object) => ({ tool: 'desktop_intent', args: { window: 11, ...args } })
  const click = act({ act: 'click', target: 'ref:e3' })
  const keys = act({ act: 'keys', keys: ['down'] })
  const type = act({ act: 'type', text: 'Harbour' })
  // The keys and text the helper was sent with no target: what goes wherever the keyboard is.
  const blind = (): number => helper.of('act').filter(a => (a.act === 'keys' || a.act === 'type') && a.target === undefined).length
  const go = async (steps: object[], extra: object = {}) => {
    answered = false
    const acts = helper.of('act').length, before = blind()
    const batch = await callTool(rt, 'desktop_batch', { steps, ...extra }) as any
    return { batch, sent: helper.of('act').slice(acts).map(a => a.act as string), followed: blind() - before, error: batch.results[0].error }
  }

  // Steps that leave the keyboard where it is. With one of them between, the keys after it still go wherever the
  // click left the keyboard, so the click answers for them as if they came next: the batch ends at the click, and
  // neither the step between nor the keys are sent.
  const leaves: [name: string, step: object][] = [
    ['scroll', act({ act: 'scroll', target: 'point:400,300', dy: 5 })],
    ['set_value', act({ act: 'set_value', target: 'ref:e5', text: 'Aft cabin' })],
    ['an action', act({ act: 'action', target: 'ref:e5', name: 'scroll_to' })],
    ['a drag', act({ act: 'drag', target: 'ref:e5', to: { point: { x: 1, y: 2 } } })],
    ['a focus that names no element', act({ act: 'focus', method: 'foreground' })],
    ['set_field', intent({ verb: 'set_field', target: 'Save', text: 'Aft cabin', submit: false })],
    ['a menu command', intent({ verb: 'menu', path: 'File > Export', strategy: 'ax' })],
    ['a choice', intent({ verb: 'choose', target: 'Deck', text: 'Upper deck' })],
    ['scroll_until', intent({ verb: 'scroll_until', container: 'point:400,300', targetText: 'Sailing 40' })],
    // Text for an element by method ax is inserted through accessibility: the helper writes no keyboard focus for it.
    ['text for an element through accessibility', act({ act: 'type', target: 'ref:e5', text: 'Aft cabin', method: 'ax' })],
    // A point in the window names no element, and the helper clicks none for text, keys or a focus.
    ['text at a point', act({ act: 'type', target: 'point:10,20', text: 'Aft cabin' })],
    ['keys at a point', act({ act: 'keys', target: 'point:10,20', keys: ['tab'] })],
    ['a focus at a point', act({ act: 'focus', target: 'point:10,20' })],
    // A target of null is none, as it is to the call itself.
    ['a focus with a target of null', act({ act: 'focus', method: 'foreground', target: null })],
    // A step that opens or selects moves no keyboard. It answers for the keys itself, beside the click before it.
    ['an action that opens', act({ act: 'action', target: 'ref:e5', name: 'expand' })],
  ]
  const closed = { step: 0, effect: 'changed', reason: 'click_unseen', required: 'not_no_effect', stillClosed: true, methodUsed: 'ax' }
  for (const [name, between] of leaves) {
    for (const [what, last] of [['keys', keys], ['type', type]] as const) {
      const { batch, sent, followed, error } = await go([click, between, last])
      assert.deepEqual([batch.ok, batch.completed, batch.failedAt, batch.stopped, batch.results.length, batch.unverified, sent, followed],
        [false, 0, 0, true, 1, undefined, ['click'], 0], `${name}, then ${what}`)
      assert.deepEqual([error.code, error.retryable, error.detail], ['no_effect', false, closed], `${name}, then ${what}`)
    }
  }
  // The other stops of the rule reach as far. A click by point of which only keyboard focus was seen to move:
  const scroll = leaves[0]![1]
  first = { method_used: 'event', effect: 'changed', basis: ['focus'] }
  const unseen = await go([act({ act: 'click', target: 'point:10,20' }), scroll, keys])
  assert.deepEqual([unseen.batch.failedAt, unseen.batch.results.length, unseen.sent, unseen.followed, unseen.error.detail],
    [0, 1, ['click'], 0, { step: 0, effect: 'changed', reason: 'click_unseen', basis: ['focus'], methodUsed: 'event' }])
  // and one that changed nothing.
  first = { method_used: 'event', effect: 'no_effect' }
  const nothing = await go([act({ act: 'click', target: 'point:98,182' }), scroll, keys])
  assert.deepEqual([nothing.batch.failedAt, nothing.batch.results.length, nothing.sent, nothing.followed, nothing.error.detail],
    [0, 1, ['click'], 0, { step: 0, effect: 'no_effect', reason: 'click_unseen', required: 'not_no_effect', methodUsed: 'event' }])

  // The caller's own word still lets them follow: with requireEffect false on the click the same batch runs whole,
  // the step between and the keys with it, and the click is listed.
  first = { method_used: 'ax', effect: 'changed', basis: ['window_pixels'], still_closed: true }
  for (const [name, between] of leaves.slice(0, 2)) {
    const { batch, sent, followed } = await go([{ ...click, requireEffect: false }, between, keys])
    assert.deepEqual([batch.ok, batch.completed, sent, followed, batch.unverified?.includes(0)], [true, 3, ['click', name, 'keys'], 1, true], name)
  }

  // Steps that place the keyboard themselves: a click or a press, and a focus, text or keys that name their
  // element. The keys after one of them go where it put them, so the first click answers for nothing: the batch
  // runs whole, and the click that left its control closed is listed.
  const places: [name: string, step: object][] = [
    ['a click on another element', act({ act: 'click', target: 'ref:e5' })],
    ['a press', act({ act: 'press', target: 'ref:e5' })],
    ['a click through an intent', intent({ verb: 'click', target: 'point:10,20', strategy: 'event' })],
    ['a focus on an element', act({ act: 'focus', target: 'ref:e5' })],
    ['text for an element', act({ act: 'type', target: 'ref:e5', text: 'Aft cabin' })],
    ['keys for an element', act({ act: 'keys', target: 'ref:e5', keys: ['tab'] })],
    ['text for an element by events', act({ act: 'type', target: 'ref:e5', text: 'Aft cabin', method: 'event' })],
    // Confirmed, text by method ax has its field focused for the confirmation.
    ['text for an element through accessibility that is confirmed', act({ act: 'type', target: 'ref:e5', text: 'Aft cabin', method: 'ax', confirm: true })],
  ]
  for (const [name, between] of places) {
    const { batch, sent, followed } = await go([click, between, keys])
    assert.deepEqual([batch.ok, batch.completed, batch.failedAt, batch.results.length, sent[0], sent.at(-1), followed, batch.unverified?.includes(0)],
      [true, 3, undefined, 3, 'click', 'keys', 1, true], name)
  }

  // A press that only found its tab selected stops the same way past a scroll.
  helper.tree = f => f.ref && f.max_depth === 1
    ? { text: '', refs: 1, truncated: false, window: f.window, generation: 1, element: { ref: f.ref, role: 'AXRadioButton', value: '1' } }
    : { text: 'e3 AXRadioButton "Timetable" press', refs: 1, truncated: false, window: f.window, generation: 1 }
  first = { method_used: 'ax', effect: 'no_effect' }
  const selected = await go([act({ act: 'press', target: 'ref:e3', method: 'ax' }), scroll, keys])
  assert.deepEqual([selected.batch.failedAt, selected.batch.results.length, selected.sent, selected.followed, selected.error.detail],
    [0, 1, ['press'], 0, { step: 0, effect: 'no_effect', reason: 'click_unseen', required: 'not_no_effect', already: true, methodUsed: 'ax' }])
  // And where a batch is written: the tool's description, the help and the skill say what takes the keys over.
  assert.match(TOOLS.find(t => t.name === 'desktop_batch')!.description, /A step between the click and those keys changes nothing of this unless it places the keyboard itself: a click or a press, or a focus, type or keys on an element\. A type with method ax places none unless it says confirm: its text goes in through accessibility and no keyboard focus is written\./)
  assert.match((await run('help')).out, /a step between the click and those keys changes nothing of it unless it places the keyboard:\n\s+a click, a press, or a focus, type or keys on an element\. A scroll or a set_value takes none over\n\s+type with method ax takes none over either, unless it says confirm: it writes no keyboard focus/)
  assert.match(skillSource, /only a step that places the keyboard itself \(a click, a press, or a `focus`, `type` or `keys` on an element\) takes the keys over, and a `type` with `method: "ax"` is none unless it says `confirm`/)
  await rt.session.close()
})

/** What a failed step ends with in a batch told to go on, where the keys after it were held back for it. */
const KEYS_HELD = (said = 'name no target', step = 0): string =>
  `The keys after steps[${step}] ${said}, so they go wherever the keyboard is. They were planned for what this step was to do, and it failed: they were not sent, and the batch ended here, with continueOnError too. Give those keys the element they belong to as their target. Where they belong to none (a shortcut for the whole window, a view with nothing to name), send this step in a call of its own.`

test('a batch told to go on still holds keys with no target back for a click that failed, whatever it sent', async () => {
  const helper = new ScriptedHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY })
  // What the helper does with a click or a press: answers it, or refuses it. Here it was delivered and its list
  // still reads closed.
  let clicked: () => HelperReply = () => ({ method_used: 'ax', effect: 'changed', basis: ['window_pixels'], still_closed: true })
  helper.act = f => f.act === 'click' || f.act === 'press' ? clicked() : { method_used: 'event', effect: f.act === 'scroll' ? 'changed' : 'unknown' }
  const act = (args: object) => ({ tool: 'desktop_act', args: { window: 11, ...args } })
  const click = act({ act: 'click', target: 'ref:e3' })
  const keys = act({ act: 'keys', keys: ['down'] })
  const type = act({ act: 'type', text: 'Harbour' })
  const blind = (): number => helper.of('act').filter(a => (a.act === 'keys' || a.act === 'type') && a.target === undefined).length
  const onward = async (steps: object[]) => {
    const acts = helper.of('act').length, before = blind()
    const batch = await callTool(rt, 'desktop_batch', { steps, continueOnError: true }) as any
    return { batch, sent: helper.of('act').slice(acts).map(a => a.act as string), followed: blind() - before, step: batch.results[0] }
  }
  const oks = (batch: { results: { ok: boolean }[] }): boolean[] => batch.results.map(r => r.ok)

  // The batch was told to go on past a failed step, and the keys were for the list that did not open: they are
  // not sent, so the sentence that says so is true in this mode as in the other.
  for (const [what, last] of [['keys', keys], ['type', type]] as const) {
    const { batch, sent, followed, step } = await onward([click, last])
    assert.deepEqual([batch.ok, batch.completed, batch.failedAt, batch.stopped, oks(batch), sent, followed], [false, 0, 0, true, [false], ['click'], 0], what)
    assert.deepEqual(step.error.detail, { step: 0, effect: 'changed', reason: 'click_unseen', required: 'not_no_effect', stillClosed: true, methodUsed: 'ax' }, what)
    assert.equal(step.error.message, 'steps[0] was delivered by ax and its control still reads closed: what else was seen to change does not show that it opened. The keys after it name no target and would go wherever the keyboard is. Look at the window first, or set requireEffect false on this step to let them follow.', what)
  }
  // The same past a step that places no keyboard, which is not sent either.
  const past = await onward([click, act({ act: 'scroll', target: 'point:400,300', dy: 5 }), keys])
  assert.deepEqual([past.batch.failedAt, past.batch.stopped, oks(past.batch), past.sent, past.followed], [0, true, [false], ['click'], 0])
  // Every stop of the rule holds them: a click of which only keyboard focus was seen to move, and one that changed nothing.
  clicked = () => ({ method_used: 'event', effect: 'changed', basis: ['focus'] })
  const unseen = await onward([act({ act: 'click', target: 'point:10,20' }), keys])
  assert.deepEqual([unseen.batch.failedAt, unseen.batch.stopped, oks(unseen.batch), unseen.followed, unseen.step.error.detail.reason], [0, true, [false], 0, 'click_unseen'])
  clicked = () => ({ method_used: 'event', effect: 'no_effect' })
  const nothing = await onward([act({ act: 'click', target: 'point:98,182' }), keys])
  assert.deepEqual([nothing.batch.failedAt, nothing.batch.stopped, oks(nothing.batch), nothing.followed, nothing.step.error.detail.reason], [0, true, [false], 0, 'click_unseen'])

  // The click's own refusal after input went: a press was delivered, the list did not open, and something lies over
  // it, so no pointer click was sent. The keys are held back for that as well, through an act and through an intent.
  const covered = (extra: object) => refusalFromHelper({ error: 'failed', retryable: false, reason: 'covered', cover: { ref: 'e9', role: 'link', label: 'Island route' }, ...extra })
  clicked = () => { throw covered({ detail: 'a press was delivered to comboBox "Port" and nothing in the window changed: it still reads closed. link "Island route" (e9) is over the middle of comboBox "Port", so a pointer click there would go to it, in the background or in front: none was sent. Read the window first.',
    tried: [{ method: 'ax', result: 'no_change', delivered: true }, { method: 'event', result: 'covered', delivered: false }] }) }
  const pressed = await onward([click, keys])
  assert.deepEqual([pressed.batch.ok, pressed.batch.failedAt, pressed.batch.stopped, oks(pressed.batch), pressed.followed, pressed.step.error.code, pressed.step.error.detail.reason, pressed.step.error.sent],
    [false, 0, true, [false], 0, 'unavailable', 'covered', true])
  const routed = await onward([{ tool: 'desktop_intent', args: { window: 11, verb: 'click', target: 'ref:e3', strategy: 'ax' } }, keys])
  assert.deepEqual([routed.batch.ok, routed.batch.failedAt, routed.batch.stopped, oks(routed.batch), routed.followed, routed.step.result.ok, routed.step.result.sent, routed.step.result.error.detail.reason],
    [false, 0, true, [false], 0, false, true, 'covered'])
  // The step's error then ends with what became of the keys, and with the two ways to write the batch so that
  // they go. An intent's own error is in its result as it was, and the step carries the one that says it.
  for (const failed of [pressed.step, routed.step]) {
    assert.equal(failed.error.detail.keysHeld, true)
    assert.ok(failed.error.message.endsWith(`Read the window first. ${KEYS_HELD()}`), failed.error.message)
  }
  assert.equal(routed.step.result.error.detail.keysHeld, undefined)

  // A click that was refused before anything was sent holds them as well. Nothing moved the keyboard, so it is not
  // where those keys were written to go. Its refusal says that nothing was sent, as before, and ends the same way.
  clicked = () => { throw covered({ detail: 'link "Island route" (e9) is over the middle of comboBox "Port", so a click there would go to it; nothing was clicked', input_sent: false }) }
  const unsent = await onward([click, keys])
  assert.deepEqual([unsent.batch.ok, unsent.batch.failedAt, unsent.batch.stopped, oks(unsent.batch), unsent.followed, unsent.step.error.detail.reason, unsent.step.error.sent, unsent.step.error.detail.keysHeld],
    [false, 0, true, [false], 0, 'covered', false, true])
  assert.ok(unsent.step.error.message.endsWith(`nothing was clicked. ${KEYS_HELD()}`), unsent.step.error.message)
  // A batch told to go on does go on past a failed click that no such keys follow: the text after it names its own
  // field, and the click's error says nothing of keys.
  clicked = () => ({ method_used: 'event', effect: 'no_effect' })
  const aimed = await onward([{ ...act({ act: 'click', target: 'point:98,182' }), requireEffect: true }, act({ act: 'type', target: 'ref:e5', text: 'Aft cabin' })])
  assert.deepEqual([aimed.batch.failedAt, aimed.batch.stopped, oks(aimed.batch), aimed.step.error.detail.reason, aimed.step.error.detail.keysHeld], [0, undefined, [false, true], undefined, undefined])
  // One refusal that sent nothing ends the batch all the same, as it does at any step: a password field stopped the
  // click, and the keyboard is where the steps after it were not planned to find it. That nothing was sent does not
  // let the keys through there.
  clicked = () => { throw refusalFromHelper({ error: 'failed', retryable: false, reason: 'secure_field', input_sent: false, detail: 'a password field is under that point; nothing was clicked. Name the field by its ref to act on it' }) }
  const secret = await onward([act({ act: 'click', target: 'point:98,182' }), keys])
  assert.deepEqual([secret.batch.ok, secret.batch.failedAt, secret.batch.stopped, oks(secret.batch), secret.followed, secret.step.error.detail.reason, secret.step.error.sent],
    [false, 0, true, [false], 0, 'secure_field', false])
  // That stop is the batch's own for any step, and it says what it says: nothing of the keys is added to it.
  assert.deepEqual([secret.step.error.detail.keysHeld, secret.step.error.message.includes('The keys after')], [undefined, false])
  // And where a batch is written: the description, the help and the skill say that the stop holds in either mode.
  assert.match(TOOLS.find(t => t.name === 'desktop_batch')!.description, /and after a failed step that untargeted keys or type after it were planned on, whatever it sent: a click or a press, a focus, type or keys on an element, a set_value or a set_field, an action other than scroll_to, a choose or a menu command\. Those keys are held back with or without continueOnError, and the step's error says so \(detail\.keysHeld\): give them an element as target, or send that step in a call of its own\./)
  assert.match((await run('help')).out, /\(secure_field\) ends it too\n\s+so does a failed step that untargeted keys\/type after it were planned on \(a click, a press,\n\s+a focus, type or keys on an element, a set_value, a set_field, an action but scroll_to, a choose,\n\s+a menu command\), whatever it sent: those keys are held back with or without it, and its error\n\s+says so \(detail\.keysHeld\)\. Give them an element as target, or send that step in a call of its own/)
  assert.match(skillSource, /The batch stops before the keys, with `continueOnError` too/)
  assert.match(skillSource, /A batch told to go on \(`continueOnError`\) stops before such keys as well when a step they were planned on failed, whatever it sent: a click or a press, a `focus`, `type` or `keys` on an element, a `set_value` or a `set_field`, an `action` other than `scroll_to`, a `choose` or a `menu` command\./)
  await rt.session.close()
})

test('a batch told to go on holds keys that name no element back after any failed step that they were planned on', async () => {
  const helper = new ScriptedHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY })
  // The helper refuses every act before anything is sent, except keys and text that name no target: those it
  // answers as sent. So each step under test fails having done nothing, and the keys after it go out wherever the
  // batch sends them. The refusal says why, as the helper's do: one that names no reason is read as a press that
  // may have landed, which ends a batch by another rule.
  const nothing = { error: 'failed', retryable: false, reason: 'disabled', input_sent: false, detail: 'textField "Cabin note" is disabled; nothing was sent' }
  // The window holds what the steps name, and the app has a menu bar, so that every step reaches the helper.
  helper.tree = fields => fields.menubar ? readMenuBar('e1 AXMenuBarItem "File"\n  e2 AXMenuItem "Export"', fields)
    : { text: 'e1 AXWindow "Booking"\n  e2 AXPopUpButton "Deck" value="Main deck"\n  e3 AXButton "Save" press\n  e5 AXTextField "Cabin note"', refs: 4, truncated: false, window: fields.window, generation: 1 }
  let refusal: Record<string, unknown> = nothing
  // How many of the keys and text that name no target are refused as well, from the next one on.
  let spare = 0
  helper.act = f => {
    const bare = (f.act === 'keys' || f.act === 'type') && f.target === undefined
    if (bare && spare === 0) return { method_used: 'event', effect: 'unknown' }
    if (bare) spare -= 1
    throw refusalFromHelper(refusal)
  }
  const act = (args: object) => ({ tool: 'desktop_act', args: { window: 11, ...args } })
  const intent = (args: object) => ({ tool: 'desktop_intent', args: { window: 11, ...args } })
  const ret = act({ act: 'keys', keys: ['return'] })
  const text = act({ act: 'type', target: 'ref:e5', text: 'Harbour' })
  const blind = (): number => helper.of('act').filter(a => (a.act === 'keys' || a.act === 'type') && a.target === undefined).length
  const onward = async (steps: object[], extra: object = { continueOnError: true }) => {
    const acts = helper.of('act').length, before = blind()
    const batch = await callTool(rt, 'desktop_batch', { steps, ...extra }) as any
    return { batch, sent: helper.of('act').slice(acts).map(a => a.act as string), followed: blind() - before, step: batch.results[0] }
  }
  const oks = (batch: { results: { ok: boolean }[] }): boolean[] => batch.results.map(r => r.ok)

  // A Return after a field that was never typed into. The text names its field, and the field took nothing. The
  // Return names no element, so it would be pressed wherever the keyboard happens to be. The batch was told to go
  // on past a step that failed, and it ends here all the same: the Return is not sent, and the step's error ends
  // with that and with the two ways to write the batch so that it is.
  const typed = await onward([text, ret])
  assert.deepEqual([typed.batch.ok, typed.batch.completed, typed.batch.failedAt, typed.batch.stopped, oks(typed.batch), typed.sent, typed.followed],
    [false, 0, 0, true, [false], ['type'], 0])
  assert.deepEqual([typed.step.error.sent, typed.step.error.detail.keysHeld], [false, true])
  assert.ok(typed.step.error.message.endsWith(`nothing was sent. ${KEYS_HELD()}`), typed.step.error.message)

  // Every step that the keys after it were planned on. One that was to place the keyboard for them: a click or a
  // press however it is aimed, a focus, text or keys with a target of their own, and a value written to a field, as
  // an act and as an intent. And one that was to open or select something: an action, whatever its name but
  // scroll_to, a choice in a dropdown and a menu command.
  const planned: [name: string, step: object][] = [
    ['a click', act({ act: 'click', target: 'ref:e3' })],
    ['a press', act({ act: 'press', target: 'ref:e3' })],
    ['a click at a point', act({ act: 'click', target: 'point:10,20' })],
    ['a focus on an element', act({ act: 'focus', target: 'ref:e5' })],
    ['a focus at a point', act({ act: 'focus', target: 'point:10,20' })],
    ['text for an element', text],
    ['text for an element through accessibility', act({ act: 'type', target: 'ref:e5', text: 'Harbour', method: 'ax' })],
    ['keys for an element', act({ act: 'keys', target: 'ref:e5', keys: ['tab'] })],
    ['set_value', act({ act: 'set_value', target: 'ref:e5', text: 'Harbour' })],
    ['a click through an intent', intent({ verb: 'click', target: 'ref:e3', strategy: 'ax' })],
    ['set_field', intent({ verb: 'set_field', target: { ref: 'e3' }, text: 'Harbour', strategy: 'ax' })],
    ['an action that opens', act({ act: 'action', target: 'ref:e2', name: 'expand' })],
    ['an action that selects', act({ act: 'action', target: 'ref:e3', name: 'select' })],
    ['an action of the element\'s own', act({ act: 'action', target: 'ref:e3', name: 'AXPress' })],
    ['a choice through an act', act({ act: 'action', target: 'ref:e2', name: 'choose', text: 'Upper deck' })],
    ['a choice', intent({ verb: 'choose', target: 'Deck', text: 'Upper deck' })],
    ['a menu command', intent({ verb: 'menu', path: 'File > Export', strategy: 'ax' })],
  ]
  for (const [name, step] of planned) {
    for (const [what, last] of [['keys', ret], ['text', act({ act: 'type', text: 'Harbour' })]] as const) {
      const { batch, followed, step: failed } = await onward([step, last])
      assert.deepEqual([batch.ok, batch.completed, batch.failedAt, batch.stopped, oks(batch), followed], [false, 0, 0, true, [false], 0], `${name}, then ${what}`)
      assert.equal(failed.error?.detail?.keysHeld, true, `${name}, then ${what}`)
      assert.ok(failed.error.message.endsWith(KEYS_HELD()), `${name}, then ${what}: ${failed.error.message}`)
    }
  }
  // The keys after it name a point in the window, which the helper clicks for no keys, or a target of null, which
  // is none: both go wherever the keyboard is, and both are held. The error says how they are written.
  const pointed = await onward([text, act({ act: 'keys', target: 'point:10,20', keys: ['return'] })])
  assert.deepEqual([oks(pointed.batch), pointed.batch.stopped, pointed.sent, pointed.step.error.detail.keysHeld], [[false], true, ['type'], true])
  assert.ok(pointed.step.error.message.endsWith(KEYS_HELD('name a point and no element')), pointed.step.error.message)
  const nulled = await onward([text, act({ act: 'type', target: null, text: 'Harbour' })])
  assert.deepEqual([oks(nulled.batch), nulled.batch.stopped, nulled.sent, nulled.step.error.detail.keysHeld], [[false], true, ['type'], true])
  assert.ok(nulled.step.error.message.endsWith(KEYS_HELD()), nulled.step.error.message)
  // A step between that places no keyboard changes nothing of it, and is not sent either.
  const past = await onward([text, act({ act: 'scroll', target: 'point:400,300', dy: 5 }), ret])
  assert.deepEqual([oks(past.batch), past.batch.stopped, past.sent, past.followed, past.step.error.detail.keysHeld], [[false], true, ['type'], 0, true])
  // The keys are held for the step they follow. A click between takes them over from the text before it, so the
  // batch goes on past the text that failed, and ends at the click that failed.
  const taken = await onward([text, act({ act: 'click', target: 'ref:e3' }), ret])
  assert.deepEqual([oks(taken.batch), taken.batch.failedAt, taken.batch.stopped, taken.sent, taken.followed, taken.step.error.detail.keysHeld, taken.batch.results[1].error.detail.keysHeld],
    [[false, false], 0, true, ['type', 'click'], 0, undefined, true])
  assert.ok(taken.batch.results[1].error.message.endsWith(KEYS_HELD('name no target', 1)), taken.batch.results[1].error.message)

  // The way on that a batch has: keys that name their element go to it whatever became of the step before, so
  // nothing holds them. The batch goes on, and the failed step says nothing of keys.
  const named = await onward([text, act({ act: 'keys', target: 'ref:e5', keys: ['return'] })])
  assert.deepEqual([named.batch.failedAt, named.batch.stopped, named.batch.results.length, named.sent, named.step.error.detail.keysHeld, named.step.error.message.includes('The keys after')],
    [0, undefined, 2, ['type', 'keys'], undefined, false])

  // Steps that the keys were not planned on: they were to place no keyboard and to open or select nothing. Where
  // one of them fails, the window is as the steps before it left it, and a batch told to go on goes on: the keys
  // are sent, as they were before this rule.
  const others: [name: string, step: object][] = [
    ['a scroll', act({ act: 'scroll', target: 'point:400,300', dy: 5 })],
    // The one action that is a scroll: it brings an element into view.
    ['a scroll_to', act({ act: 'action', target: 'ref:e5', name: 'scroll_to' })],
    ['a drag', act({ act: 'drag', target: 'ref:e5', to: { point: { x: 1, y: 2 } } })],
    ['a focus that names no element', act({ act: 'focus', method: 'foreground' })],
    // Text that names a point in the window is such keys itself, and so are keys with no target.
    ['text at a point', act({ act: 'type', target: 'point:10,20', text: 'Aft cabin' })],
    ['keys with no target', act({ act: 'keys', keys: ['tab'] })],
  ]
  for (const [name, step] of others) {
    spare = name === 'keys with no target' ? 1 : 0
    const { batch, step: failed } = await onward([step, ret])
    assert.deepEqual([batch.ok, batch.failedAt, batch.stopped, oks(batch)], [false, 0, undefined, [false, true]], name)
    assert.equal((failed.error ?? failed.result?.error)?.detail?.keysHeld, undefined, name)
  }

  // A stop that ends a batch at any step comes first and says what it says: a password field stopped the text,
  // and nothing of the keys is added to that.
  refusal = { error: 'failed', retryable: false, reason: 'secure_field', input_sent: false, detail: 'keyboard focus is in a password field; nothing was typed' }
  const secret = await onward([text, ret])
  assert.deepEqual([oks(secret.batch), secret.batch.stopped, secret.followed, secret.step.error.detail.reason, secret.step.error.detail.keysHeld, secret.step.error.message.includes('The keys after')],
    [[false], true, 0, 'secure_field', undefined, false])
  refusal = nothing
  // A batch that was not told to go on ends at any failed step, and the step's error is its own.
  const plain = await onward([text, ret], {})
  assert.deepEqual([oks(plain.batch), plain.batch.stopped, plain.followed, plain.step.error.detail.keysHeld, plain.step.error.message.includes('The keys after')],
    [[false], true, 0, undefined, false])
  await rt.session.close()
})

test('keys or text with a point in a window or a target of null are keys with no target to a batch, text by method ax takes none over, and on a page a point is where they go', async () => {
  const helper = new ScriptedHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY, caller: 'tester', shotsPath: 'off' })
  // A click that was delivered and left its list closed. Everything after it is answered as done.
  helper.act = f => f.act === 'click' ? { method_used: 'ax', effect: 'changed', basis: ['window_pixels'], still_closed: true } : { method_used: 'event', effect: 'unknown' }
  const act = (args: object) => ({ tool: 'desktop_act', args: { window: 11, ...args } })
  const click = act({ act: 'click', target: 'ref:e3' })
  const go = async (steps: object[], extra: object = {}) => {
    const acts = helper.of('act').length
    const batch = await callTool(rt, 'desktop_batch', { steps, ...extra }) as any
    return { batch, sent: helper.of('act').slice(acts).map(a => a.act as string), error: batch.results[0].error }
  }
  const closed = { step: 0, effect: 'changed', reason: 'click_unseen', required: 'not_no_effect', stillClosed: true, methodUsed: 'ax' }
  const modes = [{}, { continueOnError: true }]

  // Keys and text with a point in the window. The helper clicks no point for them, so they go wherever the
  // keyboard is, and the click before them answers for them as for keys with no target, in either mode. Its
  // refusal says how they are written.
  for (const last of [act({ act: 'keys', target: 'point:10,20', keys: ['return'] }), act({ act: 'type', target: { point: { x: 10, y: 20 } }, text: 'Harbour' })]) {
    for (const mode of modes) {
      const { batch, sent, error } = await go([click, last], mode)
      assert.deepEqual([batch.ok, batch.failedAt, batch.stopped, batch.results.length, sent, error.detail], [false, 0, true, 1, ['click'], closed])
      assert.equal(error.message, 'steps[0] was delivered by ax and its control still reads closed: what else was seen to change does not show that it opened. The keys after it name a point and no element and would go wherever the keyboard is. Look at the window first, or set requireEffect false on this step to let them follow.')
    }
  }
  // A target of null is none, as it is to the call itself, which sends the keys with no target. A client that
  // writes out every key of a tool sends exactly this.
  for (const last of [act({ act: 'keys', target: null, keys: ['return'] }), act({ act: 'type', target: null, text: 'Harbour' })]) {
    for (const mode of modes) {
      const { batch, sent, error } = await go([click, last], mode)
      assert.deepEqual([batch.ok, batch.failedAt, batch.stopped, batch.results.length, sent, error.detail], [false, 0, true, 1, ['click'], closed])
      assert.match(error.message, /The keys after it name no target and would go wherever the keyboard is\./)
    }
  }
  // Text that names its element and goes by method ax is inserted through accessibility. No keyboard focus is
  // written for it, so it does not take the keys over: the click still answers for the Return after it.
  for (const mode of modes) {
    const { batch, sent, error } = await go([click, act({ act: 'type', target: 'ref:e5', text: 'Harbour', method: 'ax' }), act({ act: 'keys', keys: ['return'] })], mode)
    assert.deepEqual([batch.ok, batch.failedAt, batch.stopped, batch.results.length, sent, error.detail], [false, 0, true, 1, ['click'], closed])
  }
  // The caller's own word still lets them follow, and then they are sent as they were written.
  const let_ = await go([{ ...click, requireEffect: false }, act({ act: 'keys', target: 'point:10,20', keys: ['return'] })])
  assert.deepEqual([let_.batch.ok, let_.sent, let_.batch.unverified?.includes(0)], [true, ['click', 'keys'], true])

  // On a page over DevTools a point is clicked first, as part of the act. Text and keys with a point go where they
  // were aimed there, so they are no keys without a target: a click that failed before them holds nothing back.
  const presses: string[] = []
  let keyEvents = 0
  const listeners: Record<string, ((event: any) => void)[]> = {}
  const emit = (type: string, event: unknown) => { for (const l of listeners[type] ?? []) l(event) }
  const socket = {
    addEventListener(type: string, listener: (event: any) => void) { (listeners[type] ??= []).push(listener); if (type === 'open') queueMicrotask(() => emit('open', {})) },
    send(data: string) {
      const m = JSON.parse(data) as { id: number; method: string; params: Record<string, any> }
      if (m.method === 'Input.dispatchMouseEvent' && m.params.type === 'mousePressed') presses.push(`${m.params.x},${m.params.y}`)
      if (m.method === 'Input.dispatchKeyEvent' || m.method === 'Input.insertText') keyEvents += 1
      const result = m.method === 'Page.getLayoutMetrics' ? { cssVisualViewport: { scale: 1, zoom: 1 } }
        : m.method === 'Runtime.evaluate' ? { result: { value: [800, 479, 'visible', 'Tide table'] } } : {}
      queueMicrotask(() => emit('message', { data: JSON.stringify({ id: m.id, result }) }))
    },
    close() { queueMicrotask(() => emit('close', {})) },
  }
  // The browser's window, 800 by 600: tabs and toolbar take 121 points.
  helper.extraWindows = [{ window: 40, bundle: 'org.chromium.Chromium', app: 'Chromium', title: 'Tide table', frame: { x: 50, y: 60, width: 800, height: 600 }, onscreen: true, generation: 1 }]
  helper.tree = fields => ({ text: 'e1 AXWebArea "Tide table" menu @0,121 800×479 in Group "Tide table - Chromium"', refs: 1, truncated: false, window: fields.window, generation: 1 })
  rt.registry.attachCdp(new CdpBackend({ wsUrl: 'ws://page/1', bundle: 'org.chromium.Chromium', webSocket: () => socket }), { window: 40 })
  const page = (args: object) => ({ tool: 'desktop_act', args: { window: 40, method: 'cdp', ...args } })
  const ran = (batch: { results: { ok: boolean }[] }): boolean[] => batch.results.map(r => r.ok)
  // The click's point is over the toolbar, so it is refused before anything is sent. The text after it names its
  // own point in the page, is clicked there and typed.
  const aimed = await callTool(rt, 'desktop_batch', { steps: [page({ act: 'click', target: 'point:300,40' }), page({ act: 'type', target: 'point:300,300', text: 'Harbour' })], continueOnError: true }) as any
  assert.deepEqual([aimed.failedAt, aimed.stopped, ran(aimed), aimed.results[0].error.detail.reason, aimed.results[0].error.detail.keysHeld, presses],
    [0, undefined, [false, true], 'outside_page', undefined, ['300,179']])
  assert.ok(keyEvents > 0, 'the text went to the page')
  // Such text is a step that was to place the keyboard. Where its point cannot be placed nothing is clicked, and a
  // Return with no target after it is held back.
  const before = keyEvents
  const unplaced = await callTool(rt, 'desktop_batch', { steps: [page({ act: 'type', target: 'point:300,40', text: 'Harbour' }), page({ act: 'keys', keys: ['return'] })], continueOnError: true }) as any
  assert.deepEqual([unplaced.failedAt, unplaced.stopped, ran(unplaced), unplaced.results[0].error.code, unplaced.results[0].error.detail.keysHeld, keyEvents - before, presses.length],
    [0, true, [false], 'bad_point', true, 0, 1])
  assert.ok(unplaced.results[0].error.message.endsWith(KEYS_HELD()), unplaced.results[0].error.message)
  await rt.session.close()
})

test('an action, a choice or a menu command before keys with no target is held to the rule as a click is, and a scroll_to is not', async () => {
  const helper = new ScriptedHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY })
  // What the helper answers a step that is not keys or text. Keys and text are answered as seen to arrive, so that
  // a list of unverified steps speaks of the step before them alone.
  let said: HelperReply = { effect: 'unknown', expanded: false }
  const scripted = (): typeof helper.act => f => f.act === 'keys' || f.act === 'type' ? { method_used: 'event', effect: 'changed' } : { method_used: 'ax', ...said }
  helper.act = scripted()
  // A window with a dropdown and a combo box, and an app with a menu bar.
  helper.tree = fields => fields.menubar ? readMenuBar('e1 AXMenuBarItem "Edit"\n  e2 AXMenuItem "Find"', fields)
    : { text: 'e1 AXWindow "Booking"\n  e2 AXPopUpButton "Deck" value="Main deck"\n  e3 AXComboBox "Port"\n  e5 AXTextField "Cabin note"', refs: 4, truncated: false, window: fields.window, generation: 1 }
  const act = (args: object) => ({ tool: 'desktop_act', args: { window: 11, ...args } })
  const intent = (args: object) => ({ tool: 'desktop_intent', args: { window: 11, ...args } })
  const verb = (name: string) => act({ act: 'action', target: 'ref:e3', name })
  const keys = act({ act: 'keys', keys: ['down', 'return'] })
  const type = act({ act: 'type', text: 'Harbour' })
  // The keys and text the helper was sent with no target: what goes wherever the keyboard is.
  const blind = (): number => helper.of('act').filter(a => (a.act === 'keys' || a.act === 'type') && a.target === undefined).length
  const go = async (steps: object[], extra: object = {}) => {
    const acts = helper.of('act').length, before = blind()
    const batch = await callTool(rt, 'desktop_batch', { steps, ...extra }) as any
    return { batch, sent: helper.of('act').slice(acts).map(a => a.act as string), followed: blind() - before, error: batch.results[0].error }
  }
  const modes = [{}, { continueOnError: true }]

  // The written way to open a list before arrow keys and a Return: expand, then the keys. The helper answered the
  // expand, and the list still reads closed. The keys were written for the open list and go wherever the keyboard
  // is: the batch ends at the expand, told to go on or not, the keys are not sent, and the refusal says so.
  for (const mode of modes) {
    for (const last of [keys, type]) {
      const { batch, sent, followed, error } = await go([verb('expand'), last], mode)
      assert.deepEqual([batch.ok, batch.completed, batch.failedAt, batch.stopped, batch.results.length, batch.unverified, sent, followed],
        [false, 0, 0, true, 1, undefined, ['action'], 0])
      assert.deepEqual([error.code, error.retryable, error.detail], ['no_effect', false, { step: 0, effect: 'unknown', reason: 'click_unseen', required: 'not_no_effect', expanded: false, methodUsed: 'ax' }])
      assert.equal(error.message, 'steps[0] ran expand and read back expanded: false. It did not reach the state it is for: look before sending it again. The keys after it name no target and were not sent: they would go wherever the keyboard is. Set requireEffect false on this step to let them follow.')
    }
  }

  // Every verb that puts a control in a state is held to the state it names, with no word of the caller's and
  // whatever was seen to move.
  const states: [name: string, field: string, want: boolean][] = [['check', 'checked', true], ['uncheck', 'checked', false],
    ['expand', 'expanded', true], ['collapse', 'expanded', false], ['select', 'selected', true]]
  for (const [name, field, want] of states) {
    said = { effect: 'changed', [field]: !want }
    const missed = await go([verb(name), keys])
    assert.deepEqual([missed.batch.failedAt, missed.batch.stopped, missed.sent, missed.followed, missed.error.detail.reason, missed.error.detail[field]],
      [0, true, ['action'], 0, 'click_unseen', !want], name)
    // The state it names, read back, is what the step was for, also where nothing needed doing: the keys follow,
    // and the step is not listed.
    for (const reached of [{ effect: 'changed', [field]: want }, { effect: 'no_effect', already: true, [field]: want }]) {
      said = reached
      const done = await go([verb(name), keys])
      assert.deepEqual([done.batch.ok, done.batch.completed, done.batch.unverified, done.sent, done.followed], [true, 2, undefined, ['action', 'keys'], 1], `${name} ${JSON.stringify(reached)}`)
    }
  }

  // A step that reads no state back goes by what was seen of it, as a click does: an action of the element's own,
  // a verb whose control reads no such state, a field cleared, a dropdown brought to an option.
  const plain: [name: string, step: object][] = [
    ['a press', verb('AXPress')], ['a menu shown', verb('AXShowMenu')], ['an expand that reads nothing back', verb('expand')],
    ['a clear', verb('clear')], ['a choice', act({ act: 'action', target: 'ref:e2', name: 'choose', text: 'Upper deck' })],
  ]
  for (const [name, step] of plain) {
    // Seen to change nothing: a miss, and the keys are not sent.
    said = { effect: 'no_effect' }
    const nothing = await go([step, keys])
    assert.deepEqual([nothing.batch.failedAt, nothing.batch.stopped, nothing.sent, nothing.followed, nothing.error.detail],
      [0, true, ['action'], 0, { step: 0, effect: 'no_effect', reason: 'click_unseen', required: 'not_no_effect', methodUsed: 'ax' }], name)
    // Seen to change something, or nothing shows either way: the keys follow, and the second is listed.
    said = { effect: 'changed' }
    const changed = await go([step, keys])
    assert.deepEqual([changed.batch.ok, changed.batch.unverified, changed.followed], [true, undefined, 1], name)
    said = { effect: 'unknown' }
    const unknown = await go([step, keys])
    assert.deepEqual([unknown.batch.ok, unknown.batch.unverified, unknown.followed], [true, [0], 1], name)
    // It found its control already as it was to leave it. That is what the step was for, and unlike a click it was
    // not to move the keyboard: the keys follow.
    said = { effect: 'no_effect', already: true }
    const already = await go([step, keys])
    assert.deepEqual([already.batch.ok, already.batch.unverified, already.followed], [true, undefined, 1], name)
    // All that moved was keyboard focus, and the step went by events. Of a click that does not show that it
    // arrived. This step is answered by its control, so something was seen to change.
    said = { method_used: 'event', effect: 'changed', basis: ['focus'] }
    const focused = await go([step, keys])
    assert.deepEqual([focused.batch.ok, focused.followed], [true, 1], name)
  }

  // The caller's own word lets the keys follow, as it does on a click, and the step is listed.
  said = { effect: 'unknown', expanded: false }
  const let_ = await go([{ ...verb('expand'), requireEffect: false }, keys])
  assert.deepEqual([let_.batch.ok, let_.sent, let_.followed, let_.batch.unverified], [true, ['action', 'keys'], 1, [0]])
  // Keys that name their element go to it whatever the list did, so the expand answers for nothing after it: the
  // batch goes on and lists the step, as before.
  const named = await go([verb('expand'), act({ act: 'keys', target: 'ref:e5', keys: ['down'] })])
  assert.deepEqual([named.batch.ok, named.batch.completed, named.batch.unverified, named.followed], [true, 2, [0], 0])

  // A scroll_to brings an element into view and opens, selects and places nothing: it is a scroll to this rule.
  // One that did not bring it into view is listed, and the keys go as they were written, in either mode.
  said = { effect: 'no_effect', visible: false }
  for (const mode of modes) {
    const scrolled = await go([verb('scroll_to'), keys], mode)
    assert.deepEqual([scrolled.batch.ok, scrolled.batch.completed, scrolled.batch.unverified, scrolled.followed], [true, 2, [0], 1])
  }

  // Such a step moves no keyboard, so it takes the keys over from no step before it, and each one before the keys
  // answers for them: the batch ends at the first that was not seen to do what it is for.
  const opened: HelperReply = { effect: 'changed', expanded: true }, shut: HelperReply = { effect: 'unknown', expanded: false }
  helper.act = f => f.act === 'keys' || f.act === 'type' ? { method_used: 'event', effect: 'changed' } : { method_used: 'ax', ...(f.target?.ref === 'e3' ? shut : opened) }
  const other = act({ act: 'action', target: 'ref:e2', name: 'expand' })
  const first = await go([verb('expand'), other, keys])
  assert.deepEqual([first.batch.failedAt, first.batch.results.length, first.sent, first.followed], [0, 1, ['action'], 0])
  const second = await go([other, verb('expand'), keys])
  assert.deepEqual([second.batch.failedAt, second.batch.results.length, second.sent, second.followed, second.batch.results[1].error.detail.reason],
    [1, 2, ['action', 'action'], 0, 'click_unseen'])

  // The intents whose job is the same: a choice in a dropdown and a menu command.
  helper.act = scripted()
  const choice = intent({ verb: 'choose', target: 'Deck', text: 'Upper deck' })
  const menu = intent({ verb: 'menu', path: 'Edit > Find', strategy: 'ax' })
  for (const [name, step] of [['a choice', choice], ['a menu command', menu]] as const) {
    for (const mode of modes) {
      said = { effect: 'no_effect' }
      const nothing = await go([step, type], mode)
      assert.deepEqual([nothing.batch.ok, nothing.batch.failedAt, nothing.batch.stopped, nothing.batch.results.length, nothing.followed, nothing.error.code, nothing.error.detail.reason],
        [false, 0, true, 1, 0, 'no_effect', 'click_unseen'], name)
    }
    said = { effect: 'changed' }
    const changed = await go([step, type])
    assert.deepEqual([changed.batch.ok, changed.batch.completed, changed.followed], [true, 2, 1], name)
  }

  // And where a batch is written: the description, the help and the skill say that such a step is held to the rule.
  assert.match(TOOLS.find(t => t.name === 'desktop_batch')!.description, /An action before such keys \(a state verb, a press or any other, but not scroll_to\), a choose or a menu command is held to the rule as a click is: it stops with that reason when it read back the other state or changed nothing\./)
  assert.match((await run('help')).out, /an action before such keys \(not scroll_to\), a choose or a menu command is held to the rule as well:\n\s+it stops with that reason when it read back the other state, or changed nothing/)
  assert.match(skillSource, /Before keys or text with no target such a step is held to that without the word, as a click is\./)
  assert.match(skillSource, /A step that was to open or select something before such keys is held to the same rule: an `action` \(`expand`, `select`, a press, any other but `scroll_to`\), a `choose` and a `menu` command\./)
  await rt.session.close()
})

test('a state verb that found nothing to do says already with the state it read, and a batch does not take that for a miss', async () => {
  const helper = new ScriptedHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY })
  let said: HelperReply = { already: true, checked: true }
  helper.act = f => f.act === 'action' ? { method_used: 'ax', effect: 'no_effect', ...said } : { method_used: 'event', effect: 'changed' }
  const check = { tool: 'desktop_act', args: { act: 'action', window: 11, target: 'ref:e3', name: 'check' } }
  const type = { tool: 'desktop_act', args: { act: 'type', window: 11, text: 'Harbour' } }
  const typed = (): number => helper.of('act').filter(a => a.act === 'type').length

  // The box was checked: nothing needed doing, and the result says so beside the verdict.
  const alone = await callTool(rt, 'desktop_act', check.args) as Record<string, unknown>
  assert.deepEqual([alone.effect, alone.already, alone.checked, helper.of('act').at(-1)!.name], ['no_effect', true, true, 'check'])
  // A step that requires an effect passes on it, under true and under "changed", and it is not listed as unverified:
  // the helper read the state. The receipt keeps what was read when the raw reply is dropped.
  for (const requireEffect of [true, 'changed', undefined]) {
    const batch = await callTool(rt, 'desktop_batch', { compact: true, steps: [{ ...check, requireEffect }, type] }) as any
    assert.deepEqual([batch.ok, batch.completed, batch.unverified], [true, 2, undefined], String(requireEffect))
    assert.deepEqual(batch.results[0].result, { methodUsed: 'ax', effect: 'no_effect', already: true, checked: true, sent: false })
  }
  assert.equal(typed(), 3)

  // Sent and not taken is still a miss: a press that changed nothing, a state that belongs to another verb, an
  // older helper's plain no_effect, and anything but a plain true.
  const aimed = { tool: 'desktop_act', args: { act: 'type', window: 11, target: 'ref:e5', text: 'Harbour' } }
  for (said of [{ checked: false }, { visible: true }, {}, { already: 'yes' }]) {
    const guarded = await callTool(rt, 'desktop_batch', { steps: [{ ...check, requireEffect: true }, type] }) as any
    assert.deepEqual([guarded.ok, guarded.failedAt, guarded.results[0].error.code, guarded.results.length], [false, 0, 'no_effect', 1], JSON.stringify(said))
    // With no word of the caller's it is a miss as well where text with no target follows. That text was written
    // for a box that is checked, and it goes wherever the keyboard is: the step is held to the rule for a click
    // before such keys, and the text is not sent.
    const held = await callTool(rt, 'desktop_batch', { steps: [check, type] }) as any
    assert.deepEqual([held.ok, held.failedAt, held.results[0].error.code, held.results[0].error.detail.reason, held.results.length], [false, 0, 'no_effect', 'click_unseen', 1], JSON.stringify(said))
    // Where the text names its element the step answers for nothing after it: the batch goes on and lists it.
    const unguarded = await callTool(rt, 'desktop_batch', { steps: [check, aimed] }) as any
    assert.deepEqual([unguarded.ok, unguarded.unverified], [true, [0]], JSON.stringify(said))
  }
  assert.equal(typed(), 7)
  await rt.session.close()

  // The verbs are named where an agent looks: the name argument of desktop_act and the act help.
  const named = (TOOLS.find(t => t.name === 'desktop_act')!.inputSchema.properties.name as { description?: string }).description ?? ''
  const help = (await run('help')).out
  for (const verb of ['check', 'uncheck', 'expand', 'collapse', 'select', 'clear', 'scroll_to']) {
    assert.match(named, new RegExp(`\\b${verb}\\b`), `name names ${verb}`)
    assert.match(help, new RegExp(`--name [^\\n]*\\b${verb}\\b`), `help names ${verb}`)
  }
  assert.match(named, /already: true when it was so/)
  // What select is, where an agent might reach for it to pick from a dropdown.
  assert.match(named, /select \(the element's own selected state: a row, a tab, a cell through its row; not a dropdown's option\)/)
  assert.match(help, /select is the element's own selected state: a row, a tab, a cell through its row\. It does not bring a dropdown to an option/)
  assert.match(help, /already: true means it was so: nothing needed doing/)
  assert.match(help, /scroll_to always asks the app to scroll, so it never says already/)
  assert.match(help, /the one it names passes both \(already: true,/)
  // And where a batch is written: the step's own requireEffect says what passes it.
  const gate = ((TOOLS.find(t => t.name === 'desktop_batch')!.inputSchema.properties.steps as { items: { properties: Record<string, { description: string }> } }).items.properties.requireEffect!).description
  assert.match(gate, /the one it names passes both \(already: true,/)
  assert.deepEqual(toolCall(['act', 'action'], { window: '11', target: 'e3', name: 'check' }).args, { act: 'action', window: 11, target: { ref: 'e3' }, name: 'check' })
})

test('a state verb step that read back the state it names passes requireEffect: a scroll_to to an element in view is no miss', async () => {
  const helper = new ScriptedHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY })
  let said: HelperReply = { effect: 'no_effect', visible: true }
  helper.act = f => f.act === 'type' ? { method_used: 'event', effect: 'changed' } : { method_used: 'ax', ...said }
  const verb = (name: string) => ({ tool: 'desktop_act', args: { act: 'action', window: 11, target: 'ref:e3', name } })
  const type = { tool: 'desktop_act', args: { act: 'type', window: 11, text: 'Harbour' } }
  // scroll_to always asks the app, so an element that was in view answers no_effect and never already. The step
  // asked for it to be in view, and it is: no miss under either form, and not listed as unverified.
  for (const requireEffect of [true, 'changed', undefined]) {
    const batch = await callTool(rt, 'desktop_batch', { compact: true, steps: [{ ...verb('scroll_to'), requireEffect }, type] }) as any
    assert.deepEqual([batch.ok, batch.completed, batch.unverified], [true, 2, undefined], String(requireEffect))
    assert.deepEqual(batch.results[0].result, { methodUsed: 'ax', effect: 'no_effect', visible: true, sent: true })
  }
  // The rule is the same for every state verb: the state it names was read back, whatever the effect says moved.
  const states: [name: string, field: string, want: boolean][] = [['check', 'checked', true], ['uncheck', 'checked', false],
    ['expand', 'expanded', true], ['collapse', 'expanded', false], ['select', 'selected', true], ['scroll_to', 'visible', true]]
  for (const [name, field, want] of states) {
    for (const effect of ['changed', 'unknown', 'no_effect']) {
      said = { effect, [field]: want }
      for (const requireEffect of [true, 'changed', undefined]) {
        const batch = await callTool(rt, 'desktop_batch', { steps: [{ ...verb(name), requireEffect }, type] }) as any
        assert.deepEqual([batch.ok, batch.completed, batch.unverified], [true, 2, undefined], `${name} ${effect} ${requireEffect}`)
      }
    }
  }
  await rt.session.close()

  // Said where a batch is written, and in the skill.
  const gate = ((TOOLS.find(t => t.name === 'desktop_batch')!.inputSchema.properties.steps as { items: { properties: Record<string, { description: string }> } }).items.properties.requireEffect!).description
  const rule = /state verb goes by the state it read back(?: instead)?: the one it names passes both \(already: true,\s+or visible: true after scroll_to(?:, which always asks)?\), the other \(checked: false after check\) fails both/
  assert.match(gate, rule)
  assert.match((await run('help')).out, rule)
  assert.match(skillSource, /a step that read back the state its verb names passes `requireEffect`, and one that read back the other state fails it/)
})

test('a state verb step that read back no state goes by its effect, as any act does: a scroll_to that leaves visible out', async () => {
  const helper = new ScriptedHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY })
  let effect = 'unknown'
  helper.act = f => f.act === 'type' ? { method_used: 'event', effect: 'changed' } : { method_used: 'ax', effect }
  const verb = (name: string) => ({ tool: 'desktop_act', args: { act: 'action', window: 11, target: 'ref:e3', name } })
  const type = { tool: 'desktop_act', args: { act: 'type', window: 11, text: 'Harbour' } }
  // Where the frames cannot say whether the element is in view, the helper leaves visible out: nothing was read
  // back, so nothing passes the step but its effect. It stops where an act of the element's own stops.
  const seen = async (name: string, requireEffect: unknown) => {
    const batch = await callTool(rt, 'desktop_batch', { steps: [{ ...verb(name), ...(requireEffect === undefined ? {} : { requireEffect }) }, type] }) as any
    const error = batch.results[0].error
    return [batch.ok, batch.completed, batch.failedAt, batch.unverified, batch.results[0].result?.visible, error?.code, error?.message]
  }
  const want: Record<string, [ok: boolean, okChanged: boolean, unverified: number[] | undefined]> = {
    no_effect: [false, false, [0]], unknown: [true, false, [0]], changed: [true, true, undefined],
  }
  for (effect of Object.keys(want)) {
    const [ok, okChanged, unverified] = want[effect]!
    for (const requireEffect of [true, 'changed', undefined]) {
      const got = await seen('scroll_to', requireEffect)
      // An action of the element's own stops where the scroll_to stops, under either word. With no word of the
      // caller's it is held to true all the same here, where text with no target follows it: a press answers for
      // such text as a click does, and a scroll_to, which opens and selects nothing, does not.
      assert.deepEqual(await seen('AXPress', requireEffect), requireEffect === undefined ? await seen('scroll_to', true) : got, `${effect} ${requireEffect}`)
      assert.equal(got[0], requireEffect === undefined ? true : requireEffect === true ? ok : okChanged, `${effect} ${requireEffect}`)
      if (got[0]) assert.deepEqual(got[3], unverified, `${effect} ${requireEffect}`)
      else assert.equal(got[5], 'no_effect', `${effect} ${requireEffect}`)
    }
  }
  await rt.session.close()
})

test('a state verb step that read back the other state does not pass requireEffect, whatever the effect', async () => {
  const helper = new ScriptedHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY })
  let said: HelperReply = {}
  helper.act = f => f.act === 'type' ? { method_used: 'event', effect: 'changed' } : { method_used: 'ax', ...said }
  const verb = (name: string) => ({ tool: 'desktop_act', args: { act: 'action', window: 11, target: 'ref:e3', name } })
  const type = { tool: 'desktop_act', args: { act: 'type', window: 11, text: 'Harbour' } }
  const aimed = { tool: 'desktop_act', args: { act: 'type', window: 11, target: 'ref:e5', text: 'Harbour' } }
  const typed = (): number => helper.of('act').filter(a => a.act === 'type').length
  const states: [name: string, field: string, want: boolean][] = [['check', 'checked', true], ['uncheck', 'checked', false],
    ['expand', 'expanded', true], ['collapse', 'expanded', false], ['select', 'selected', true], ['scroll_to', 'visible', true]]
  for (const [name, field, want] of states) {
    for (const effect of ['changed', 'unknown', 'no_effect']) {
      // Something was sent and the state reads the other way: the step did not do what it was for, whatever moved.
      said = { effect, [field]: !want }
      for (const requireEffect of [true, 'changed']) {
        const label = `${name} ${effect} ${requireEffect}`
        const before = typed()
        const batch = await callTool(rt, 'desktop_batch', { steps: [{ ...verb(name), requireEffect }, type] }) as any
        assert.deepEqual([batch.ok, batch.failedAt, batch.results.length, typed() - before], [false, 0, 1, 0], label)
        const error = batch.results[0].error
        // Sent, and seen not to do it: not the same call again.
        assert.deepEqual([error.code, error.retryable, error.detail.step, error.detail.effect, error.detail[field]], ['no_effect', false, 0, effect, !want], label)
        assert.match(error.message, new RegExp(`^steps\\[0\\] ran ${name} and read back ${field}: ${!want}\\.`), label)
      }
      // With no gate the batch goes on and lists the step, also when something changed, where the text after it
      // names its element.
      const unguarded = await callTool(rt, 'desktop_batch', { steps: [verb(name), aimed] }) as any
      assert.deepEqual([unguarded.ok, unguarded.completed, unguarded.unverified], [true, 2, [0]], `${name} ${effect}`)
      // Before text with no target the step is held to its state with no gate of the caller's, as a click is held
      // to what was seen of it: that text was written for the state the verb names. A scroll_to opens and selects
      // nothing, so it answers for no keys and is listed as before.
      const sent = typed()
      const bare = await callTool(rt, 'desktop_batch', { steps: [verb(name), type] }) as any
      if (name === 'scroll_to') assert.deepEqual([bare.ok, bare.completed, bare.unverified], [true, 2, [0]], `${name} ${effect}`)
      else assert.deepEqual([bare.ok, bare.failedAt, bare.results.length, typed() - sent, bare.results[0].error.detail.reason, bare.results[0].error.detail[field]], [false, 0, 1, 0, 'click_unseen', !want], `${name} ${effect}`)
    }
  }
  // The name is read as the helper reads it.
  said = { effect: 'changed', visible: false }
  for (const name of ['Scroll-To', 'SCROLL TO']) {
    const batch = await callTool(rt, 'desktop_batch', { steps: [{ ...verb(name), requireEffect: 'changed' }, type] }) as any
    assert.deepEqual([batch.ok, batch.results[0].error?.detail.visible], [false, false], name)
  }
  // Only a state verb is judged this way, and only by the state it is for: an action of the element's own, a press,
  // and a check that carries another verb's field all go by the effect as before.
  said = { effect: 'changed', checked: false, visible: false }
  for (const step of [verb('AXPress'), { tool: 'desktop_act', args: { act: 'press', window: 11, target: 'ref:e3' } }]) {
    const batch = await callTool(rt, 'desktop_batch', { steps: [{ ...step, requireEffect: 'changed' }, type] }) as any
    assert.deepEqual([batch.ok, batch.completed, batch.unverified], [true, 2, undefined], JSON.stringify(step.args))
  }
  said = { effect: 'changed', expanded: false, visible: false }
  const other = await callTool(rt, 'desktop_batch', { steps: [{ ...verb('check'), requireEffect: 'changed' }, type] }) as any
  assert.deepEqual([other.ok, other.completed, other.unverified], [true, 2, undefined])
  await rt.session.close()

  // Said where a batch is written.
  const gate = ((TOOLS.find(t => t.name === 'desktop_batch')!.inputSchema.properties.steps as { items: { properties: Record<string, { description: string }> } }).items.properties.requireEffect!).description
  assert.match(gate, /the other \(checked: false after check\) fails both/)
  assert.match((await run('help')).out, /the other \(checked: false after check\) fails both/)
})

test('batch AX snake case filters, waits and byte limits reach the helper and timeouts stop the batch', async () => {
  const helper = new ScriptedHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY })
  const args = { window: 11, exact_name: 'Done', wait_ms: 0, max_bytes: 4096 }
  helper.tree = () => ({ refs: 0, text: '' })
  const steps = [{ tool: 'desktop_ax', args }, { tool: 'desktop_act', args: { window: 11, act: 'keys', keys: ['tab'] } }]
  const batch = await callTool(rt, 'desktop_batch', { steps }) as any
  assert.deepEqual([batch.failedAt, batch.results[0].error.code, helper.of('act').length], [0, 'timeout', 0])
  const read = helper.of('ax_tree')[0]
  assert.deepEqual([read.exact_name, read.max_bytes, read.fresh], ['Done', 4096, true])
  await assert.rejects(callTool(rt, 'desktop_ax', { ...args, exactName: 'Other' }), refusedAs('bad_request'))
  await rt.session.close()
})

test('an opening act binds $new and $opened to one leased same-owner child through an AX read and a second input', async () => {
  const helper = new ScriptedHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY })
  const child = { window: 22, bundle: 'com.apple.Mail', app: 'Mail', generation: 7 }
  helper.extraWindows = [{ ...child, window: 21 }]
  helper.act = f => {
    if (f.window === 11) {
      helper.extraWindows.push({ ...child, window: 23, pid: 9 }, { ...child, window: 24, bundle: 'other' })
      setTimeout(() => helper.extraWindows.push(child), 10)
    }
    return { effect: 'changed' }
  }
  helper.tree = () => ({ text: 'e4 AXButton "Choose"', refs: 1, generation: 7 })
  const steps = [
    { tool: 'desktop_act', args: { window: 11, act: 'click', target: 'point:10,20' } },
    { tool: 'desktop_ax', args: { window: '$new', wait_ms: 1500, exact_name: 'Choose' } },
    { tool: 'desktop_act', args: { window: '$opened', act: 'press', target: 'ref:e4', waitMs: 0 } },
  ]
  const batch = await callTool(rt, 'desktop_batch', { steps }) as any
  assert.deepEqual([batch.ok, batch.completed, batch.results[1].window, batch.results[2].window], [true, 3, 22, 22])
  const act = helper.of('act').at(-1)!
  assert.deepEqual([act.window, act.generation, act.lease], [22, 7, rt.session.leases.get(22)?.id])
  assert.deepEqual(helper.of('lease_set').map(l => l.window), [11, 22])
  await rt.session.close()
})

test('a batch goes on in the window it opened when its caller is listed as the window\'s holder the way every client is told a holder: the id on one short line', async () => {
  // An id the helper gives another client only in part: a window list names a holder in 40 characters at most.
  const id = `agent-${'7'.repeat(60)}`
  const helper = new ScriptedHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY, caller: id })
  const child: Record<string, unknown> = { window: 22, bundle: 'com.apple.Mail', app: 'Mail', generation: 7 }
  helper.act = f => { if (f.window === 11) helper.extraWindows.push(child); return { effect: 'changed' } }
  helper.tree = () => ({ text: 'e4 AXButton "Choose"', refs: 1, generation: 7 })
  // As the helper lists a window from the moment it is leased: with its holder's id, as it shows one.
  const request = helper.request.bind(helper)
  helper.request = async (op, fields = {}) => {
    if (op === 'lease_set' && fields.window === 22) child.held_by = shown((fields.agent as { id: string }).id)
    return request(op, fields)
  }
  const steps = [
    { tool: 'desktop_act', args: { window: 11, act: 'click', target: 'point:10,20' } },
    { tool: 'desktop_act', args: { window: '$new', act: 'press', target: 'ref:e4', waitMs: 0 } },
    { tool: 'desktop_act', args: { window: '$opened', act: 'press', target: 'ref:e4', waitMs: 0 } },
  ]
  const batch = await callTool(rt, 'desktop_batch', { steps }) as any
  assert.deepEqual([batch.ok, batch.completed, batch.results[2]?.window, child.held_by], [true, 3, 22, id.slice(0, 40)])
  // Its own leases are listed to it the same way.
  assert.deepEqual((await callTool(rt, 'desktop_lease') as { leases: { key: number; caller: string }[] }).leases.map(l => [l.key, l.caller]), [[11, id.slice(0, 40)], [22, id.slice(0, 40)]])
  await rt.session.close()
})

test('transient resolution refuses missing, ambiguous, busy, replaced or stale children without sending input', async () => {
  for (const [scenario, code] of [['missing', 'timeout'], ['ambiguous', 'stale_ref'], ['held', 'busy'], ['generation', 'stale_generation'], ['owner', 'stale_ref']]) {
    const helper = new ScriptedHelper()
    const rt = await createRuntime({ helper, policyPath: POLICY })
    const child = { window: 22, bundle: 'com.apple.Mail', app: 'Mail', generation: 3 }
    helper.act = () => {
      if (scenario !== 'missing') helper.extraWindows.push({ ...child, ...(scenario === 'held' ? { held_by: 'elsewhere' } : {}) })
      if (scenario === 'ambiguous') helper.extraWindows.push({ ...child, window: 23 })
      return { effect: 'changed' }
    }
    const request = helper.request.bind(helper)
    helper.request = async (op, fields) => {
      if (op === 'lease_set' && fields?.window === 22) {
        if (scenario === 'generation') helper.extraWindows[0].generation = 4
        if (scenario === 'owner') helper.extraWindows[0].pid = 8
      }
      return request(op, fields)
    }
    const open = { tool: 'desktop_intent', args: { window: 11, verb: 'click', target: 'ref:e3' } }
    const hit = { tool: 'desktop_act', waitMs: 0, args: { window: '$new', act: 'keys', keys: ['return'] } }
    await assert.rejects(callTool(rt, 'desktop_batch', { steps: [hit] }), refusedAs('bad_request'))
    await assert.rejects(callTool(rt, 'desktop_batch', { steps: [open, { ...hit, waitMs: -1 }] }), refusedAs('bad_request'))
    const batch = await callTool(rt, 'desktop_batch', { steps: [open, hit] }) as any
    assert.deepEqual([batch.failedAt, batch.results[1].error.code, helper.of('act').length], [1, code, 1], scenario)
    assert.equal(rt.session.leases.get(22), undefined)
    await rt.session.close()
  }
})

// The menu bar's window as the helper lists it: system chrome whose owner is named Window Server, with a bundle id
// or with none. What an act there opens is no new window of that owner, so "$new" has nothing to find after it.
const menuBarWindow = (bundle?: string) => ({ window: 61, pid: 410, ...(bundle !== undefined ? { bundle } : {}), app: 'Window Server', title: 'Menubar', frame: { x: 0, y: 0, width: 1728, height: 37 }, onscreen: true, system_chrome: true })
const NOT_AFTER_THE_MENU_BAR = 'Window 61 is the menu bar\'s: "$new" watches for a new window of the window\'s own app, and none comes after an act there. Nothing was sent. For a status item\'s menu, press the item, read the same window with desktop_ax, ref set to the status item and fresh: true, and press the menu entry by its own ref.'
/** A batch that acts in a window and then names "$new", on a desktop that lists that window: its answer, and what reached the helper. */
const actThenNew = async (listed: Record<string, unknown>, opening: object, policyPath = POLICY) => {
  const helper = new ScriptedHelper()
  helper.extraWindows.unshift(listed)
  const rt = await createRuntime({ helper, policyPath, caller: 'tester', openSettleMs: 40 })
  const batch = await callTool(rt, 'desktop_batch', { steps: [opening, { tool: 'desktop_act', waitMs: 60, args: { window: '$new', act: 'press', target: 'ref:e2' } }, { tool: 'desktop_ax', args: { window: '$new' } }] }) as any
  await rt.session.close()
  return { batch, acts: helper.of('act').map(a => [a.act, a.window]), leases: helper.of('lease_set').map(l => l.window) }
}
const barPress = (window: number) => ({ tool: 'desktop_act', args: { act: 'press', window, target: 'ref:e4' } })
const barClick = (window: number) => ({ tool: 'desktop_intent', args: { verb: 'click', window, target: 'ref:e4' } })

test('"$new" after an act in the menu bar\'s window is refused before that act, with the way to a status item\'s menu: a window listed with no bundle id', async () => {
  for (const bundle of ['', undefined]) {
    for (const opening of [barPress(61), barClick(61)]) {
      const { batch, acts, leases } = await actThenNew(menuBarWindow(bundle), opening)
      assert.deepEqual([batch.ok, batch.completed, batch.total, batch.failedAt, batch.results.length], [false, 0, 3, 0, 1], JSON.stringify(batch))
      assert.deepEqual(batch.results[0].error, { code: 'no_window', sent: false, message: NOT_AFTER_THE_MENU_BAR, detail: { reason: 'menu_bar', window: 61 } })
      assert.deepEqual([acts, leases], [[], []], 'no act and no lease reached the helper')
    }
  }
  // The skill says so where it teaches "$new", in the words of its own steps for a status item.
  for (const word of ['A `"$new"` step does not follow an act in the menu bar\'s window', 'as `no_window` with `error.detail.reason` `menu_bar`', 'read the same window with `desktop_ax`, `ref` set to the status item and `fresh: true`. Press the menu entry by its own ref.']) assert.ok(skillSource.includes(word), word)
})

test('"$new" after an act in the menu bar\'s window is refused before that act, with the way to a status item\'s menu: a window listed with a bundle id', async () => {
  for (const opening of [barPress(61), barClick(61)]) {
    // With a bundle id on the window the click used to go out, and the "$new" step then waited for a window that never came.
    const { batch, acts, leases } = await actThenNew(menuBarWindow('com.apple.WindowServer'), opening)
    assert.deepEqual([batch.ok, batch.completed, batch.total, batch.failedAt, batch.results.length], [false, 0, 3, 0, 1], JSON.stringify(batch))
    assert.deepEqual(batch.results[0].error, { code: 'no_window', sent: false, message: NOT_AFTER_THE_MENU_BAR, detail: { reason: 'menu_bar', window: 61 } })
    assert.deepEqual([acts, leases], [[], []], 'the click did not go out')
  }
  // The same press with no "$new" after it goes out as ever: it is the watch that is refused, not the act.
  const helper = new ScriptedHelper()
  helper.extraWindows.unshift(menuBarWindow('com.apple.WindowServer'))
  const rt = await createRuntime({ helper, policyPath: POLICY, caller: 'tester' })
  const plain = await callTool(rt, 'desktop_batch', { steps: [barPress(61), { tool: 'desktop_ax', args: { window: 61, ref: 'e4', fresh: true } }] }) as any
  assert.deepEqual([plain.ok, plain.completed, helper.of('act').map(a => [a.act, a.window])], [true, 2, [['press', 61]]])
  await rt.session.close()
  // Nobody is asked to approve a press that is not sent. Under a rule that asks before the owner is driven, with
  // nobody set up to ask, the refusal is the same: it comes before the question.
  const asks = join(scratch, 'bar-asks.json')
  writeFileSync(asks, JSON.stringify({ version: 1, bundles: { 'com.apple.WindowServer': 'prompt' } }))
  const unasked = await actThenNew(menuBarWindow('com.apple.WindowServer'), barPress(61), asks)
  assert.deepEqual([unasked.batch.failedAt, unasked.batch.results[0].error, unasked.acts], [0, { code: 'no_window', sent: false, message: NOT_AFTER_THE_MENU_BAR, detail: { reason: 'menu_bar', window: 61 } }, []])
})

test('"$new" after an act in the menu bar\'s window says nothing of that window to a caller whom policy keeps from it: its owner hidden, or system chrome switched off', async () => {
  const policy = (name: string, body: object) => { const path = join(scratch, name); writeFileSync(path, JSON.stringify({ version: 1, ...body })); return path }
  const hidden = policy('bar-hidden.json', { bundles: { 'com.apple.WindowServer': 'hidden' } }), noChrome = policy('bar-no-chrome.json', { systemChrome: false })
  // The refusal that names the menu bar is for a caller who may know of the window, by the test of every listing.
  // These are answered as any other window is, in the words there always were, with nothing sent.
  for (const [listed, policyPath, message] of [
    [menuBarWindow('com.apple.WindowServer'), hidden, 'A new window needs a visible native owner.'],
    [menuBarWindow(''), noChrome, 'A new window needs a visible native owner.'],
    [menuBarWindow('com.apple.WindowServer'), noChrome, 'The original window is gone or has changed owner.'],
  ] as const) {
    for (const opening of [barPress(61), barClick(61)]) {
      const { batch, acts } = await actThenNew(listed, opening, policyPath)
      assert.deepEqual([batch.completed, batch.failedAt, batch.results[0].error, acts], [0, 0, { code: 'no_window', sent: false, message }, []], JSON.stringify(batch))
    }
  }
})

test('"$new" after an act in any other window is watched for as before: an app window with no bundle id keeps its refusal, and system chrome that is not the menu bar\'s is acted in', async () => {
  // An app with no bundle id: refused in the words there always were, with no reason, and nothing sent.
  const bare = await actThenNew({ window: 71, pid: 500, bundle: '', app: 'Ledger Lane', title: 'Ledger', frame: { x: 40, y: 60, width: 640, height: 480 }, onscreen: true }, barPress(71))
  assert.deepEqual([bare.batch.completed, bare.batch.failedAt, bare.batch.results[0].error, bare.acts], [0, 0, { code: 'no_window', sent: false, message: 'A new window needs a visible native owner.' }, []])
  // The window is told by both: system chrome, and the owner's name. The Dock's is system chrome of another owner,
  // and an app may be named as it likes. In each the press goes out, and "$new" waits for a window of that owner.
  const dock = await actThenNew({ window: 62, pid: 420, bundle: 'com.apple.dock', app: 'Dock', title: 'Dock', frame: { x: 0, y: 1040, width: 1728, height: 77 }, onscreen: true, system_chrome: true }, barPress(62))
  assert.deepEqual([dock.batch.failedAt, dock.batch.results[1].error.code, dock.batch.results[1].error.message, dock.acts], [1, 'timeout', 'No new window appeared for the owner.', [['press', 62]]])
  const named = await actThenNew({ window: 72, pid: 510, bundle: 'com.example.windowserver', app: 'Window Server', title: 'Menubar', frame: { x: 40, y: 60, width: 640, height: 480 }, onscreen: true }, barPress(72))
  assert.deepEqual([named.batch.failedAt, named.batch.results[1].error.code, named.acts], [1, 'timeout', [['press', 72]]])
})

test('in a batch "$new" is the window that stays: one that closes first is passed over, and two that stay are named', async () => {
  const sheet = { bundle: 'com.apple.Mail', app: 'Mail', generation: 7, frame: { x: 40, y: 60, width: 480, height: 320 } }
  const open = { tool: 'desktop_intent', args: { window: 11, verb: 'click', target: 'ref:e3' } }
  const helper = new ScriptedHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY, openSettleMs: 40 })
  helper.act = f => {
    if (f.window === 11) {
      // The menu is still listed when the act returns. Then it goes, and the sheet comes up.
      helper.extraWindows.push({ ...sheet, window: 21, title: '' })
      setTimeout(() => { helper.extraWindows = [{ ...sheet, window: 22, title: 'Save' }] }, 15)
    }
    // A pop-up in the sheet opens its menu, which is one more new window of the app.
    if (f.window === 22) helper.extraWindows.push({ ...sheet, window: 23, title: '', frame: { x: 60, y: 90, width: 180, height: 96 } })
    return { effect: 'changed' }
  }
  helper.tree = () => ({ text: 'e4 AXPopUpButton "Format"', refs: 1, generation: 7 })
  const batch = await callTool(rt, 'desktop_batch', { steps: [open,
    { tool: 'desktop_ax', args: { window: '$new' } },
    { tool: 'desktop_act', args: { window: '$new', act: 'press', target: 'ref:e4' } },
    { tool: 'desktop_ax', args: { window: '$opened', ref: 'e4' } },
  ] }) as any
  assert.deepEqual([batch.ok, batch.completed, batch.results.map((r: { window?: number }) => r.window)], [true, 4, [undefined, 22, 22, 22]])
  assert.deepEqual(helper.of('lease_set').map(l => l.window), [11, 22], 'neither the menu that went nor the one that came later was held')
  assert.deepEqual([helper.of('ax_tree').some(r => r.window !== 22), helper.of('act').at(-1)!.window], [false, 22])
  await rt.session.close()

  // Two new windows stay: the step says which, and the next call uses the number of the one that was meant.
  const both = new ScriptedHelper()
  const second = await createRuntime({ helper: both, policyPath: POLICY, openSettleMs: 40 })
  both.act = f => {
    if (f.window === 11) both.extraWindows.push({ ...sheet, window: 31, title: 'Timetable' }, { ...sheet, window: 32, title: '', frame: { x: 0, y: 0, width: 260, height: 400 } })
    return { effect: 'changed' }
  }
  const refused = await callTool(second, 'desktop_batch', { steps: [open, { tool: 'desktop_ax', args: { window: '$new' } }] }) as any
  const error = refused.results[1].error
  assert.deepEqual([refused.ok, refused.failedAt, error.code], [false, 1, 'stale_ref'])
  assert.equal(error.message, '2 new windows stayed where one was expected: 31 "Timetable" 480×320, 32 (no title) 260×400. Use the number of the one you mean.')
  assert.deepEqual(error.detail.candidates, [{ window: 31, title: 'Timetable', width: 480, height: 320 }, { window: 32, title: '', width: 260, height: 400 }])
  assert.deepEqual([second.session.leases.get(31), second.session.leases.get(32)], [undefined, undefined])
  assert.equal((await callTool(second, 'desktop_ax', { window: error.detail.candidates[0].window }) as { window: number }).window, 31)
  await second.session.close()
})

import { MAX_BOUND_TEXT_BYTES } from '../../core/src/router/bindings.ts'

// Batch bindings. A small app with two windows. What a search finds there is said by the name it asks for. As with
// the helper, a search for a whole name (`exact_name`) says a line and the ref of its one match, and a search by
// query says the same lines and names no element. A search whose line is whole says nothing more of the element:
// its own text comes with a read by ref.
const QUAY = { bundle: 'com.example.quayoffice', app: 'Quay Office', pid: 7, onscreen: true }
const QUAY_FOUND: Record<string, Record<string, unknown>> = {
  Berth: { text: 'e7 AXTextField "Berth" value="North 4" @20,30 120×22', refs: 1, unique_ref: 'e7' },
  'Next sailing': { text: 'e9 AXTextField "Next sailing" value="07:40" @20,60 60×16', refs: 1, unique_ref: 'e9' },
  Sailing: { text: 'e11 AXButton "Sailing" press\ne12 AXMenuItem "Sailing" press', refs: 2 },
  Fog: { text: 'e10 AXStaticText "Fog"', refs: 1, unique_ref: 'e10' },
  Depart: { text: 'e3 AXButton "Depart" press', refs: 1, unique_ref: 'e3' },
  Pilot: { text: 'e5 AXGroup "Pilot"', refs: 1, unique_ref: 'e5' },
  Gangway: { text: 'e8 AXTextField "Gangway" value="Aft"', refs: 1, unique_ref: 'e8' },
  Manifest: { text: 'e6 AXTextArea "Manifest" value="crate crate crate…"', refs: 1, unique_ref: 'e6' },
}
const QUAY_ELEMENT: Record<string, Record<string, unknown>> = {
  e7: { role: 'AXTextField', label: 'Berth', value: 'North 4' },
  e9: { role: 'AXTextField', label: 'Next sailing', value: '07:40' },
  e10: { role: 'AXStaticText', label: 'Fog' },
  e3: { role: 'AXButton', label: 'Depart' },
  e6: { role: 'AXTextArea', label: 'Manifest', value: 'crate '.repeat(100) },
}
class QuayHelper extends ScriptedHelper {
  /** Every act as it was sent, with the method it asked for. */
  sent: Record<string, any>[] = []
  override extraWindows: Record<string, unknown>[] = [
    { ...QUAY, window: 5100, title: 'Berths', frame: { x: 40, y: 38, width: 900, height: 600 }, front: true },
    { ...QUAY, window: 5102, title: 'Rates', frame: { x: 300, y: 200, width: 480, height: 320 } },
  ]
  override tree = (f: Record<string, any>): HelperReply => {
    // The ref of an element that has gone since it was found.
    if (f.ref === 'e8') throw new ScreenRefusal('stale_ref', 'ref e8 names no element of window 5100 now')
    if (f.ref) {
      // As the helper: each text whole up to the bytes asked for, and one that is longer cut, with what is left.
      const element = QUAY_ELEMENT[f.ref], value = element?.value
      const cut = typeof value === 'string' && Buffer.byteLength(value) > f.max_bytes ? { value: value.slice(0, f.max_bytes), valueTruncated: true, valueLeft: Buffer.byteLength(value) - f.max_bytes } : {}
      return { window: f.window, generation: 4, truncated: false, text: '', refs: 1, ...(element ? { element: { ref: f.ref, ...element, ...cut } } : {}) }
    }
    const reply = { window: f.window, generation: 4, truncated: false }
    // A whole name, in its own case, names the one element that has it. No element has a name that is not listed.
    if (f.exact_name !== undefined) return { ...reply, ...(QUAY_FOUND[f.exact_name] ?? { text: '', refs: 0 }) }
    // A query finds the same lines, whatever its case, and names no element: unique_ref is said of a whole name alone.
    const { unique_ref: _, ...lines } = Object.entries(QUAY_FOUND).find(([name]) => name.toLowerCase() === String(f.query ?? '').toLowerCase())?.[1]
      ?? { text: 'e1 AXWindow "Berths"\n  e3 AXButton "Depart" press', refs: 2 }
    return { ...reply, ...lines }
  }
  override act = (f: Record<string, any>): HelperReply => { this.sent.push(f); return { method_used: f.method ?? 'auto', effect: 'changed' } }
}
const quay = async (extra: object = {}) => {
  const helper = new QuayHelper()
  return { helper, rt: await createRuntime({ helper, policyPath: POLICY, caller: 'tester', ...extra }) }
}
type BoundBatch = { ok: boolean; completed: number; total: number; failedAt?: number; stopped?: boolean; results: { tool: string; window?: number; ok: boolean; bound?: { target?: string; text?: string }; result?: any; error?: any }[] }
const inBerths = { as: 'w', tool: 'desktop_windows', args: { app: 'Quay Office', titleContains: 'Berths' } }
const quayFind = (as: string, exactName: string, window: unknown = '$w.window') => ({ as, tool: 'desktop_ax', args: { window, exactName } })
const quayPress = (window: unknown, target: unknown, extra: object = {}) => ({ tool: 'desktop_act', args: { act: 'press', window, target }, ...extra })
const quaySent = (helper: QuayHelper) => helper.sent.map(a => [a.act, a.window, a.target?.ref, a.text])

test('a later step of a batch takes what a named step found: the one window of a listing, the one match of a search, and its value', async () => {
  const { helper, rt } = await quay()
  const batch = await callTool(rt, 'desktop_batch', { steps: [
    inBerths, quayFind('berth', 'Berth'), quayFind('next', 'Next sailing'),
    quayPress('$w.window', '$berth.ref'),
    { tool: 'desktop_act', args: { act: 'set_value', window: '$w.window', target: '$berth.ref', text: '$next.value' } },
    { tool: 'desktop_act', args: { act: 'type', window: '$berth.window', target: 'ref:e3', text: '$berth.value' } },
    { tool: 'desktop_look', args: { window: '$w.window' } },
  ] }) as BoundBatch
  assert.deepEqual([batch.ok, batch.completed, batch.total], [true, 7, 7])
  // Each bound step went out as the call a caller would have made with the value written out.
  assert.deepEqual(quaySent(helper), [['press', 5100, 'e7', undefined], ['set_value', 5100, 'e7', '07:40'], ['type', 5100, 'e3', 'North 4']])
  // A value is read from the match by its ref when the step that takes it runs: a search says a line of its match,
  // and the element's own text only where that line was cut. It is a fresh read, not one the helper kept.
  assert.deepEqual(helper.of('ax_tree').map(r => [r.window, r.exact_name ?? r.ref, r.max_bytes, r.fresh]), [[5100, 'Berth', undefined, undefined], [5100, 'Next sailing', undefined, undefined], [5100, 'e9', MAX_BOUND_TEXT_BYTES, true], [5100, 'e7', MAX_BOUND_TEXT_BYTES, true]])
  assert.deepEqual([batch.results[1]!.result.uniqueRef, 'element' in batch.results[1]!.result], ['e7', false])
  assert.equal(helper.of('capture').at(-1)!.target.window, 5100)
  // A value goes to any window: it is read in the window it was found in, and written where the step says.
  // The name is asked for under either spelling desktop_ax takes (exact_name is read as exactName before the batch
  // is planned), and a role beside it goes to the helper with it.
  const across = await callTool(rt, 'desktop_batch', { steps: [inBerths, { as: 'berth', tool: 'desktop_ax', args: { window: '$w.window', exact_name: 'Berth', role: 'textfield' } }, { tool: 'desktop_act', args: { act: 'type', window: 5102, target: 'ref:e3', text: '$berth.value' } }] }) as BoundBatch
  assert.deepEqual([across.ok, helper.of('ax_tree').at(-1)!.window, helper.of('ax_tree').at(-1)!.ref, quaySent(helper).at(-1)], [true, 5100, 'e7', ['type', 5102, 'e3', 'North 4']])
  assert.deepEqual([helper.of('ax_tree').at(-2)!.exact_name, helper.of('ax_tree').at(-2)!.role], ['Berth', 'textfield'])
  // A static text is named by what it shows, so that is its value, as the app writes it.
  const shows = await callTool(rt, 'desktop_batch', { steps: [inBerths, quayFind('fog', 'Fog'), { tool: 'desktop_act', args: { act: 'type', window: '$w.window', target: 'ref:e3', text: '$fog.value' } }] }) as BoundBatch
  assert.deepEqual([shows.ok, shows.results[2]!.bound, quaySent(helper).at(-1)], [true, { text: 'Fog' }, ['type', 5100, 'e3', 'Fog']])
  // Its entry says what was bound: the window where "$new" says one, the target and the text beside it.
  assert.deepEqual(batch.results.map(r => [r.window, r.bound]), [[undefined, undefined], [5100, undefined], [5100, undefined], [5100, { target: 'ref:e7' }], [5100, { target: 'ref:e7', text: '07:40' }], [5100, { text: 'North 4' }], [5100, undefined]])
  assert.deepEqual(Object.keys(batch.results[4]!), ['tool', 'window', 'ok', 'ms', 'bound', 'result'])

  // A listing as lines names its window as well, and so does a step by the window it was given, in digits or as "$new" found it.
  const lines = await callTool(rt, 'desktop_batch', { steps: [
    { ...inBerths, args: { ...inBerths.args, lines: true } }, { as: 'first', tool: 'desktop_ax', args: { window: '$w.window' } },
    { as: 'second', tool: 'desktop_ax', args: { window: '5102' } }, { tool: 'desktop_ax', args: { window: '$second.window' } }, { tool: 'desktop_ax', args: { window: '$first.window' } },
  ] }) as BoundBatch
  assert.deepEqual([lines.ok, lines.results.map(r => r.window)], [true, [undefined, 5100, undefined, 5102, 5100]])

  // An orient call lists both windows of the app and names the one in front: that is the window of its name.
  const oriented = await callTool(rt, 'desktop_batch', { steps: [{ as: 'o', tool: 'desktop_windows', args: { app: 'Quay Office', orient: true } }, { tool: 'desktop_ax', args: { window: '$o.window', query: 'berth' } }] }) as BoundBatch
  assert.deepEqual([oriented.ok, oriented.results[0]!.result.lines.length, oriented.results[0]!.result.orient.window, oriented.results[1]!.window], [true, 2, 5100, 5100])
  // That read is a search by query. It found the one field, and it says its line and not which element that is:
  // a read names its one match for a whole name alone, which is why a ref is asked of no other search.
  assert.deepEqual([oriented.results[1]!.result.refs, oriented.results[1]!.result.text, 'uniqueRef' in oriented.results[1]!.result], [1, 'e7 AXTextField "Berth" value="North 4" @20,30 120×22', false])

  // The schema says the key, and a step's keys are refused by it.
  const step = TOOLS.find(t => t.name === 'desktop_batch')!.inputSchema.properties.steps as { items: { properties: Record<string, { type?: string; description?: string }> } }
  assert.equal(step.items.properties.as!.type, 'string')
  for (const word of ['"$w.window"', '"$w.opened"', '"$w.ref"', '"$w.value"', 'the one match of this desktop_ax search by exactName', 'fails its step with candidates and sends nothing', 'bound.target or bound.text', 'Keys or text with no target are not taken in a bound window']) assert.ok(step.items.properties.as!.description!.includes(word), word)
  // The command line's help says of a ref what the schema says.
  assert.ok((await run('--help')).out.includes('"$w.ref" as its target (the one match of that desktop_ax search by exactName) or "$w.value" as its text'))
  // The skill teaches the same four and the rule for keys, and the batch it shows passes every check before step one:
  // on this desktop its app has no window, which is the first thing the batch finds out, at the step that asks.
  for (const word of ['## Use what an earlier step found', '`"window": "$w.window"`', '`"window": "$w.opened"`', '`"target": "$pier.ref"`', '`"text": "$pier.value"`', 'the one match of the named `desktop_ax` search by `exactName`',
    'A search by `query` or `role` names no one element, so a ref or a value asked of one is `bad_request` before step one', 'Keys and text with no target are not taken in a bound window']) assert.ok(skillSource.includes(word), word)
  const shown = JSON.parse(/## Use what an earlier step found[^]*?```json\n([^]*?)```/.exec(skillSource)![1]!) as { steps: { as?: string; args: Record<string, unknown> }[] }
  // The step it takes a ref from searches for a whole name.
  assert.deepEqual([shown.steps[1]!.as, shown.steps[1]!.args.exactName, shown.steps[1]!.args.role, 'query' in shown.steps[1]!.args, shown.steps[2]!.args.target], ['pier', 'Pier', 'textfield', false, '$pier.ref'])
  const taught = await callTool(rt, 'desktop_batch', shown) as BoundBatch
  assert.deepEqual([taught.total, taught.failedAt, taught.results[1]!.error.code, taught.results[1]!.error.message], [3, 1, 'no_window', '"$w.window" names no window: steps[0] listed none'])
  await rt.session.close()
})

test('a batch opens an app as a named step and goes on in the one window it shows', async () => {
  const helper = new QuayHelper()
  const shown = helper.extraWindows
  helper.extraWindows = []
  const launcher = { bundleOf: async () => QUAY.bundle, launch: async () => { setTimeout(() => { helper.extraWindows = shown.slice(0, 1) }, 40) } }
  const rt = await createRuntime({ helper, policyPath: POLICY, caller: 'tester', launcher })
  const steps = [
    { as: 't', tool: 'desktop_open', args: { app: 'Quay Office' } }, quayFind('berth', 'Berth', '$t.window'),
    { tool: 'desktop_act', args: { act: 'type', window: '$t.window', target: '$berth.ref', text: 'South 2' } },
    { tool: 'desktop_ax', args: { window: '$t.window', ref: 'e7' } },
  ]
  const batch = await callTool(rt, 'desktop_batch', { steps }) as BoundBatch
  assert.deepEqual([batch.ok, batch.completed, batch.results.map(r => r.window)], [true, 4, [undefined, 5100, 5100, 5100]])
  assert.deepEqual([quaySent(helper), helper.of('ax_tree').at(-1)!.ref], [[['type', 5100, 'e7', 'South 2']], 'e7'])

  // An app that shows two windows has not said which: the step that asks is refused with both, and nothing is typed.
  helper.extraWindows = []
  helper.sent = []
  launcher.launch = async () => { setTimeout(() => { helper.extraWindows = shown.slice() }, 40) }
  const two = await callTool(rt, 'desktop_batch', { steps }) as BoundBatch
  const error = two.results[1]!.error
  assert.deepEqual([two.ok, two.failedAt, two.stopped, error.code, error.detail.candidates.map((c: { window: number }) => c.window), helper.sent], [false, 1, true, 'stale_ref', [5100, 5102], []])
  assert.match(error.message, /^"\$t\.window" names 2 windows where one was expected: 5100 "Berths" 900×600, 5102 "Rates" 480×320\. /)
  // One that shows none in its wait is no window either.
  helper.extraWindows = []
  launcher.launch = async () => {}
  const none = await callTool(rt, 'desktop_batch', { steps: [{ as: 't', tool: 'desktop_open', args: { app: 'Quay Office', timeoutMs: 60 } }, ...steps.slice(1)] }) as BoundBatch
  assert.deepEqual([none.failedAt, none.results[1]!.error.code, none.results[1]!.error.message], [1, 'no_window', '"$t.window" names no window: steps[0] showed none in its wait'])
  await rt.session.close()
})

test('a batch checks its bindings before step one: a wrong name, field or place in a later step runs nothing, and the rest of a bound step is checked as ever', async () => {
  const { helper, rt } = await quay()
  const said = async (steps: object[], extra: object = {}) => { const e = await refusal(callTool(rt, 'desktop_batch', { steps, ...extra })); assert.equal(e.code, 'bad_request'); return e.message }
  const berth = quayFind('berth', 'Berth')
  assert.equal(await said([inBerths, berth, quayPress('$w.window', '$bert.ref')]), 'steps[2]: target "$bert.ref" names no step. Named in this batch: w, berth. To send those characters themselves, use a batch that names no step')
  assert.equal(await said([inBerths, berth, quayPress('$w.window', '$berth.reff')]), 'steps[2]: target "$berth.reff": a named step has window, opened, ref, value, not reff')
  assert.equal(await said([quayPress('$w.window', 'ref:e3'), inBerths]), 'steps[0]: window "$w.window" is asked of steps[1], which runs after this one: name an earlier step')
  assert.equal(await said([inBerths, berth, quayPress('$berth.ref', 'ref:e3')]), 'steps[2]: "$berth.ref" goes in target, not in window')
  assert.equal(await said([inBerths, quayPress('$w.window', '$w.ref')]), 'steps[1]: "$w.ref": it is of the one match of a desktop_ax search by exactName, and steps[0] is a desktop_windows')
  // A ref and a value are of a search for a whole name, and of no other: the helper says which element a read
  // matched of that search alone, so a step that searches by query or by role could never give one.
  const searching = (args: object) => ({ as: 'berth', tool: 'desktop_ax', args: { window: '$w.window', ...args } })
  const typeBerth = { tool: 'desktop_act', args: { act: 'type', window: '$w.window', target: 'ref:e3', text: '$berth.value' } }
  const whole = (by: string) => `it is of the one match of a search by exactName, and steps[1] searches by ${by}: only a search for a whole name says which element matched. Give steps[1] exactName, with role to tell two of a name apart`
  assert.equal(await said([inBerths, searching({ query: 'berth' }), quayPress('$w.window', '$berth.ref')]), `steps[2]: "$berth.ref": ${whole('query')}`)
  assert.equal(await said([inBerths, searching({ query: 'berth', role: 'textfield' }), typeBerth]), `steps[2]: "$berth.value": ${whole('query')}`)
  assert.equal(await said([inBerths, searching({ role: 'textfield' }), quayPress('$w.window', '$berth.ref')]), `steps[2]: "$berth.ref": ${whole('role')}`)
  assert.equal(await said([inBerths, searching({}), typeBerth]), 'steps[2]: "$berth.value": it is of the one match of a search by exactName, and steps[1] has no exactName')
  // Its window is the step's own whatever it searches by.
  assert.equal(await said([inBerths, searching({ query: 'berth' }), { tool: 'desktop_act', args: { act: 'press', window: '$berth.window', target: 'ref:e3', count: 'two' } }]), 'steps[2]: count is a whole number, not "two"')
  assert.equal(await said([inBerths, { ...berth, as: 'w' }]), 'steps[1]: as "w" is the name of steps[0] already')
  assert.match(await said([{ ...inBerths, as: 'The window' }]), /^steps\[0\]: as is a name for this step: a lowercase letter, /)
  assert.equal(await said([quayFind('berth', 'Berth', 5100), quayPress(5102, '$berth.ref')]), 'steps[1]: "$berth.ref" was read in window 5100 (steps[0]) and this step is in window 5102: a ref belongs to the window it was read in')
  // The rest of a bound step is checked before step one as any step is, with what it binds standing in by type.
  assert.match(await said([inBerths, berth, quayPress('$w.window', '$berth.ref', { colour: 'red' })]), /^steps\[2\] does not take colour\. It takes tool, args, waitMs, expect, requireEffect, expectChanged, as$/)
  assert.match(await said([inBerths, berth, { tool: 'desktop_act', args: { act: 'press', window: '$w.window', target: '$berth.ref', colour: 'red' } }]), /^steps\[2\]: desktop_act does not take colour\. It takes /)
  assert.equal(await said([inBerths, berth, { tool: 'desktop_act', args: { act: 'press', window: '$w.window', target: '$berth.ref', count: 'two' } }]), 'steps[2]: count is a whole number, not "two"')
  assert.equal(await said([inBerths, berth, { tool: 'desktop_act', args: { act: 'set_value', window: '$w.window', target: '$berth.ref' } }]), 'steps[2]: set_value needs target and text')
  assert.equal(await said([inBerths, berth, { tool: 'desktop_act', args: { act: 'press', window: '$w.window' } }]), 'steps[2]: press needs target')
  assert.equal(await said([inBerths, berth, { tool: 'desktop_ax', args: { window: '$w.window', full: 'yes' } }]), 'steps[2]: full is true or false, not "yes"')
  // A step in "$new" may bind its target: the window stands in as it does there, and the target by its type.
  assert.equal(await said([quayPress(5100, 'ref:e3'), quayFind('berth', 'Berth', '$new'), { tool: 'desktop_act', args: { act: 'press', window: '$new', target: '$berth.ref', count: 'two' } }]), 'steps[2]: count is a whole number, not "two"')
  // A wait on a step is the wait for a window that opens: "$name.opened" takes one as "$new" does, and "$name.window" waits for nothing.
  const opens = { as: 'add', ...quayPress(5100, 'ref:e3') }
  assert.equal(await said([opens, { ...quayPress('$add.opened', 'ref:e4'), waitMs: -1 }]), 'steps[1]: waitMs must be an integer from 0 to 30000')
  assert.equal(await said([opens, { ...quayPress('$add.opened', 'ref:e4'), waitMs: 30001 }]), 'steps[1]: waitMs must be an integer from 0 to 30000')
  assert.equal(await said([opens, { ...quayPress('$add.window', 'ref:e4'), waitMs: 500 }]), 'steps[1]: waitMs on a step is the wait for window "$new" or "$opened", which this step does not ask for')
  // The two rules that go by window numbers: the window a held foreground is for, and the click before keys that name no target.
  assert.match(await said([inBerths, quayPress('$w.window', 'ref:e3')], { holdForeground: true }), /^holdForeground holds the window of the first step that names one, and steps\[1\] names "\$w\.window", /)
  assert.match(await said([inBerths, { tool: 'desktop_act', args: { act: 'type', window: '$w.window', text: 'North 4' } }]), /^steps\[1\]: type with no target in "\$w\.window": the click before such keys is held to its effect by window number, /)
  assert.match(await said([inBerths, quayPress('$w.window', 'ref:e3'), { tool: 'desktop_act', args: { act: 'keys', window: 5100, keys: 'return' } }]), /^steps\[2\]: keys with no target after steps\[1\] clicked in "\$w\.window", which may be this window: /)
  assert.deepEqual([helper.calls, helper.sent, rt.session.leases.all()], [[], [], []], 'no step of any of them ran')

  // A batch that names no step is read as it was before there were names: such a text is typed as it is written,
  // and such a window is refused as any text in that place is.
  assert.equal(await said([{ tool: 'desktop_ax', args: { window: '$w.window' } }]), 'steps[0]: window must be a window number')
  // So is a wait on a step: it is the wait for "$new" there and for nothing else, however the window is written.
  assert.equal(await said([quayPress(5100, 'ref:e3'), { ...quayPress('$add.opened', 'ref:e4'), waitMs: 500 }]), 'steps[1]: waitMs on a step is the wait for window "$new" or "$opened", which this step does not ask for')
  const typed = await callTool(rt, 'desktop_batch', { steps: [{ tool: 'desktop_act', args: { act: 'type', window: 5100, target: 'ref:e7', text: '$berth.value' } }] }) as BoundBatch
  assert.deepEqual([typed.ok, quaySent(helper), 'bound' in typed.results[0]!], [true, [['type', 5100, 'e7', '$berth.value']], false])
  await rt.session.close()
})

test('a binding that names nothing when its step runs refuses that step with what there was to choose from, sends nothing, and the batch stops there', async () => {
  const { helper, rt } = await quay()
  const everyWindow = { as: 'w', tool: 'desktop_windows', args: { app: 'Quay Office' } }
  // Two windows are listed where the step meant one.
  const both = await callTool(rt, 'desktop_batch', { steps: [everyWindow, quayPress('$w.window', 'ref:e3'), quayPress(5100, 'ref:e3')] }) as BoundBatch
  assert.deepEqual([both.ok, both.failedAt, both.stopped, both.completed, both.results.length], [false, 1, true, 1, 2])
  assert.deepEqual(both.results[1]!.error, {
    code: 'stale_ref', sent: false,
    message: '"$w.window" names 2 windows where one was expected: 5100 "Berths" 900×600, 5102 "Rates" 480×320. Use the number of the one you mean, or narrow steps[0] until it lists one',
    detail: { binding: '$w.window', from: 0, reason: 'several', matches: 2, candidates: [{ window: 5100, title: 'Berths', width: 900, height: 600 }, { window: 5102, title: 'Rates', width: 480, height: 320 }] },
  })
  // None is listed.
  const none = await callTool(rt, 'desktop_batch', { steps: [{ as: 'w', tool: 'desktop_windows', args: { app: 'Quay Office', titleContains: 'Tides' } }, { tool: 'desktop_ax', args: { window: '$w.window' } }] }) as BoundBatch
  assert.deepEqual([none.failedAt, none.results[1]!.error], [1, { code: 'no_window', message: '"$w.window" names no window: steps[0] listed none', detail: { binding: '$w.window', from: 0, reason: 'none', matches: 0 } }])
  // A search with two matches, and one with none: the press that was to follow is not sent.
  const two = await callTool(rt, 'desktop_batch', { steps: [inBerths, quayFind('s', 'Sailing'), quayPress('$w.window', '$s.ref')] }) as BoundBatch
  assert.deepEqual([two.failedAt, two.results[2]!.window, two.results[2]!.error], [2, 5100, {
    code: 'stale_ref', sent: false, message: '"$s.ref" names 2 elements where one was expected. Use the ref of the one you mean, from the text of steps[1], or narrow that search',
    detail: { binding: '$s.ref', from: 1, reason: 'several', matches: 2, candidates: ['e11 AXButton "Sailing" press', 'e12 AXMenuItem "Sailing" press'] },
  }])
  const no = await callTool(rt, 'desktop_batch', { steps: [inBerths, quayFind('s', 'Tide'), quayPress('$w.window', '$s.ref')] }) as BoundBatch
  assert.deepEqual([no.failedAt, no.results[2]!.error.code, no.results[2]!.error.sent, no.results[2]!.error.message], [2, 'stale_ref', false, '"$s.ref" names no element: steps[1] matched none'])
  // A match with no value, and a ref from another window than the step's.
  const mute = await callTool(rt, 'desktop_batch', { steps: [inBerths, quayFind('b', 'Depart'), { tool: 'desktop_act', args: { act: 'type', window: '$w.window', target: 'ref:e7', text: '$b.value' } }] }) as BoundBatch
  assert.deepEqual([mute.failedAt, mute.results[2]!.error.detail.reason, mute.results[2]!.error.message], [2, 'no_value', '"$b.value" names no value: the match of steps[1], e3 AXButton, says none beside its name'])
  // The read by ref says nothing of the element, or is refused: the step is refused with the read's own code.
  const typeIn = (text: string) => ({ tool: 'desktop_act', args: { act: 'type', window: '$w.window', target: 'ref:e7', text } })
  const bare = await callTool(rt, 'desktop_batch', { steps: [inBerths, quayFind('p', 'Pilot'), typeIn('$p.value')] }) as BoundBatch
  assert.deepEqual([bare.failedAt, bare.results[2]!.error.code, bare.results[2]!.error.detail.reason, bare.results[2]!.error.message],
    [2, 'stale_ref', 'no_value', '"$p.value" names no value: the read of e5, the match of steps[1], says nothing of that element'])
  // A value longer than a bound text may be comes back cut from the read, and is not written in part.
  const long = await callTool(rt, 'desktop_batch', { steps: [inBerths, quayFind('m', 'Manifest'), typeIn('$m.value')] }) as BoundBatch
  assert.deepEqual([long.failedAt, long.results[2]!.error.detail.reason, long.results[2]!.error.message, helper.of('ax_tree').at(-1)!.max_bytes],
    [2, 'value_cut', `"$m.value" names a value of more than ${MAX_BOUND_TEXT_BYTES} bytes, which is not written in part. Read e6 by ref with desktop_ax and send its text`, MAX_BOUND_TEXT_BYTES])
  const absent = await callTool(rt, 'desktop_batch', { steps: [inBerths, quayFind('t', 'Tide'), typeIn('$t.value')] }) as BoundBatch
  assert.deepEqual([absent.failedAt, absent.results[2]!.error.sent, absent.results[2]!.error.message], [2, false, '"$t.value" names no element: steps[1] matched none'])
  const gone = await callTool(rt, 'desktop_batch', { steps: [inBerths, quayFind('g', 'Gangway'), typeIn('$g.value')] }) as BoundBatch
  assert.deepEqual([gone.failedAt, gone.results[2]!.window, gone.results[2]!.error], [2, 5100, {
    code: 'stale_ref', sent: false, message: '"$g.value" was not read: the read of e8, the match of steps[1], was refused: ref e8 names no element of window 5100 now',
    detail: { binding: '$g.value', from: 1, reason: 'unread', ref: 'e8' },
  }])
  const other = await callTool(rt, 'desktop_batch', { steps: [inBerths, quayFind('b', 'Berth'), quayPress(5102, '$b.ref')] }) as BoundBatch
  assert.deepEqual([other.failedAt, other.results[2]!.error.code, other.results[2]!.error.detail.reason, other.results[2]!.error.message],
    [2, 'stale_ref', 'other_window', '"$b.ref" was read in window 5100 (steps[1]) and this step is in window 5102: a ref belongs to the window it was read in'])
  assert.deepEqual(helper.sent, [], 'not one of the acts went out')

  // A batch told to go on runs the steps that ask nothing of the failed one. One that does is refused: a step that
  // failed gives the steps after it nothing, whatever its result holds.
  helper.tree = f => { if (f.exact_name === 'Berth') throw new ScreenRefusal('timeout', 'the read took too long', { retryable: true }); return { window: f.window, generation: 4, truncated: false, text: 'e1 AXWindow "Berths"', refs: 1 } }
  const reads = helper.of('ax_tree').filter(r => r.ref).length
  const on = await callTool(rt, 'desktop_batch', { continueOnError: true, steps: [inBerths, quayFind('b', 'Berth'), quayPress('$w.window', '$b.ref'), { tool: 'desktop_act', args: { act: 'type', window: '$b.window', target: 'ref:e7', text: 'x' } }, typeIn('$b.value'), quayPress('$w.window', 'ref:e3')] }) as BoundBatch
  assert.deepEqual([on.ok, on.failedAt, on.stopped, on.results.map(r => r.ok)], [false, 1, undefined, [true, false, false, false, false, true]])
  // Its value is not read, and the text that names it is never typed as it is written.
  assert.deepEqual([on.results[4]!.error.code, on.results[4]!.error.sent, on.results[4]!.error.message, helper.of('ax_tree').filter(r => r.ref).length], ['stale_ref', false, '"$b.value" names nothing: steps[1], which is named b, did not succeed', reads])
  assert.deepEqual([on.results[2]!.error.code, on.results[2]!.error.sent, on.results[2]!.error.message], ['stale_ref', false, '"$b.ref" names nothing: steps[1], which is named b, did not succeed'])
  assert.deepEqual([on.results[3]!.error.code, on.results[3]!.error.detail], ['no_window', { binding: '$b.window', from: 1, reason: 'failed' }])
  assert.deepEqual(quaySent(helper), [['press', 5100, 'e3', undefined]])
  await rt.session.close()
})

test('"$name.opened" is the new window that stays after the named act, for any named act: a second level works, and its wait is the step\'s', async () => {
  const sheet = { ...QUAY, generation: 7, frame: { x: 60, y: 90, width: 480, height: 320 } }
  const opening = (helper: QuayHelper, after = 15) => {
    helper.act = f => {
      helper.sent.push(f)
      // The first press opens a sheet a little later, and a press in the sheet opens a panel of its own.
      if (f.window === 5100) setTimeout(() => helper.extraWindows.push({ ...sheet, window: 5201, title: 'New berth' }), after)
      if (f.window === 5201) helper.extraWindows.push({ ...sheet, window: 5202, title: 'Pick a quay', frame: { x: 80, y: 120, width: 260, height: 200 } })
      return { method_used: 'auto', effect: 'changed' }
    }
  }
  const add = { as: 'add', ...quayPress(5100, 'ref:e3') }
  const made = async (extra: object = {}) => { const helper = new QuayHelper(); opening(helper); return { helper, rt: await createRuntime({ helper, policyPath: POLICY, caller: 'tester', openSettleMs: 40, ...extra }) } }
  const { helper, rt } = await made()
  const batch = await callTool(rt, 'desktop_batch', { steps: [
    add, { as: 'pick', ...quayPress('$add.opened', 'ref:e4') }, quayPress('$pick.opened', 'ref:e5'),
    // The first one still means the sheet, whatever opened since.
    { tool: 'desktop_ax', args: { window: '$add.opened' } }, { tool: 'desktop_ax', args: { window: '$pick.window' } },
  ] }) as BoundBatch
  assert.deepEqual([batch.ok, batch.completed, batch.results.map(r => r.window)], [true, 5, [undefined, 5201, 5202, 5201, 5201]])
  // The act in each new window is held to the window as it was bound, as an act in "$new" is.
  assert.deepEqual(helper.sent.map(a => [a.window, a.target.ref, a.generation]), [[5100, 'e3', undefined], [5201, 'e4', 7], [5202, 'e5', 7]])
  assert.deepEqual(helper.of('lease_set').map(l => l.window), [5100, 5201, 5202])
  await rt.session.close()

  // The step says how long to wait for the window, as it does for "$new": 40 ms is too short for one that shows after 150.
  const slow = await made()
  opening(slow.helper, 150)
  const short = await callTool(slow.rt, 'desktop_batch', { steps: [add, { ...quayPress('$add.opened', 'ref:e4'), waitMs: 40 }] }) as BoundBatch
  assert.deepEqual([short.failedAt, short.results[1]!.error.code, short.results[1]!.error.sent, short.results[1]!.error.message], [1, 'timeout', false, 'No new window appeared for the owner.'])
  assert.deepEqual(slow.helper.sent.map(a => a.window), [5100])
  await slow.rt.session.close()
  const patient = await made()
  opening(patient.helper, 150)
  const waited = await callTool(patient.rt, 'desktop_batch', { steps: [add, quayPress('$add.opened', 'ref:e4')] }) as BoundBatch
  assert.deepEqual([waited.ok, waited.results[1]!.window], [true, 5201])
  await patient.rt.session.close()

  // A generation the step gives is held against the window as it was bound, as in "$new": another one is refused
  // before the press goes out.
  const pinned = await made()
  const stale = await callTool(pinned.rt, 'desktop_batch', { steps: [add, { tool: 'desktop_act', args: { act: 'press', window: '$add.opened', target: 'ref:e4', generation: 6 } }] }) as BoundBatch
  assert.deepEqual([stale.failedAt, stale.results[1]!.error.code, stale.results[1]!.error.sent, stale.results[1]!.error.message, pinned.helper.sent.map(a => a.window)], [1, 'stale_generation', false, 'Unexpected window generation', [5100]])
  await pinned.rt.session.close()
  // An act on a page takes no generation, and a page would refuse one: what is typed and answered in the window
  // that opened goes over DevTools as it is written, and the helper's press there is still held to the window.
  const paged = await made({ ...noApps, profile: 'unattended' })
  const pressed: unknown[] = [], answers: unknown[] = []
  recordingPage(paged.rt, pressed, 5201)
  // The page fills the window that opens and says so, and the window's tree has its web area: a point of the window is placed in it.
  Object.assign(paged.rt.registry.cdpFor(5201)!, {
    evaluate: async () => [480, 320, 'visible', 'New berth'],
    answerDialog: async (accept: boolean, text?: string) => { answers.push([accept, text]); return { type: 'alert', message: 'Berth taken' } },
  })
  const listed = paged.helper.tree
  paged.helper.tree = f => f.role === 'AXWebArea' ? { window: f.window, generation: 7, truncated: false, text: 'e1 AXWebArea "New berth" @0,0 480×320', refs: 1 } : listed(f)
  const onPage = await callTool(paged.rt, 'desktop_batch', { steps: [
    add, { tool: 'desktop_act', args: { window: '$add.opened', act: 'click', method: 'cdp', target: 'point:40,50' } },
    { tool: 'desktop_act', args: { window: '$add.opened', act: 'dialog', name: 'accept' } }, quayPress('$add.opened', 'ref:e4'),
  ] }) as BoundBatch
  assert.deepEqual([onPage.results.map(r => r.error?.message), onPage.ok, answers], [[undefined, undefined, undefined, undefined], true, [[true, undefined]]])
  assert.deepEqual(pressed.filter(([method, params]: any) => method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed').map(([, params]: any) => [params.x, params.y]), [[40, 50]])
  assert.deepEqual(paged.helper.sent.map(a => [a.window, a.generation]), [[5100, undefined], [5201, 7]])
  await paged.rt.session.close()

  // A named act is watched for a new window only where a later step asks for the one it opened. Named for its own
  // window alone, it asks nothing more of the desktop than the same act with no name.
  const asked = async (press: object, window: unknown) => {
    const run = await made()
    const result = await callTool(run.rt, 'desktop_batch', { steps: [press, { tool: 'desktop_ax', args: { window } }] }) as BoundBatch
    await run.rt.session.close()
    return [result.ok, run.helper.calls.map(c => c.op)]
  }
  const unnamed = await asked(quayPress(5100, 'ref:e3'), 5100)
  assert.deepEqual([await asked(add, '$add.window'), unnamed[0]], [unnamed, true])

  // A named act that the batch watches for "$new" too is watched once: both are the one window, and the trail of
  // what was decided is the trail of the same batch written with "$new" alone.
  const trail = async (window: string) => {
    const auditPath = join(scratch, `bound-opened-${window.replace(/\W/g, '')}.jsonl`)
    const run = await made({ auditPath })
    const result = await callTool(run.rt, 'desktop_batch', { steps: [add, { tool: 'desktop_ax', args: { window: '$new' } }, quayPress(window, 'ref:e4')] }) as BoundBatch
    await run.rt.session.close()
    return { windows: result.results.map(r => r.window), lines: readFileSync(auditPath, 'utf8').trim().split('\n').map(line => { const { event, actionClass, bundle, effect, window } = JSON.parse(line); return [event, actionClass, bundle, effect, window] }) }
  }
  const named = await trail('$add.opened'), plain = await trail('$new')
  assert.deepEqual(named.windows, [undefined, 5201, 5201])
  assert.deepEqual(named, plain)

  // An act that failed opened nothing that a later step may have: with the batch told to go on, the step that asks is refused.
  const failing = await made()
  failing.helper.act = () => { throw new ScreenRefusal('needs_foreground', 'the window is covered', { retryable: true }) }
  const lost = await callTool(failing.rt, 'desktop_batch', { continueOnError: true, steps: [add, quayPress('$add.opened', 'ref:e4')] }) as BoundBatch
  assert.deepEqual([lost.results.map(r => r.ok), lost.results[1]!.error.code, lost.results[1]!.error.sent, lost.results[1]!.error.message], [[false, false], 'no_window', false, '"$add.opened" names nothing: steps[0], which is named add, did not succeed'])
  await failing.rt.session.close()
})

test('each bound step of a batch is authorised when it runs, as the same call with its window and target written out is', async () => {
  const steps = (window: unknown, target: unknown) => [inBerths, quayFind('berth', 'Berth', window), quayPress(window, target), { tool: 'desktop_ax', args: { window } }]
  // A profile that may only look: the reads run, and the press in the bound window is refused in the words of the one with a number.
  const { helper, rt } = await quay({ profile: 'readonly' })
  const bound = await callTool(rt, 'desktop_batch', { steps: steps('$w.window', '$berth.ref'), continueOnError: true }) as BoundBatch
  const written = await callTool(rt, 'desktop_batch', { steps: steps(5100, 'ref:e7'), continueOnError: true }) as BoundBatch
  assert.deepEqual(bound.results.map(r => r.ok), [true, true, false, true])
  assert.deepEqual([bound.results[2]!.error.code, bound.results[2]!.error.sent], ['policy_denied', false])
  assert.deepEqual(bound.results[2]!.error, written.results[2]!.error)
  assert.deepEqual([helper.sent, helper.of('lease_set')], [[], []])
  await rt.session.close()

  // An app the policy lets a caller look at and no more: its window is found and read, and the act there is refused.
  const looking = await quay()
  const notes = await callTool(looking.rt, 'desktop_batch', { steps: [{ as: 'n', tool: 'desktop_windows', args: { app: 'Notes' } }, { tool: 'desktop_ax', args: { window: '$n.window' } }, quayPress('$n.window', 'ref:e3')] }) as BoundBatch
  assert.deepEqual([notes.results.map(r => [r.ok, r.window]), notes.results[2]!.error.code, notes.results[2]!.error.sent, looking.helper.sent], [[[true, undefined], [true, 12], [false, 12]], 'look_only', false, []])
  // An app the policy hides is not listed, so a binding to its window names nothing and nothing of it is read.
  looking.helper.extraWindows.push({ window: 5300, bundle: 'com.1password.1password', app: '1Password', title: 'Vault', frame: { x: 0, y: 0, width: 400, height: 300 }, onscreen: true })
  const hidden = await callTool(looking.rt, 'desktop_batch', { steps: [{ as: 'v', tool: 'desktop_windows', args: { app: '1Password' } }, { tool: 'desktop_ax', args: { window: '$v.window' } }] }) as BoundBatch
  assert.deepEqual([hidden.failedAt, hidden.results[1]!.error.code, looking.helper.of('ax_tree').filter(r => r.window === 5300)], [1, 'no_window', []])
  await looking.rt.session.close()

  // What is decided and recorded for a batch with bindings is what is for the same batch with the numbers written out.
  const trail = async (window: unknown, target: unknown, name: string) => {
    const auditPath = join(scratch, `bound-${name}.jsonl`)
    const run = await quay({ auditPath })
    const result = await callTool(run.rt, 'desktop_batch', { steps: steps(window, target) }) as BoundBatch
    assert.equal(result.ok, true)
    await run.rt.session.close()
    return readFileSync(auditPath, 'utf8').trim().split('\n').map(line => { const { event, actionClass, bundle, effect, window } = JSON.parse(line); return [event, actionClass, bundle, effect, window] })
  }
  const lines = await trail('$w.window', '$berth.ref', 'names')
  assert.deepEqual(lines, await trail(5100, 'ref:e7', 'numbers'))
  assert.ok(lines.length >= 4, `a line or more for each step: ${JSON.stringify(lines)}`)

  // A bound value is one read more, the one a caller makes for it: the match by its ref. It is decided and recorded
  // as that read is, written out as a step of its own.
  const valued = async (name: string, ...rest: object[]) => {
    const auditPath = join(scratch, `bound-value-${name}.jsonl`)
    const run = await quay({ auditPath })
    const result = await callTool(run.rt, 'desktop_batch', { steps: [inBerths, quayFind('berth', 'Berth', 5100), ...rest] }) as BoundBatch
    assert.equal(result.ok, true)
    await run.rt.session.close()
    return { sent: quaySent(run.helper), lines: readFileSync(auditPath, 'utf8').trim().split('\n').map(line => { const { event, actionClass, bundle, effect, window } = JSON.parse(line); return [event, actionClass, bundle, effect, window] }) }
  }
  const typeBerth = (text: string) => ({ tool: 'desktop_act', args: { act: 'type', window: 5100, target: 'ref:e3', text } })
  const byName = await valued('names', typeBerth('$berth.value'))
  const byHand = await valued('numbers', { tool: 'desktop_ax', args: { window: 5100, ref: 'e7', maxBytes: MAX_BOUND_TEXT_BYTES, fresh: true } }, typeBerth('North 4'))
  assert.deepEqual([byName.sent, byName.lines], [byHand.sent, byHand.lines])
  assert.deepEqual(byName.sent, [['type', 5100, 'e3', 'North 4']])
  // A caller that may only look reads the value and is refused the act that was to write it.
  const reader = await quay({ profile: 'readonly' })
  const kept = await callTool(reader.rt, 'desktop_batch', { steps: [inBerths, quayFind('berth', 'Berth', 5100), typeBerth('$berth.value')] }) as BoundBatch
  assert.deepEqual([kept.failedAt, kept.results[2]!.error.code, kept.results[2]!.error.sent, kept.results[2]!.bound, reader.helper.sent], [2, 'policy_denied', false, { text: 'North 4' }, []])
  await reader.rt.session.close()
})

test('the stops of a batch stand where steps are named: the click before keys that name no target, and the window a held foreground is for', async () => {
  const { helper, rt } = await quay()
  // A click by a bound ref in a window given by number, then text that names no target: the click is held to its
  // effect as a click by a written ref is, and one that changed nothing stops the batch before the text.
  helper.act = f => { helper.sent.push(f); return { method_used: 'auto', effect: f.act === 'click' ? 'no_effect' : 'changed' } }
  const steps = (target: unknown) => [inBerths, quayFind('berth', 'Berth', 5100), { tool: 'desktop_act', args: { act: 'click', window: 5100, target } }, { tool: 'desktop_act', args: { act: 'type', window: 5100, text: 'North 4' } }]
  const bound = await callTool(rt, 'desktop_batch', { steps: steps('$berth.ref') }) as BoundBatch
  const written = await callTool(rt, 'desktop_batch', { steps: steps('ref:e7') }) as BoundBatch
  assert.deepEqual([bound.failedAt, bound.stopped, bound.results[2]!.error.code, bound.results[2]!.error.detail.reason], [2, true, 'no_effect', 'click_unseen'])
  assert.deepEqual(bound.results[2]!.error, written.results[2]!.error)
  assert.deepEqual(quaySent(helper), [['click', 5100, 'e7', undefined], ['click', 5100, 'e7', undefined]], 'the text was held back both times')

  // Under a held foreground the window is the first one a step names, by number. Text with a target in a bound
  // window that turns out to be that window goes there in front, as it does when the number is written.
  helper.sent = []
  helper.act = f => { helper.sent.push(f); return { method_used: f.method ?? 'auto', effect: 'changed' } }
  const type = (window: unknown) => ({ tool: 'desktop_act', args: { act: 'type', window, target: 'ref:e7', text: 'North 4' } })
  const held = await callTool(rt, 'desktop_batch', { holdForeground: true, steps: [{ tool: 'desktop_ax', args: { window: 5100 } }, inBerths, type('$w.window'), type(5100), { as: 'r', tool: 'desktop_ax', args: { window: 5102 } }, type('$r.window')] }) as BoundBatch
  // The first act is the hold's own, which brings the window forward before step one.
  assert.deepEqual([held.ok, helper.sent.map(a => [a.act, a.window, a.method])], [true, [['focus', 5100, 'foreground'], ['type', 5100, 'foreground'], ['type', 5100, 'foreground'], ['type', 5102, undefined]]])
  await rt.session.close()
})

test('a query read in "$new" waits for its match with what is left of waitMs after the window showed, not after it was bound', async () => {
  const helper = new ScriptedHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY, openSettleMs: 300 })
  let acted = 0
  helper.act = f => {
    if (f.window === 11) {
      acted = Date.now()
      setTimeout(() => helper.extraWindows.push({ window: 22, bundle: 'com.apple.Mail', app: 'Mail', title: 'Late', generation: 7 }), 100)
    }
    return { effect: 'changed' }
  }
  // The line the read waits for is in the new window 450 ms after the act, inside the 500 the caller gave it. The
  // window is watched for 300 ms before it is bound, which is the batch's time and not the match's.
  helper.tree = f => f.window === 22 && Date.now() - acted >= 450
    ? { text: 'e9 AXStaticText "Next sailing 14:20"', refs: 1, generation: 7 } : { text: '', refs: 0, generation: f.window === 22 ? 7 : 1 }
  const batch = await callTool(rt, 'desktop_batch', { steps: [
    { tool: 'desktop_intent', args: { window: 11, verb: 'click', target: 'point:10,20' } },
    { tool: 'desktop_ax', args: { window: '$new', query: 'Next sailing', waitMs: 500 } },
  ] }) as any
  assert.deepEqual([batch.ok, batch.results[1].window, batch.results[1].result?.refs, batch.results[1].error], [true, 22, 1, undefined])
  // The time before the window showed is still charged to the wait: a window that comes 250 ms into the 500 leaves
  // a match about 250, not another 500.
  helper.extraWindows = []
  helper.act = f => {
    if (f.window === 11) setTimeout(() => helper.extraWindows.push({ window: 23, bundle: 'com.apple.Mail', app: 'Mail', title: 'Later', generation: 7 }), 250)
    return { effect: 'changed' }
  }
  helper.tree = f => ({ text: '', refs: 0, generation: f.window === 23 ? 7 : 1 })
  const late = await callTool(rt, 'desktop_batch', { steps: [
    { tool: 'desktop_intent', args: { window: 11, verb: 'click', target: 'point:10,20' } },
    { tool: 'desktop_ax', args: { window: '$new', query: 'Next sailing', waitMs: 500 } },
  ] }) as any
  const timeout = late.results[1].error
  assert.deepEqual([late.failedAt, timeout.code, timeout.detail.window], [1, 'timeout', 23])
  assert.ok(timeout.detail.waitedMs < 400, `the match was waited for ${timeout.detail.waitedMs} ms after a window that took 250 of the 500 to show`)
  await rt.session.close()
})

test('CLI health prints the running helper build and version from hello', async t => {
  const helper = new MemoryHelper()
  t.mock.method(OffHelperPort.prototype, 'request', helper.request.bind(helper))
  const health = await run(...OFF, 'health')
  assert.equal(health.code, 0)
  assert.deepEqual(health.json.backends.ax.detail, { helperVersion: '1.0.0', buildVersion: 'a123def' })
})

const modelCrop = { x: 40, y: 30, w: 720, h: 540 }
const roiView = {
  windowFrame: { x: 0, y: 0, width: 800, height: 600 },
  requestedRoi: { x: 100, y: 40, width: 300, height: 200 },
  effectiveRoi: { x: 100, y: 40, width: 300, height: 200 },
  surfaceSize: { width: 800, height: 600 }, capture: modelCrop,
  contentInJpeg: { x: 0, y: 0, width: 720, height: 540 },
  padded: false,
  endJpeg: { x: 360, y: 270 },
  streamSize: { width: 720, height: 540 }, jpegSize: { width: 720, height: 540 },
  fullStreamSize: { width: 1280, height: 960 }, fullStreamSizeEstimated: true,
  magnification: (800 / 300) / (1280 / 800),
}

test('CLI vla and intent return the full negotiated ROI view and trace, rejecting malformed regions as usage errors', async t => {
  const helper = new MemoryHelper()
  helper.allowEvents = true
  t.mock.method(OffHelperPort.prototype, 'request', helper.request.bind(helper))
  const { vla } = pointerModel({ capture: modelCrop })
  t.mock.method(VlaBackend.prototype, 'health', vla.health.bind(vla))
  const runs = t.mock.method(VlaBackend.prototype, 'runSequence', vla.runSequence.bind(vla))
  const roi = { x: 100, y: 40, width: 300, height: 200 }
  const help = (await run('help')).out
  for (const flag of ['--roi', '--trace', '--no-progress-ms', '--no-progress-calls']) assert.ok(help.includes(flag))
  for (const command of [['vla', '--instruction', 'Click Save'], ['intent', 'click', '--target', 'Save', '--strategy', 'vla']]) {
    const args = [...OFF, ...command, '--window', '11', '--vla-url', 'ws://127.0.0.1:9/ws']
    const result = await run(...args, '--trace', '--roi', command[0] === 'vla' ? '100,40,300,200' : JSON.stringify(roi),
      '--no-progress-ms', '1500', '--no-progress-calls', '8')
    assert.equal(result.code, 0, result.err + result.out)
    const runResult = result.json.results?.[0] ?? result.json.detail.vla[0]
    assert.deepEqual(runResult.view, roiView)
    assert.deepEqual(runResult.endWindow, { x: 250, y: 140 })
    assert.ok(runResult.trace.length > 0)
    assert.equal(runResult.trace.length, runResult.telemetry.observationsSent)
    assert.deepEqual(runs.mock.calls.at(-1)!.arguments[2]?.noProgress, { windowMs: 1500, minCalls: 8 })
    const invalidCalls = await run(...args, '--no-progress-calls', '1')
    assert.equal(invalidCalls.code, 2)
    assert.match(invalidCalls.err, /--no-progress-calls/)
    for (const bad of ['1,2,3', '0,0,0,3', '-1,0,2,3', '{"x":1}', '{bad']) {
      const invalid = await run(...args, '--roi', bad)
      assert.equal(invalid.code, 2, bad)
      assert.match(invalid.err, /--roi/)
    }
  }
  assert.deepEqual(helper.of('stream_start').map(f => f.roi), [roi, roi])
})

test('MCP returns the full negotiated ROI view and trace for both Dexter tools individually and in batches', async () => {
  const { helper, rt } = await runtime()
  helper.allowEvents = true
  rt.registry.vla = pointerModel({ capture: modelCrop }).vla
  const server = new McpServer(rt)
  const rpc = async (method: string, params?: object) => (await server.handle({ jsonrpc: '2.0', id: 1, method, params }))!.result as any
  const call = (name: string, args: object) => rpc('tools/call', { name, arguments: args })
  const { tools } = await rpc('tools/list')
  const roi = { x: 100, y: 40, width: 300, height: 200 }
  const steps = [
    { tool: 'desktop_vla', args: { window: 11, instruction: 'Click Save', roi, trace: true } },
    { tool: 'desktop_intent', args: { window: 11, verb: 'click', target: 'Save', strategy: 'vla', roi: '100,40,300,200', trace: true } },
  ]
  const check = (result: any) => {
    const run = result.results?.[0] ?? result.detail.vla[0]
    assert.deepEqual(run.view, roiView)
    assert.deepEqual(run.endWindow, { x: 250, y: 140 })
    assert.ok(run.trace.length > 0)
    assert.equal(run.trace.length, run.telemetry.observationsSent)
  }
  for (const { tool, args } of steps) {
    const props = tools.find((t: { name: string }) => t.name === tool).inputSchema.properties
    assert.match(props.roi.description, /magnify.*Dexter.*x, y, width, height.*window points/i)
    // The list names the object. The string is in the description, and the second step sends one.
    assert.deepEqual([props.roi.type, props.roi.required], ['object', ['x', 'y', 'width', 'height']])
    assert.equal(props.trace.type, 'boolean')
    assert.equal(props.noProgress.properties.minCalls.minimum, 2)
    const reply = await call(tool, args)
    assert.equal(reply.isError, false)
    check(reply.structuredContent)
    check(JSON.parse(reply.content[0].text))
    for (const bad of [{ roi: '1,2,,4' }, { roi: { ...roi, height: 0 } }, { trace: 'false' }, { noProgress: { minCalls: 1 } }]) {
      const invalid = await call(tool, { ...args, ...bad })
      assert.deepEqual([invalid.isError, invalid.structuredContent.error.code], [true, 'bad_request'])
    }
  }
  const batch = await call('desktop_batch', { steps, compact: true })
  assert.equal(batch.isError, false)
  for (const entry of batch.structuredContent.results) check(entry.result)
  assert.deepEqual(helper.of('stream_start').map(f => f.roi), [roi, roi, roi, roi])
  await rt.session.close()
})

test('MCP foreground model summaries and runs report null when no focus was taken', async () => {
  const { rt } = await runtime()
  rt.registry.vla = pointerModel({ status: 'impossible' }).vla
  const server = new McpServer(rt)
  for (const [name, args] of [
    ['desktop_vla', { window: 11, instruction: 'Drag', foreground: true }],
    ['desktop_intent', { window: 11, verb: 'drag', from: 'A', to: 'B', strategy: 'vla' }],
  ] as const) {
    const reply = await server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
    const { isError, structuredContent } = reply!.result as any
    assert.equal(isError, true)
    const summary = name === 'desktop_vla' ? structuredContent : structuredContent.error.detail
    const [run] = summary.results ?? summary.vla
    assert.deepEqual([run.outcome, run.tookFocus, run.focusRestored], ['status:impossible', false, null])
    assert.deepEqual([summary.tookFocus, summary.focusRestored], [false, null])
  }
  await rt.session.close()
})

test('window CLI and MCP use a background window lease and surface adjusted readback', async () => {
  const { helper, rt } = await runtime()
  const original = helper.request.bind(helper)
  const before = { x: 5, y: 50, width: 700, height: 360 }
  const requested = { ...before, x: -3004, width: 500 }
  let after = requested
  helper.request = async (op, f) => {
    const reply = await original(op, f)
    return op === 'window_frame' ? { window: 11, before, requested, after, moved: true, resized: true, matched: after === requested, effect: 'changed' } : reply
  }
  const call = toolCall(['window', '11'], { x: '-3004', width: '500', display: '42' })
  assert.deepEqual(call, { name: 'desktop_window', args: { window: 11, x: -3004, width: 500, display: 42 } })
  assert.equal(toolCall(['window', '11'], { display: 'secondary' }).args.display, 'secondary')
  assert.match((await run('help')).out, /window <id>.*--display/)
  assert.ok(TOOLS.find(t => t.name === call.name)?.inputSchema.properties.display)
  const server = new McpServer(rt)
  for (const adjusted of [false, true]) {
    if (adjusted) after = { ...requested, width: 550 }
    const reply = await server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: call.name, arguments: call.args } })
    const { isError, structuredContent } = reply!.result as any
    assert.equal(isError, adjusted)
    assert.deepEqual(structuredContent, { window: 11, ok: !adjusted, before, after, requested, moved: true, resized: true, effect: 'changed' })
  }
  assert.equal(helper.of('windows').filter(w => !w.on_screen_only).length, 2, 'the frame cache was invalidated')
  assert.equal(helper.of('windows').filter(w => w.on_screen_only).length, 1, 'the frame that came back adjusted looked once for what is in the way')
  const [lease] = helper.of('lease_set')
  assert.equal(helper.of('lease_set').length, 1)
  assert.equal(lease!.window, 11)
  assert.equal(helper.of('window_frame')[0]!.lease, lease!.lease)
  assert.equal(helper.of('act').length, 0)
  await rt.session.close()
})

test('a window another client holds is busy over MCP, in a batch and from the command line, naming the holder and when its hold lapses', async () => {
  // What the helper answers on its socket while another client (a second MCP server, another command line) holds window 11.
  const taken = { ok: false, error: 'not_leased', detail: 'window 11 is held by "Agent Z" through another client. The hold lapses in 42 s unless it is renewed', retryable: true, held_by: 'agent-z', held_by_name: 'Agent Z', expires_in_ms: 42_000 }
  const busy = { code: 'busy', message: taken.detail, retryable: true, detail: { reason: 'other_client', holder: 'Agent Z', holderId: 'agent-z', expiresInMs: 42_000 } }
  // An act says of its refusal that no input went out, between retryable and detail.
  const unsent = { code: busy.code, message: busy.message, retryable: true, sent: false, detail: busy.detail }
  const { helper, rt } = await runtime()
  const request = helper.request.bind(helper)
  helper.request = async (op, fields = {}) => {
    if (op === 'lease_set' && fields.window === 11) { helper.calls.push({ op, fields }); throw refusalFromHelper(taken) }
    return request(op, fields)
  }
  const server = new McpServer(rt)
  const type = { act: 'type', window: 11, text: 'hello' }
  for (const [name, args] of [['desktop_act', type], ['desktop_lease', { action: 'hold', window: 11 }], ['desktop_window', { window: 11, x: 5 }]] as const) {
    const reply = await server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
    const error = name === 'desktop_act' ? unsent : busy
    assert.deepEqual(reply!.result, { content: [{ type: 'text', text: JSON.stringify({ error }) }], structuredContent: { error }, isError: true }, name)
  }
  const intent = await callTool(rt, 'desktop_intent', { verb: 'click', window: 11, target: 'Save' }) as { ok: boolean; error: unknown }
  assert.deepEqual([intent.ok, intent.error, toolFailed('desktop_intent', intent)], [false, busy, true])
  // A batch stops at the step that met the other client, and says why.
  const batch = await callTool(rt, 'desktop_batch', { steps: [{ tool: 'desktop_act', args: type }, { tool: 'desktop_act', args: type }] }) as { failedAt: number; results: { ok: boolean; error: unknown }[] }
  assert.deepEqual([batch.failedAt, batch.results.map(r => [r.ok, r.error]), toolFailed('desktop_batch', batch)], [0, [[false, unsent]], true])
  const call = toolCall(['act', 'type'], { window: '11', text: 'hello' })
  await assert.rejects(callTool(rt, call.name, call.args), (e: unknown) => e instanceof ScreenRefusal && e.code === 'busy' && e.detail?.holder === 'Agent Z')
  assert.deepEqual([helper.of('act'), helper.of('window_frame'), await callTool(rt, 'desktop_lease')], [[], [], { leases: [] }], 'nothing was sent and no lease is claimed here')
  await rt.session.close()

  // The same answer over a real socket to a one-shot command line: it prints the refusal and exits 1.
  const path = join(tmpdir(), `cs-held-${process.pid}.sock`)
  const sent: string[] = []
  const listener = createSocketServer(socket => {
    let buffer = ''
    socket.setEncoding('utf8').on('data', chunk => {
      buffer += chunk
      for (let nl = buffer.indexOf('\n'); nl >= 0; nl = buffer.indexOf('\n')) {
        const { id, op, ...fields } = JSON.parse(buffer.slice(0, nl)) as { id: number; op: string; window?: number }
        buffer = buffer.slice(nl + 1)
        sent.push(op)
        void new MemoryHelper().request(op, fields).then(reply => socket.write(JSON.stringify(op === 'lease_set' && fields.window === 11 ? { id, ...taken } : { id, ok: true, ...reply }) + '\n'))
      }
    })
  })
  await new Promise<void>(resolve => listener.listen(path, resolve))
  try {
    const oneShot = await run('--socket', path, '--policy', POLICY, '--caller', 'agent-b', '--compact', 'act', 'type', '--window', '11', '--text', 'hello')
    assert.deepEqual([oneShot.code, oneShot.json], [1, { error: unsent }])
    assert.deepEqual([sent.includes('lease_set'), sent.includes('act')], [true, false])
  } finally { await new Promise(resolve => listener.close(resolve)) }
})

test('desktop_lease hold is refused for a caller that policy lets do nothing in the window, over MCP, in a batch and from the command line', async () => {
  const { helper, rt } = await runtime({ profile: 'readonly' })
  const denied = { code: 'policy_denied', message: 'the default profile (readonly) denies act.background. A window is held only by a caller that can act in it', detail: { profile: 'readonly', matchedRule: 'profile:readonly:act.background' } }
  const hold = { action: 'hold', window: 11 }
  const reply = await new McpServer(rt).handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'desktop_lease', arguments: hold } })
  assert.deepEqual(reply!.result, { content: [{ type: 'text', text: JSON.stringify({ error: denied }) }], structuredContent: { error: denied }, isError: true })
  const batch = await callTool(rt, 'desktop_batch', { steps: [{ tool: 'desktop_lease', args: hold }, { tool: 'desktop_ax', args: { window: 11 } }] }) as { failedAt: number; results: { ok: boolean; error: unknown }[] }
  assert.deepEqual([batch.failedAt, batch.results.map(r => [r.ok, r.error])], [0, [[false, denied]]])
  const call = toolCall(['lease', 'hold'], { window: '11' })
  await assert.rejects(callTool(rt, call.name, call.args), refusedAs('policy_denied'))
  // The helper heard of no lease, so no other client is kept out, and there is nothing to list or release.
  assert.deepEqual([helper.of('lease_set'), await callTool(rt, 'desktop_lease')], [[], { leases: [] }])
  await assert.rejects(callTool(rt, 'desktop_lease', { action: 'release', window: 11 }), refusedAs('not_held'))
  await rt.session.close()

  // A caller that may act in the window holds it as before.
  const acting = await runtime()
  const held = await callTool(acting.rt, 'desktop_lease', hold) as { held: boolean; key: number }
  assert.deepEqual([held.held, held.key, acting.helper.of('lease_set').map(l => l.window)], [true, 11, [11]])
  await acting.rt.session.close()
})

test('desktop_lease release with no window gives back everything the caller holds, says how many that was and takes its cursor down, as a tool, over MCP, in a batch and from the command line', async () => {
  const helper = new ScriptedHelper()
  helper.extraWindows = [{ window: 21, bundle: 'com.example.Timetable', app: 'Timetable', title: 'Sailings', frame: { x: 40, y: 40, width: 640, height: 480 }, onscreen: true }]
  // The helper says what became of focus when a lease on the foreground is given back.
  const scripted = helper.request.bind(helper)
  helper.request = async (op, fields) => {
    const reply = await scripted(op, fields)
    return op === 'lease_clear' && helper.of('lease_set').some(l => l.lease === fields?.lease && l.foreground) ? { ...reply, focus_restored: true } : reply
  }
  const rt = await createRuntime({ helper, policyPath: POLICY, caller: 'tester' })
  const downs = (): unknown[] => helper.of('cursor').map(c => [c.agent, c.visible])
  const hold = (window: number) => callTool(rt, 'desktop_lease', { action: 'hold', window })
  // Where a caller reads of it: the tool's description, and the command line's help.
  assert.match(TOOLS.find(t => t.name === 'desktop_lease')!.description, /A release with no window gives back everything this caller holds, answers released with how many that was, and takes its cursor off the screen at once/)
  assert.ok((await run('help')).out.includes('release with no --window gives back everything the caller holds'))
  assert.deepEqual(toolCall(['lease', 'release'], {}).args, { action: 'release' })

  // One window by name answers as it did, and its cursor is left to the helper, which keeps it up for a while.
  await hold(11)
  await hold(21)
  assert.deepEqual([await callTool(rt, 'desktop_lease', { action: 'release', window: 21 }), downs()], [{ released: true, key: 21 }, []])
  // No window: everything, with the count, and then the cursor is taken down by the caller's id.
  await hold(21)
  const reply = await new McpServer(rt).handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'desktop_lease', arguments: { action: 'release' } } })
  assert.deepEqual([(reply!.result as any).isError, (reply!.result as any).structuredContent], [false, { released: 2 }])
  assert.deepEqual([await callTool(rt, 'desktop_lease'), helper.of('lease_clear').length, downs()], [{ leases: [] }, 3, [['tester', false]]])
  // With nothing held it answers none, where a window that is not held is refused by name.
  assert.deepEqual(await callTool(rt, 'desktop_lease', { action: 'release', window: null }), { released: 0 })
  await assert.rejects(callTool(rt, 'desktop_lease', { action: 'release', window: 11 }), refusedAs('not_held'))

  // In a batch it is a step like any other. The foreground that an earlier step took is one of the things given
  // back: the step says what became of focus, and the batch does not say it a second time as it ends.
  const press = { tool: 'desktop_act', args: { act: 'press', window: 11, target: 'ref:e3' } }
  const done = { tool: 'desktop_lease', args: { action: 'release' } }
  const batch = await callTool(rt, 'desktop_batch', { steps: [press, { tool: 'desktop_act', args: { act: 'focus', window: 11, method: 'foreground' } }, done] }) as Record<string, any>
  assert.deepEqual([batch.ok, batch.results[2].result, batch.focusRestored, downs().length], [true, { released: 2, focusRestored: true }, undefined, 3])
  // A batch that holds the foreground for its target keeps both to its end: the step is refused before the first.
  const acts = helper.of('act').length
  await assert.rejects(callTool(rt, 'desktop_batch', { holdForeground: true, steps: [press, done] }), (e: unknown) => e instanceof ScreenRefusal && e.code === 'bad_request' && /Cannot release the held foreground or target window during the batch/.test(e.message))
  assert.equal(helper.of('act').length, acts)
  await rt.session.close()

  // A command line that runs once holds nothing when it ends, so it has nothing to give back and asks no helper.
  const once = await run(...OFF, 'lease', 'release', '--compact')
  assert.deepEqual([once.code, once.json], [0, { released: 0 }])
})

test('window policy refusals do not claim a lease', async () => {
  const { helper, rt } = await runtime()
  for (const args of [{}, { x: false }, { height: 0 }, { display: 'nearby' }, { display: -1 }, { window: -1, x: 5 }]) {
    await assert.rejects(callTool(rt, 'desktop_window', { window: 11, ...args }), refusedAs('bad_request'))
  }
  await assert.rejects(callTool(rt, 'desktop_window', { window: 12, y: 10 }), refusedAs('look_only'))
  assert.deepEqual(helper.of('lease_set'), [])
  assert.deepEqual(helper.of('window_frame'), [])
  await rt.session.close()
})

/**
 * A helper whose extra windows can be closed, minimized and restored: window_info and window_manage answer from
 * the list as the real ones do, and a minimized window refuses reads and input. `manage` answers a window_manage
 * instead when a test wants an app that does something else.
 */
class WindowHelper extends MemoryHelper {
  manage?: (fields: Record<string, any>) => HelperReply | undefined
  override async request(op: string, fields: Record<string, unknown> = {}): Promise<HelperReply> {
    const f = fields as Record<string, any>
    const at = this.extraWindows.findIndex(w => w.window === (f.window ?? f.target?.window))
    const found = this.extraWindows[at]
    if (found?.minimized && ['ax_tree', 'act', 'capture', 'window_frame'].includes(op)) {
      this.calls.push({ op, fields })
      throw new ScreenRefusal('minimized', `window ${found.window} is minimized; restore it first`)
    }
    if (op === 'window_frame' && found) {
      this.calls.push({ op, fields })
      const before = found.frame as Record<string, number>, after = { ...before, x: f.x ?? before.x }
      return { window: f.window, before, after, requested: after, moved: after.x !== before.x, resized: false, matched: true, effect: after.x !== before.x ? 'changed' : 'no_effect' }
    }
    // A window that is not one of the extras is left to the list, as with a helper that has no window_info.
    if ((op !== 'window_info' && op !== 'window_manage') || (!found && op === 'window_info' && f.window < 20)) return super.request(op, fields)
    this.calls.push({ op, fields })
    if (!found) throw new ScreenRefusal('no_window', `window ${f.window} is gone`)
    if (op === 'window_info') return { window: found }
    const scripted = this.manage?.(f)
    if (scripted) return scripted
    if (f.action === 'close') this.extraWindows.splice(at, 1)
    else found.minimized = f.action === 'minimize'
    return { window: f.window, action: f.action, closed: f.action === 'close', minimized: f.action === 'minimize' }
  }
}
const sailings = (window = 31) => ({ window, pid: 7, bundle: 'com.example.timetable', app: 'Timetable', title: 'Sailings', frame: { x: 40, y: 60, width: 640, height: 480 }, onscreen: true })

test('window --action minimizes, restores and closes from the command line and over MCP, and a frame is still a frame', async t => {
  assert.deepEqual(toolCall(['window', '31'], { action: 'close' }), { name: 'desktop_window', args: { window: 31, action: 'close' } })
  assert.match((await run('help')).out, /window <id> --action close\|minimize\|restore/)
  const schema = TOOLS.find(t => t.name === 'desktop_window')!.inputSchema.properties as Record<string, { enum?: string[] }>
  assert.deepEqual(schema.action!.enum, ['close', 'minimize', 'restore'])

  const helper = new WindowHelper()
  helper.extraWindows = [sailings()]
  const rt = await createRuntime({ helper, policyPath: POLICY, caller: 'tester' })
  const server = new McpServer(rt)
  const call = async (name: string, args: object) => (await server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }))!.result as any
  const minimized = await call('desktop_window', { window: 31, action: 'minimize' })
  assert.deepEqual([minimized.isError, minimized.structuredContent], [false, { window: 31, ok: true, action: 'minimize', closed: false, minimized: true, effect: 'changed' }])
  assert.deepEqual(JSON.parse(minimized.content[0].text), minimized.structuredContent)
  const [lease] = helper.of('lease_set')
  assert.deepEqual([helper.of('lease_set').length, lease!.window, lease!.foreground, helper.of('window_manage')[0]!.lease], [1, 31, undefined, lease!.lease])
  const listed = await callTool(rt, 'desktop_windows', { app: 'Timetable' }) as { windows: { window: number; minimized?: boolean }[] }
  assert.deepEqual(listed.windows.map(w => [w.window, w.minimized]), [[31, true]])
  assert.deepEqual((await call('desktop_window', { window: 31, action: 'minimize' })).structuredContent.effect, 'no_effect')

  // A minimized window refuses every read and act, and the refusal names the call that restores it.
  const named = /^window 31 is minimized; restore it first\. Call desktop_window with action "restore" \(CLI: window 31 --action restore\), then retry\.$/
  for (const [name, args] of [['desktop_ax', { window: 31 }], ['desktop_look', { window: 31 }], ['desktop_act', { act: 'press', window: 31, target: 'ref:e3' }], ['desktop_window', { window: 31, x: 80 }]] as const) {
    const refused = await call(name, args)
    assert.deepEqual([refused.isError, refused.structuredContent.error.code], [true, 'minimized'], name)
    assert.match(refused.structuredContent.error.message, named, name)
  }
  const intent = await callTool(rt, 'desktop_intent', { verb: 'click', window: 31, target: 'Save' }) as { ok: boolean; error: { code: string; message: string } }
  assert.deepEqual([intent.ok, intent.error.code], [false, 'minimized'])
  assert.match(intent.error.message, /is minimized.*Call desktop_window with action "restore"/)
  const step = await callTool(rt, 'desktop_batch', { steps: [{ tool: 'desktop_ax', args: { window: 31 } }] }) as { results: { error: { message: string } }[] }
  assert.match(step.results[0]!.error.message, named)
  // The number is named however the call gave it: as text too, which every tool takes for a window.
  await assert.rejects(callTool(rt, 'desktop_ax', { window: '31' }), (e: unknown) => refusedAs('minimized')(e) && named.test((e as Error).message))
  const restored = await call('desktop_window', { window: 31, action: 'restore' })
  assert.deepEqual([restored.isError, restored.structuredContent], [false, { window: 31, ok: true, action: 'restore', closed: false, minimized: false, effect: 'changed' }])
  assert.equal((await call('desktop_ax', { window: 31 })).isError, false)

  // Moving and resizing are what they were: the frame op, its own readback, and no window action.
  const before = helper.of('window_manage').length
  const moved = await call('desktop_window', { window: 31, x: 80 })
  assert.deepEqual([moved.isError, moved.structuredContent.moved, moved.structuredContent.after.x, 'action' in moved.structuredContent], [false, true, 80, false])
  assert.deepEqual([helper.of('window_frame').at(-1)!.x, 'action' in helper.of('window_frame').at(-1)!, helper.of('window_manage').length], [80, false, before])
  // One change a call: an action beside a frame is refused before either is sent, and so is a state given as a key.
  helper.calls = []
  for (const frame of [{ x: 80 }, { width: 500, height: 400 }, { display: 'main' }]) {
    const both = await call('desktop_window', { window: 31, action: 'close', ...frame })
    assert.deepEqual([both.isError, both.structuredContent.error.code], [true, 'bad_request'], JSON.stringify(frame))
    assert.match(both.structuredContent.error.message, new RegExp(`^action is given alone, without ${Object.keys(frame).join(', ')}:`))
  }
  for (const bad of [{ action: 'shut' }, { action: true }, { action: null }]) await assert.rejects(callTool(rt, 'desktop_window', { window: 31, ...bad }), refusedAs('bad_request'), JSON.stringify(bad))
  const keyed = await call('desktop_window', { window: 31, close: true })
  assert.deepEqual([keyed.structuredContent.error.code, keyed.structuredContent.error.detail.suggestions], ['bad_request', { close: 'action' }])
  // A window with nothing to do to it is told both things it can ask for, the action first.
  const bare = await call('desktop_window', { window: 31 })
  assert.deepEqual([bare.isError, bare.structuredContent.error.code], [true, 'bad_request'])
  assert.equal(bare.structuredContent.error.message, 'give an action (close, minimize, restore), or at least one global coordinate, positive dimension or display (main, secondary or numeric id)')
  assert.deepEqual(helper.calls.filter(c => c.op !== 'window_info'), [])

  // A close that the app answers with a question fails the call and names what to answer. The lease is kept for that.
  const sheet = { ...sailings(41), title: 'Save', frame: { x: 100, y: 100, width: 390, height: 318 } }
  helper.manage = f => { helper.extraWindows.push(sheet); return { window: f.window, action: f.action, closed: false, minimized: false } }
  const asked = await call('desktop_window', { window: 31, action: 'close' })
  assert.deepEqual([asked.isError, asked.structuredContent.ok, asked.structuredContent.closed, asked.structuredContent.effect], [true, false, false, 'changed'])
  assert.deepEqual(asked.structuredContent.windows.map((w: { window: number; title: string }) => [w.window, w.title]), [[41, 'Save']])
  assert.deepEqual([toolFailed('desktop_window', asked.structuredContent), rt.session.leases.holds(31, 'tester')], [true, true])
  // Answered, it closes, and the lease goes with it.
  helper.manage = undefined
  helper.extraWindows = [sailings()]
  const closed = await call('desktop_window', { window: 31, action: 'close' })
  assert.deepEqual([closed.isError, closed.structuredContent], [false, { window: 31, ok: true, action: 'close', closed: true, minimized: false, effect: 'changed' }])
  assert.deepEqual([rt.session.leases.all(), helper.of('lease_clear').map(c => c.lease)], [[], [lease!.lease]])
  const gone = await call('desktop_window', { window: 31, action: 'close' })
  assert.deepEqual([gone.isError, gone.structuredContent.error.code], [true, 'no_window'])
  await rt.session.close()

  // The readonly profile observes and denies the action like any act, and a look-only app is refused by its rule.
  const guarded = new WindowHelper()
  guarded.extraWindows = [sailings()]
  const readonly = await createRuntime({ helper: guarded, policyPath: POLICY, caller: 'tester', profile: 'readonly' })
  for (const action of ['close', 'minimize', 'restore']) await assert.rejects(callTool(readonly, 'desktop_window', { window: 31, action }), refusedAs('policy_denied'), action)
  // A caller that may only look is not told to restore a window it cannot act on: the refusal comes as the helper gave it.
  guarded.extraWindows = [{ ...sailings(), minimized: true }, { ...sailings(32), bundle: 'com.apple.Notes', app: 'Notes', minimized: true }]
  const asGiven = (window: number) => (e: unknown) => refusedAs('minimized')(e) && (e as Error).message === `window ${window} is minimized; restore it first`
  await assert.rejects(callTool(readonly, 'desktop_ax', { window: 31 }), asGiven(31))
  const unread = await callTool(readonly, 'desktop_batch', { steps: [{ tool: 'desktop_look', args: { window: 31 } }] }) as { results: { error: { message: string } }[] }
  assert.equal(unread.results[0]!.error.message, 'window 31 is minimized; restore it first')
  await readonly.session.close()
  const looking = await createRuntime({ helper: guarded, policyPath: POLICY, caller: 'tester' })
  await assert.rejects(callTool(looking, 'desktop_window', { window: 12, action: 'close' }), refusedAs('look_only'))
  await assert.rejects(callTool(looking, 'desktop_ax', { window: 32 }), asGiven(32))
  // The same caller is told about a window of an app it may drive.
  await assert.rejects(callTool(looking, 'desktop_ax', { window: 31 }), (e: unknown) => refusedAs('minimized')(e) && named.test((e as Error).message))
  assert.deepEqual([guarded.of('window_manage'), guarded.of('lease_set')], [[], []])
  await looking.session.close()

  // The command line: the same call, exit 1 when the window is not as asked, 2 for an option the command does not take.
  const cli = new WindowHelper()
  cli.extraWindows = [sailings()]
  t.mock.method(OffHelperPort.prototype, 'request', cli.request.bind(cli))
  const shrunk = await run(...OFF, 'window', '31', '--action', 'minimize', '--compact')
  assert.deepEqual([shrunk.code, shrunk.json], [0, { window: 31, ok: true, action: 'minimize', closed: false, minimized: true, effect: 'changed' }])
  assert.deepEqual([cli.of('window_manage').map(f => f.action), cli.of('lease_clear').length], [['minimize'], 1], 'the lease ends with the process')
  cli.manage = f => ({ window: f.window, action: f.action, closed: false, minimized: true })
  const back = await run(...OFF, 'window', '31', '--action', 'restore', '--compact')
  assert.deepEqual([back.code, back.json], [1, { window: 31, ok: false, action: 'restore', closed: false, minimized: true, effect: 'no_effect' }])
  cli.manage = undefined
  assert.deepEqual([(await run(...OFF, 'window', '31', '--action', 'close', '--compact')).json.closed, cli.extraWindows], [true, []])
  const none = await run(...OFF, 'window', '31', '--action', 'close', '--compact')
  assert.deepEqual([none.code, none.json.error.code], [1, 'no_window'])
  const both = await run(...OFF, 'window', '31', '--action', 'close', '--x', '80', '--compact')
  assert.deepEqual([both.code, both.json.error.code], [1, 'bad_request'])
  const alone = await run(...OFF, 'window', '31', '--compact')
  assert.deepEqual([alone.code, alone.json.error.code], [1, 'bad_request'])
  assert.match(alone.json.error.message, /^give an action \(close, minimize, restore\), or at least one global coordinate/)
  // An action typed as an option of its own is told where it goes, last on the line or not.
  for (const argv of [['--close'], ['--minimize'], ['--restore', '--compact'], ['--close', 'now']]) {
    const flag = await run(...OFF, 'window', '31', ...argv)
    assert.deepEqual([flag.code, flag.out], [2, ''], argv.join(' '))
    assert.match(flag.err, new RegExp(`window does not take ${argv[0]} \\(did you mean --action\\?\\)\\. It takes --x, --y, --width, --height, --display, --action and the options every command does`), argv.join(' '))
  }
  assert.doesNotMatch((await run(...OFF, 'windows', '--close')).err, /did you mean/)
})

test('a batch minimizes, restores and closes on one lease, closes the window an earlier step opened, and stops when a close is not one', async () => {
  const helper = new WindowHelper()
  helper.extraWindows = [sailings()]
  const rt = await createRuntime({ helper, policyPath: POLICY, caller: 'tester' })
  const action = (action: string, window: number | string = 31) => ({ tool: 'desktop_window', args: { window, action } })
  const type = { tool: 'desktop_act', args: { act: 'type', window: 31, text: 'Sailing 9' } }
  const done = await callTool(rt, 'desktop_batch', { steps: [action('minimize'), action('restore'), type, action('close')] }) as any
  assert.deepEqual([done.ok, done.completed, done.results.map((r: { result: { effect: string } }) => r.result.effect).filter(Boolean)], [true, 4, ['changed', 'changed', 'changed']])
  assert.deepEqual([helper.of('window_manage').map(f => f.action), helper.of('lease_set').length, new Set([...helper.of('window_manage'), ...helper.of('act')].map(f => f.lease)).size], [['minimize', 'restore', 'close'], 1, 1])
  assert.deepEqual(rt.session.leases.all(), [])

  // An act opens a window and a later step closes it by "$new": the one new window of the same app, leased as it is bound.
  helper.calls = []
  const child = { window: 22, bundle: 'com.apple.Mail', app: 'Mail', title: 'Draft', frame: { x: 60, y: 80, width: 520, height: 400 }, onscreen: true, generation: 7 }
  const original = helper.request.bind(helper)
  helper.request = async (op, fields) => {
    const reply = await original(op, fields)
    if (op === 'act' && fields?.window === 11) helper.extraWindows.push(child)
    return op === 'act' ? { ...reply, effect: 'changed' } : reply
  }
  // The wait for the new window rides in the step's arguments here, and is not taken for a frame beside the action.
  const opened = await callTool(rt, 'desktop_batch', { steps: [{ tool: 'desktop_act', args: { act: 'press', window: 11, target: 'ref:e3' } }, { tool: 'desktop_window', args: { window: '$new', action: 'close', waitMs: 500 } }] }) as any
  assert.deepEqual([opened.ok, opened.results[1].window, opened.results[1].result.closed], [true, 22, true])
  assert.deepEqual([helper.of('window_manage').map(f => [f.window, f.action]), helper.extraWindows, rt.session.leases.get(22)], [[[22, 'close']], [], undefined])

  // A close that left the window open fails its step, so the steps that took it for closed do not run.
  helper.extraWindows = [sailings()]
  helper.manage = f => { helper.extraWindows.push({ ...sailings(41), title: 'Save' }); return { window: f.window, action: f.action, closed: false, minimized: false } }
  const held = await callTool(rt, 'desktop_batch', { steps: [action('close'), { tool: 'desktop_windows' }] }) as any
  assert.deepEqual([held.ok, held.failedAt, held.stopped, held.results.length, held.results[0].result.windows.map((w: { window: number }) => w.window)], [false, 0, true, 1, [41]])
  // One change a call holds for a step too, and is settled with the keys, before step one: nothing runs.
  helper.calls = []
  await assert.rejects(callTool(rt, 'desktop_batch', { steps: [type, { tool: 'desktop_window', args: { window: 31, action: 'close', width: 500 } }] }),
    (e: unknown) => refusedAs('bad_request')(e) && /^steps\[1\]: action is given alone, without width:/.test((e as Error).message))
  await assert.rejects(callTool(rt, 'desktop_batch', { steps: [type, { tool: 'desktop_window', args: { window: 31 } }] }),
    (e: unknown) => refusedAs('bad_request')(e) && /^steps\[1\]: give an action \(close, minimize, restore\), or at least one global coordinate/.test((e as Error).message))
  assert.deepEqual(helper.calls, [])

  // A batch that keeps its window focused may close it and go on: the lease that went with the window is not one it lost.
  helper.manage = undefined
  const kept = await callTool(rt, 'desktop_batch', { holdForeground: true, steps: [type, action('close'), { tool: 'desktop_windows' }, { tool: 'desktop_ax', args: { window: 11 } }] }) as any
  assert.deepEqual([kept.ok, kept.completed, kept.results[1].result.closed, kept.results.map((r: { error?: { code: string } }) => r.error?.code)], [true, 4, true, [undefined, undefined, undefined, undefined]])
  assert.deepEqual([helper.of('act').map(f => [f.act, f.method]), helper.of('window_manage').map(f => f.action)], [[['focus', 'foreground'], ['type', 'foreground']], ['close']])
  assert.deepEqual([rt.session.leases.get(31), rt.session.leases.get('foreground')], [undefined, undefined], 'the window\'s lease went with it, and the foreground was handed back')
  // One it did lose still stops the batch.
  helper.extraWindows = [sailings()]
  const original31 = helper.request.bind(helper)
  helper.request = async (op, fields) => { if (op === 'ax_tree') rt.session.leases.release(31, 'tester'); return original31(op, fields) }
  const lost = await callTool(rt, 'desktop_batch', { holdForeground: true, steps: [type, { tool: 'desktop_ax', args: { window: 31 } }, { tool: 'desktop_windows' }] }) as any
  assert.deepEqual([lost.ok, lost.failedAt, lost.results[2].error.code], [false, 2, 'not_held'])
  await rt.session.close()
})

test('holdForeground focuses before AX, keeps keys and type together and hands back once even on failure', async () => {
  for (const fail of [false, true]) {
    const { helper, rt } = await runtime()
    const original = helper.request.bind(helper)
    helper.request = async (op, fields) => {
      const reply = await original(op, fields)
      if (op === 'act' && fields?.act === 'type' && fail) throw new ScreenRefusal('user_active', 'interrupted')
      if (op === 'act') return { ...reply, took_focus: fields?.act === 'focus' }
      return op === 'lease_clear' ? { focus_restored: true } : reply
    }
    const ax = { tool: 'desktop_ax', args: { window: 11 } }
    const keys = { tool: 'desktop_act', args: { window: 11, act: 'keys', keys: ['return'] } }
    const type = { tool: 'desktop_act', args: { window: 11, act: 'type', text: 'Renamed' } }
    const steps = [ax, keys, ax, type, keys]
    const call = toolCall(['batch'], { 'hold-foreground': true, steps: JSON.stringify(steps) })
    assert.equal(call.args.holdForeground, true)
    const batch = await callTool(rt, call.name, call.args) as any
    assert.deepEqual([batch.ok, batch.tookFocus, batch.focusRestored, batch.results.length], [!fail, true, true, fail ? 4 : 5])
    assert.equal(batch.results[0].result.focusHeld, undefined)
    assert.deepEqual([batch.results[1].result.focusHeld, batch.results[1].result.tookFocus], [true, false])
    const sequence = helper.calls.filter(c => ['lease_set', 'act', 'lease_clear', 'ax_tree'].includes(c.op))
    assert.deepEqual(sequence.map(c => c.fields.act ?? c.op),
      ['lease_set', 'lease_set', 'focus', 'ax_tree', 'keys', 'ax_tree', 'type', ...fail ? [] : ['keys'], 'lease_clear'])
    const [window, foreground] = helper.of('lease_set')
    assert.equal(foreground!.foreground, true)
    assert.ok(helper.of('act').every(f => f.method === 'foreground' && f.lease === window!.lease))
    assert.deepEqual(helper.of('lease_clear').map(c => c.lease), [foreground!.lease])
    assert.equal(rt.session.leases.get('foreground'), undefined)
    await rt.session.close()
  }
})

test('a batch that holds the foreground brings its window forward before a press by ref and hands back once', async () => {
  // This pins what a batch already did, as the way on that the helper's key-window refusal names: with the
  // foreground held, the batch brings the window forward, sends the press inside that hold and hands back once,
  // and a refusal reaches the caller with its words and its reason. The helper is scripted as it behaves with two
  // documents of an app in front (a press on a command of the menu bar is refused until this window was brought
  // forward, and the document that had the keyboard gets it back when the foreground lease ends), so this test
  // passes with or without the helper's check. The check and the hand-back are tested where they are made:
  // AuditActionTests (testAMenuBarCommandIsPressedOnceItsWindowCameForwardInTheSameHold) and ForegroundHandoffTests.
  const { helper, rt } = await runtime()
  const refusal = "Mail's key window is another window, so a menu command would act there; within one foreground hold, bring this window forward (act focus, method foreground) and press again"
  const state = { key: false, foreground: undefined as string | undefined, pressedInHold: false }
  const original = helper.request.bind(helper)
  helper.request = async (op, fields) => {
    const reply = await original(op, fields)
    if (op === 'lease_set' && fields?.foreground) state.foreground = fields.lease as string
    if (op === 'lease_clear' && fields?.lease === state.foreground) { state.key = false; state.foreground = undefined; return { focus_restored: true } }
    if (op === 'act' && fields?.act === 'focus') { state.key = true; return { ...reply, took_focus: false } }
    if (op === 'act' && fields?.act === 'press') {
      if (!state.key) throw new ScreenRefusal('needs_foreground', refusal, { retryable: true, detail: { helper: true, helperCode: 'needs_foreground', reason: 'key_window' } })
      state.pressedInHold = state.foreground !== undefined
    }
    return reply
  }
  const press = { window: 11, act: 'press', target: 'ref:m5' }
  const keyWindow = (e: unknown) => refusedAs('needs_foreground')(e) && (e as ScreenRefusal).message === refusal && (e as ScreenRefusal).detail?.reason === 'key_window'
  // The refusal reaches the caller with its words and its reason. A focus act on its own does not last: its hold
  // ends with the act, and the keyboard goes back.
  await assert.rejects(callTool(rt, 'desktop_act', press), keyWindow)
  await callTool(rt, 'desktop_act', { window: 11, act: 'focus', method: 'foreground' })
  await assert.rejects(callTool(rt, 'desktop_act', press), keyWindow)
  // What the skill says to do: the press in one batch that holds the foreground. The batch brings the window
  // forward first, presses inside that hold, and hands back once.
  helper.calls = []
  const batch = await callTool(rt, 'desktop_batch', { holdForeground: true, steps: [{ tool: 'desktop_act', args: press }] }) as any
  assert.deepEqual([batch.ok, batch.focusRestored, batch.results.length], [true, true, 1])
  assert.deepEqual(helper.calls.filter(c => c.op === 'act' || c.op === 'lease_clear').map(c => c.fields.act ?? c.op), ['focus', 'press', 'lease_clear'])
  assert.deepEqual([state.pressedInHold, state.key], [true, false], 'pressed while the foreground was held, and the other document has the keyboard again')
  await rt.session.close()
})

test('a hand-back that left the front as it is says why beside focusRestored, in every reply that reports it', async () => {
  // A command that opens a window of its app's own (File > New) leaves the keyboard in that window. The helper then
  // rightly leaves the front as it is when the foreground lease ends, and says so: without its words a false reads
  // as a hand-back that failed. The helper's side is ForegroundHandoffTests.
  const NOTE = 'window 17 has the keyboard now (the app opened it, or the user chose it), so it was left there'
  const BAR = 'm1 AXMenuBarItem "File"\n  m2 AXMenu "File"\n    m5 AXMenuItem "New" [cmd+n] press'
  const stage = async (cleared: HelperReply) => {
    const helper = new ScriptedHelper()
    helper.tree = fields => readMenuBar(BAR, fields)
    helper.act = f => f.act === 'focus' ? { method_used: 'foreground', took_focus: false } : { method_used: f.method ?? 'ax' }
    const scripted = helper.request.bind(helper)
    let foreground: unknown
    helper.request = async (op, fields) => {
      const reply = await scripted(op, fields)
      if (op === 'lease_set' && fields?.foreground) foreground = fields.lease
      return op === 'lease_clear' && fields?.lease === foreground ? cleared : reply
    }
    return { helper, rt: await createRuntime({ helper, policyPath: POLICY, caller: 'tester' }) }
  }
  type Focus = { focusRestored?: boolean | null; focusNote?: string }
  const focus = (r: Focus) => [r.focusRestored, r.focusNote]
  const replies = async (cleared: HelperReply) => {
    const { rt } = await stage(cleared)
    const intent = await callTool(rt, 'desktop_intent', { window: 11, verb: 'menu', path: 'File > New', strategy: 'foreground' }) as { ok: boolean; backendUsed: string; detail: Focus }
    assert.deepEqual([intent.ok, intent.backendUsed], [true, 'foreground'])
    const act = await callTool(rt, 'desktop_act', { window: 11, act: 'click', target: 'ref:m5', method: 'foreground' }) as Focus
    const batch = await callTool(rt, 'desktop_batch', { holdForeground: true, steps: [{ tool: 'desktop_act', args: { window: 11, act: 'press', target: 'ref:m5' } }] }) as Focus & { ok: boolean }
    assert.equal(batch.ok, true)
    await callTool(rt, 'desktop_lease', { action: 'hold', window: 'foreground' })
    const released = await callTool(rt, 'desktop_lease', { action: 'release', window: 'foreground' }) as Focus & { released: boolean }
    assert.equal(released.released, true)
    await rt.session.close()
    return { intent: focus(intent.detail), act: focus(act), batch: focus(batch), release: focus(released) }
  }
  assert.deepEqual(await replies({ focus_restored: false, focus_note: NOTE }),
    { intent: [false, NOTE], act: [false, NOTE], batch: [false, NOTE], release: [false, NOTE] })
  // A helper that gives no reason, or that gave the front back, adds nothing.
  assert.deepEqual(await replies({ focus_restored: false }),
    { intent: [false, undefined], act: [false, undefined], batch: [false, undefined], release: [false, undefined] })
  assert.deepEqual(await replies({ focus_restored: true }),
    { intent: [true, undefined], act: [true, undefined], batch: [true, undefined], release: [true, undefined] })
  // One session, one hold after another: the reason of the first is not carried into the reply for the second.
  const answers: HelperReply[] = [{ focus_restored: false, focus_note: NOTE }, { focus_restored: false }, { focus_restored: true }]
  const { helper, rt } = await stage({})
  const scripted = helper.request.bind(helper)
  let foreground: unknown
  helper.request = async (op, fields) => {
    const reply = await scripted(op, fields)
    if (op === 'lease_set' && fields?.foreground) foreground = fields.lease
    return op === 'lease_clear' && fields?.lease === foreground ? answers.shift()! : reply
  }
  const seen: unknown[] = []
  for (let i = 0; i < 3; i += 1) seen.push(focus(await callTool(rt, 'desktop_act', { window: 11, act: 'click', target: 'ref:m5', method: 'foreground' }) as Focus))
  assert.deepEqual(seen, [[false, NOTE], [false, undefined], [true, undefined]])
  await rt.session.close()
})

test('MCP distinguishes an already focused window from a refused initial focus even with continueOnError', async () => {
  for (const ok of [true, false]) {
    const { helper, rt } = await runtime()
    const original = helper.request.bind(helper)
    helper.request = async (op, fields) => {
      const reply = await original(op, fields)
      if (op === 'act') return { ...reply, ok, took_focus: false, ...(!ok ? { error: { message: 'dialog open' } } : {}) }
      return reply
    }
    const steps = [{ tool: 'desktop_act', args: { act: 'keys', keys: ['tab'], window: 11 } }]
    const response = await new McpServer(rt).handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
      name: 'desktop_batch', arguments: { holdForeground: true, continueOnError: true, compact: true, steps },
    } })
    const { isError, structuredContent: batch } = response!.result as any
    assert.deepEqual([isError, batch.ok, batch.tookFocus, batch.focusRestored], [!ok, ok, false, null])
    if (ok) assert.equal(batch.results[0].result.focusHeld, true)
    else {
      assert.deepEqual([batch.stopped, batch.completed, batch.results], [true, 0, []])
      assert.match(batch.error.message, /focus.*dialog open/)
    }
    assert.deepEqual(helper.of('act').map(a => a.act), ok ? ['focus', 'keys'] : ['focus'])
    assert.equal(helper.of('lease_clear').length, 1)
    await rt.session.close()
  }
})

test('held batches and opening steps authorize the target before leasing', async () => {
  const { helper, rt } = await runtime()
  const batch = (steps: object[], holdForeground: unknown = true) => callTool(rt, 'desktop_batch', { holdForeground, steps })
  const read = { tool: 'desktop_ax', args: { window: 12 } }
  await assert.rejects(batch([read]), refusedAs('look_only'))
  await assert.rejects(batch([read], 'true'), refusedAs('bad_request'))
  await assert.rejects(batch([{ tool: 'desktop_windows' }]), refusedAs('bad_request'))
  await assert.rejects(batch([read, { tool: 'desktop_lease', args: { action: 'release', window: 'foreground' } }]), refusedAs('bad_request'))
  const result = await batch([{ tool: 'desktop_act', args: { window: 12, act: 'keys', keys: ['cmd+n'] } },
    { tool: 'desktop_ax', args: { window: '$new' } }], false) as any
  assert.equal(result.results[0].error.code, 'look_only')
  assert.deepEqual(helper.of('lease_set'), [])
  assert.deepEqual(helper.of('act'), [])
  assert.equal(rt.session.leases.all().length, 0)
  await rt.session.close()
})

test('compact is only JSON formatting and compact-steps independently drops successful act evidence', async () => {
  const { helper, rt } = await runtime()
  const original = helper.request.bind(helper)
  // What is left in raw to drop: a key the helper sends that no field says.
  helper.request = async (op, fields) => ({ ...await original(op, fields), ...(op === 'act' ? { settle_passes: 2 } : {}) })
  const steps = JSON.stringify([{ tool: 'desktop_act', args: { window: 11, act: 'keys', keys: ['tab'] } }])
  for (const compact of [true, false]) for (const drop of [true, false]) {
    const call = toolCall(['batch'], { steps, compact, 'compact-steps': drop })
    const batch = await callTool(rt, call.name, call.args) as any
    assert.equal('raw' in batch.results[0].result, !drop)
  }
  const line = await run(...OFF, 'batch', '--compact', '--compact-steps', '--steps', '[{"tool":"desktop_policy"}]')
  assert.equal(line.code, 0)
  assert.equal(line.out.includes('\n'), false)
  await rt.session.close()
})

test('ax --ref forwards the byte budget and keeps a long value intact', async () => {
  const helper = new ScriptedHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY })
  const value = 'folder/'.repeat(20) + 'report.txt'
  const text = `e3 AXTextField "Path" value="${value}"`
  helper.tree = () => ({ text, refs: 1, truncated: false })
  const call = toolCall(['ax'], { window: '11', ref: 'e3', fresh: true, 'max-bytes': '1024' })
  const reply = await callTool(rt, call.name, call.args) as { text: string }
  const request = helper.of('ax_tree')[0]!
  assert.deepEqual([request.ref, request.fresh, request.max_bytes], ['e3', true, 1024])
  assert.equal(reply.text, text)
  await rt.session.close()
})

/** A helper that reads `full`: its hello says so. The stock one stands for a helper from before that. */
class WholeTextHelper extends ScriptedHelper {
  override hello: Record<string, unknown> = { ...new MemoryHelper().hello, capabilities: { ax_full_text: true, act_no_paste: true } }
}

/** Two lines with double quotes: what a text editor holds, and what one line of a tree cannot show as it is. */
const NOTE = 'The harbor ferry "Tern" leaves pier 4 at 07:15.\nAsk the deckhand for a "late return" stamp before six sharp'

test('ax --full lists whole text on a helper that can, and is refused on one that would cut it all the same', async () => {
  const call = toolCall(['ax'], { window: '11', query: 'ferry', full: true })
  assert.deepEqual(call, { name: 'desktop_ax', args: { window: 11, query: 'ferry', full: true } })
  const tool = TOOLS.find(t => t.name === 'desktop_ax')!
  assert.deepEqual(tool.inputSchema.properties.full, { type: 'boolean' })
  assert.match(tool.description, /clipped counts those: read one by ref \(element has its label and value whole, line breaks and quotes kept\), or pass full to fit as much of each as maxBytes leaves \(no element is dropped; a text still cut is followed by its size, valueBytes=N\)/)
  const help = (await run('help')).out
  for (const words of ['[--full]', '--full gives those texts the bytes the listing leaves under --max-bytes', 'a text still cut says its size: valueBytes=2048', 'clipped counts those', '--ref e12 adds element']) assert.ok(help.includes(words), words)

  const helper = new WholeTextHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY })
  const whole = `e2 AXTextArea "" value="${NOTE.replace(/\n/g, ' ').replace(/"/g, "'")}" menu`
  helper.tree = () => ({ text: whole, refs: 1, truncated: false, clipped: 0 })
  const reply = await callTool(rt, call.name, call.args) as Record<string, unknown>
  assert.deepEqual([reply.text, 'clipped' in reply], [whole, false])
  assert.deepEqual([helper.of('ax_tree')[0]!.full, helper.of('ax_tree')[0]!.query], [true, 'ferry'])
  await callTool(rt, 'desktop_ax', { window: 11 })
  assert.equal('full' in helper.of('ax_tree')[1]!, false, 'a plain read asks for nothing new')
  // A batch step takes it too, and a slip of the key is named.
  const batch = await callTool(rt, 'desktop_batch', { steps: [{ tool: 'desktop_ax', args: { window: 11, full: true, skeleton: true } }] }) as { ok: boolean }
  assert.equal(batch.ok, true)
  assert.deepEqual([helper.of('ax_tree')[2]!.full, helper.of('ax_tree')[2]!.skeleton], [true, true])
  await assert.rejects(callTool(rt, 'desktop_ax', { window: 11, ful: true }), (e: any) => e.code === 'bad_request' && e.detail.suggestions.ful === 'full')
  rt.session.close()

  // A helper from before full reads only the fields it knows: it would answer with its cut lines as if they were whole.
  const old = new ScriptedHelper()
  const oldRt = await createRuntime({ helper: old, policyPath: POLICY })
  await assert.rejects(callTool(oldRt, call.name, call.args), (e: any) =>
    e.code === 'unavailable' && e.retryable === false && e.detail.reason === 'full_unsupported' && e.detail.helperVersion === '1.0.0' && /by ref/.test(e.message))
  assert.equal(old.of('ax_tree').length, 0, 'nothing was read: a cut reply never stands in for a whole one')
  const step = await callTool(oldRt, 'desktop_batch', { steps: [{ tool: 'desktop_ax', args: { window: 11, full: true } }] }) as { ok: boolean; results: { error?: { code: string; detail: { reason: string } } }[] }
  assert.deepEqual([step.ok, step.results[0]!.error!.code, step.results[0]!.error!.detail.reason], [false, 'unavailable', 'full_unsupported'])
  oldRt.session.close()
})

test('full is true or false: any other value is refused by the tool, in a batch and on the command line, before a read', async () => {
  const helper = new WholeTextHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY })
  helper.tree = () => ({ text: 'e2 AXButton "Board"', refs: 1, truncated: false })
  const said = async (call: Promise<unknown>) => { const e = await refusal(call); assert.equal(e.code, 'bad_request'); return e.message }
  // Read as off, the listing came back cut and stood for the whole one that was asked for.
  assert.equal(await said(callTool(rt, 'desktop_ax', { window: 11, full: 'yes' })), 'full is true or false, not "yes"')
  assert.equal(await said(callTool(rt, 'desktop_ax', { window: 11, full: 'false' })), 'full is true or false, not "false"')
  assert.equal(await said(callTool(rt, 'desktop_ax', { window: 11, full: 1 })), 'full is true or false, not 1')
  assert.equal(await said(callTool(rt, 'desktop_ax', { window: 11, full: { every: 'label and value of the timetable window, please' } })), 'full is true or false, not {"every":"label and value of the timetab...')
  // A batch settles it before step one and says which step.
  const type = { tool: 'desktop_act', args: { act: 'type', window: 11, text: 'Harbour' } }
  assert.equal(await said(callTool(rt, 'desktop_batch', { steps: [type, { tool: 'desktop_ax', args: { window: 11, full: 'yes' } }] })), 'steps[1]: full is true or false, not "yes"')
  assert.deepEqual(helper.of('ax_tree').concat(helper.of('act')), [], 'nothing was read and nothing typed')
  // Left out or null it is not asked for; false and true go as they are.
  for (const full of [undefined, null, false, true]) await callTool(rt, 'desktop_ax', { window: 11, ...(full === undefined ? {} : { full }) })
  assert.deepEqual(helper.of('ax_tree').map(f => f.full), [undefined, undefined, false, true])
  rt.session.close()

  // The command line: a value after = is true or false, and the switch takes no word after it.
  const usage = async (...argv: string[]) => { const result = await run(...OFF, 'ax', '--window', '11', ...argv); assert.deepEqual([result.code, result.out], [2, ''], argv.join(' ')); return result.err.split('\n')[0] }
  assert.equal(await usage('--full=yes'), 'clara-screen: --full expects true or false')
  assert.equal(await usage('--full='), 'clara-screen: --full expects true or false')
  assert.equal(await usage('--full', 'true'), 'clara-screen: --full is a switch and takes no value: write it alone, or write --full=true')
  assert.equal(await usage('--full', 'false'), 'clara-screen: --full is a switch and takes no value: leave it out, or write --full=false')
  assert.match(await usage('--full', 'yes', '--query', 'ferry') ?? '', /\byes\b/)
  for (const argv of [['--full'], ['--full=true'], ['--full=false'], ['--full', '--query', 'ferry']]) assert.notEqual((await run(...OFF, 'ax', '--window', '11', ...argv)).code, 2, argv.join(' '))
  // Before the command a switch has no word of its own: the next one is the command.
  assert.notEqual((await run(...OFF, '--full', 'ax', '--window', '11')).code, 2)
})

test('desktop_ax counts the texts a listing cut and gives a named element its text as the app has it', async () => {
  const helper = new WholeTextHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY })
  const ax = async (args: object = {}) => await callTool(rt, 'desktop_ax', { window: 11, ...args }) as Record<string, any>
  const listing = `e2 AXTextArea "" value="The harbor ferry 'Tern' leaves pier 4 at 07:15. Ask the deckh…" menu\n… 1 text cut short\n`
  helper.tree = () => ({ text: listing, refs: 1, truncated: false, clipped: 1 })
  const cut = await ax()
  assert.deepEqual([cut.text, cut.clipped, cut.truncated, 'element' in cut], [listing, 1, false, false], 'a cut text is not a truncated read')
  helper.tree = () => ({ text: 'e3 AXButton "Save" press\n', refs: 1, truncated: false, clipped: 0 })
  assert.equal('clipped' in await ax(), false, 'nothing cut, nothing said')

  // A read by ref: the helper's element comes through as its text, without what the line already says.
  const element = { ref: 'e2', role: 'AXTextArea', subrole: '', label: '', value: NOTE, valueTruncated: false, selectedText: 'Tern', actions: ['menu'], enabled: true, focused: true, frame: { x: 0, y: 32, width: 656, height: 384 } }
  helper.tree = () => ({ text: `e2 AXTextArea "" value="${NOTE.replace(/\n/g, ' ').replace(/"/g, "'")}" menu focused\n`, refs: 1, truncated: false, clipped: 0, element })
  const read = await ax({ ref: 'e2' })
  assert.deepEqual(read.element, { ref: 'e2', role: 'AXTextArea', label: '', value: NOTE, selectedText: 'Tern' })
  assert.deepEqual([read.element.value.includes('\n'), read.element.value.includes('"Tern"'), read.text.includes('"Tern"')], [true, true, false], 'the line flattens what the element keeps')
  assert.equal(helper.of('ax_tree').at(-1)!.ref, 'e2')

  const shaped = async (raw: unknown) => { helper.tree = () => ({ text: '', refs: 1, truncated: false, clipped: 0, element: raw }); return (await ax({ ref: 'e2' })).element }
  // A static text's value is its name over again. A field's value is what it holds, even nothing, even its own name. A button's says nothing.
  assert.deepEqual(await shaped({ ref: 'e4', role: 'AXStaticText', label: NOTE, value: NOTE, valueTruncated: false }), { ref: 'e4', role: 'AXStaticText', label: NOTE })
  assert.deepEqual(await shaped({ ref: 'e5', role: 'AXTextField', label: 'Path', value: '', valueTruncated: false }), { ref: 'e5', role: 'AXTextField', label: 'Path', value: '' })
  assert.deepEqual(await shaped({ ref: 'e5', role: 'AXTextField', label: 'Path', value: 'Path', valueTruncated: false }), { ref: 'e5', role: 'AXTextField', label: 'Path', value: 'Path' })
  assert.deepEqual(await shaped({ ref: 'e6', role: 'AXButton', label: 'Save', value: '', valueTruncated: false }), { ref: 'e6', role: 'AXButton', label: 'Save' })
  assert.deepEqual(await shaped({ ref: 'e7', role: 'AXCheckBox', label: 'Return trip', value: '1', valueTruncated: false }), { ref: 'e7', role: 'AXCheckBox', label: 'Return trip', value: '1' })
  assert.deepEqual(await shaped({ ref: 'e8', role: 'AXTextField', subrole: 'AXSecureTextField', label: 'Passphrase', secure: true }), { ref: 'e8', role: 'AXTextField', label: 'Passphrase', secure: true })
  // What maxBytes left out is said, in bytes. An older helper says only that it cut its value.
  assert.deepEqual(await shaped({ ref: 'e2', role: 'AXTextArea', label: 'Notes', labelLeft: 12, value: 'The harbor', valueTruncated: true, valueLeft: 290 }), { ref: 'e2', role: 'AXTextArea', label: 'Notes', value: 'The harbor', labelLeft: 12, valueLeft: 290 })
  assert.deepEqual(await shaped({ ref: 'e2', role: 'AXTextArea', label: '', value: 'The harbor', valueTruncated: true }), { ref: 'e2', role: 'AXTextArea', label: '', value: 'The harbor', valueLeft: null })
  for (const raw of [undefined, 'e2', { role: 'AXButton' }, { ref: 'e2' }]) assert.equal(await shaped(raw), undefined)
  rt.session.close()
})

test('an older helper has its cuts counted for it, and its ref read still names the element', async () => {
  // Its hello has no ax_full_text and its replies no clipped: it cut a label at 80 characters and a value at 60.
  const helper = new ScriptedHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY })
  const text = [
    `e1 AXStaticText "${'quay/'.repeat(16)}…"`,
    `  e2 AXTextArea "" value="${'pier/'.repeat(12)}…" menu`,
    'e3 AXMenuItem "Save As…" press',
    `e4 AXStaticText "${'quay/'.repeat(15)}quay…"`,
    `e5 AXTextField "Path" value="${'pier/'.repeat(16)}…"`,
  ].join('\n')
  helper.tree = () => ({ text, refs: 5, truncated: false })
  const listing = await callTool(rt, 'desktop_ax', { window: 11 }) as Record<string, any>
  assert.deepEqual([listing.clipped, listing.truncated, listing.text], [2, false, text], 'a label of 80 and a value of 60 that end in an ellipsis; a text with its own ellipsis is whole')
  helper.tree = () => ({ text: 'e3 AXMenuItem "Save As…" press\n', refs: 1, truncated: false })
  const whole = await callTool(rt, 'desktop_ax', { window: 11 }) as Record<string, any>
  assert.equal('clipped' in whole, false)
  // That helper already sent the element of a ref read. It comes through now.
  helper.tree = () => ({ text: `e2 AXTextArea "" value="${NOTE.replace(/\n/g, ' ').replace(/"/g, "'")}" menu\n`, refs: 1, truncated: false, element: { ref: 'e2', role: 'AXTextArea', subrole: '', label: '', actions: ['menu'], enabled: true, focused: false, value: NOTE, valueTruncated: false } })
  const read = await callTool(rt, 'desktop_ax', { window: 11, ref: 'e2' }) as Record<string, any>
  assert.deepEqual([read.element, 'clipped' in read], [{ ref: 'e2', role: 'AXTextArea', label: '', value: NOTE }, false])
  rt.session.close()
})

test('every text of element is held to the caller\'s byte limit, whatever the helper sent, and says what was left out', async () => {
  // The released helper: no clipped, and a ref read whose element carries the label whole, however long it is.
  const helper = new ScriptedHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY })
  const bytes = (v: unknown) => Buffer.byteLength(typeof v === 'string' ? v : JSON.stringify(v))
  const long = 'Sailing notice. '.repeat(6400)
  assert.equal(bytes(long), 102400)
  const element = (extra: object = {}) => ({ ref: 'e4', role: 'AXStaticText', subrole: '', label: long, actions: [], enabled: true, focused: false, value: long.slice(0, 512), valueTruncated: true, ...extra })
  helper.tree = () => ({ text: `e4 AXStaticText "${long.slice(0, 80)}…"\n`, refs: 1, truncated: false, element: element() })
  const small = await callTool(rt, 'desktop_ax', { window: 11, ref: 'e4', maxBytes: 512 }) as Record<string, any>
  assert.deepEqual(small.element, { ref: 'e4', role: 'AXStaticText', label: long.slice(0, 512), labelLeft: 102400 - 512 }, 'the label, cut at the limit, with what is left; the value only says the same start again')
  assert.ok(bytes(small) < 1024, `${bytes(small)} bytes for a read of 512`)
  // No limit given is the default of 8192, and a limit below 512 is honoured for a read by ref, as the helper does.
  const plain = await callTool(rt, 'desktop_ax', { window: 11, ref: 'e4' }) as Record<string, any>
  assert.deepEqual([bytes(plain.element.label), plain.element.labelLeft], [8192, 102400 - 8192])
  const tiny = await callTool(rt, 'desktop_ax', { window: 11, ref: 'e4', maxBytes: 16 }) as Record<string, any>
  assert.deepEqual([tiny.element.label, tiny.element.labelLeft], ['Sailing notice. ', 102400 - 16])

  // A cut falls between characters, and what is left is in UTF-8 bytes like the limit.
  const oranges = '🍊'.repeat(300), family = '👨‍👩‍👧'.repeat(10)
  helper.tree = () => ({ text: '', refs: 1, truncated: false, element: { ref: 'e2', role: 'AXTextArea', label: family, value: oranges, valueTruncated: false, selectedText: oranges } })
  const cut = await callTool(rt, 'desktop_ax', { window: 11, ref: 'e2', maxBytes: 40 }) as Record<string, any>
  assert.deepEqual(cut.element, { ref: 'e2', role: 'AXTextArea', label: '👨‍👩‍👧'.repeat(2), value: '🍊'.repeat(10), selectedText: '🍊'.repeat(10), labelLeft: 180 - 36, valueLeft: 1200 - 40, selectedTextLeft: 1200 - 40 })
  // What the helper already left out is added to. A helper that cut without saying how much still says only that.
  helper.tree = () => ({ text: '', refs: 1, truncated: false, element: { ref: 'e2', role: 'AXTextArea', label: 'Notes', labelLeft: 7, value: oranges, valueTruncated: true, valueLeft: 800 } })
  const more = await callTool(rt, 'desktop_ax', { window: 11, ref: 'e2', maxBytes: 40 }) as Record<string, any>
  assert.deepEqual(more.element, { ref: 'e2', role: 'AXTextArea', label: 'Notes', value: '🍊'.repeat(10), labelLeft: 7, valueLeft: 800 + 1200 - 40 })
  helper.tree = () => ({ text: '', refs: 1, truncated: false, element: { ref: 'e2', role: 'AXTextArea', label: 'Notes', value: oranges, valueTruncated: true } })
  assert.equal((await callTool(rt, 'desktop_ax', { window: 11, ref: 'e2', maxBytes: 40 }) as Record<string, any>).element.valueLeft, null)
  // A text within the limit comes through as it is.
  helper.tree = () => ({ text: '', refs: 1, truncated: false, element: { ref: 'e2', role: 'AXTextArea', label: '', value: NOTE, valueTruncated: false, selectedText: 'Tern' } })
  assert.deepEqual((await callTool(rt, 'desktop_ax', { window: 11, ref: 'e2', maxBytes: 512 }) as Record<string, any>).element, { ref: 'e2', role: 'AXTextArea', label: '', value: NOTE, selectedText: 'Tern' })
  rt.session.close()
})

test('the element of a password field has its label only, whatever the helper sent, and a cut selection says what is left', async () => {
  const helper = new ScriptedHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY })
  // No helper of ours reads a password field's value. One that sent it all the same is not passed on: neither the
  // text, nor a count that tells how long it is.
  const leaky = { ref: 'e7', role: 'AXTextField', subrole: 'AXSecureTextField', label: 'Passphrase', secure: true, value: 'tern-4-pier', valueTruncated: true, valueLeft: 21, selectedText: 'tern', selectedTextLeft: 7, actions: [], enabled: true, focused: true }
  helper.tree = () => ({ text: 'e7 AXTextField "Passphrase" secure focused\n', refs: 1, truncated: false, element: leaky })
  const byRef = await callTool(rt, 'desktop_ax', { window: 11, ref: 'e7' }) as Record<string, any>
  assert.deepEqual(byRef.element, { ref: 'e7', role: 'AXTextField', label: 'Passphrase', secure: true })
  const found = await callTool(rt, 'desktop_ax', { window: 11, query: 'passphrase' }) as Record<string, any>
  assert.deepEqual(found.element, { ref: 'e7', role: 'AXTextField', label: 'Passphrase', secure: true }, 'the only match of a search likewise')
  for (const reply of [byRef, found]) assert.equal(JSON.stringify(reply).includes('tern'), false)
  // Its label is still held to the limit like any other.
  helper.tree = () => ({ text: '', refs: 1, truncated: false, element: { ...leaky, label: 'Passphrase for the harbour office. '.repeat(40) } })
  const long = await callTool(rt, 'desktop_ax', { window: 11, ref: 'e7', maxBytes: 70 }) as Record<string, any>
  assert.deepEqual(long.element, { ref: 'e7', role: 'AXTextField', label: 'Passphrase for the harbour office. '.repeat(2), secure: true, labelLeft: 35 * 38 })

  // A selection the helper cut says how much of it is left, and what this side cuts is added to that.
  const selection = 'Sailing notice. '.repeat(64)
  helper.tree = () => ({ text: '', refs: 1, truncated: false, element: { ref: 'e2', role: 'AXTextArea', label: 'Deck notes', value: selection.slice(0, 512), valueTruncated: true, valueLeft: 512, selectedText: selection.slice(0, 512), selectedTextLeft: 512 } })
  const cut = await callTool(rt, 'desktop_ax', { window: 11, ref: 'e2', maxBytes: 512 }) as Record<string, any>
  assert.deepEqual([cut.element.selectedText.length, cut.element.selectedTextLeft, cut.element.valueLeft], [512, 512, 512])
  const smaller = await callTool(rt, 'desktop_ax', { window: 11, query: 'deck' }) as Record<string, any>
  helper.tree = () => ({ text: '', refs: 1, truncated: false, element: { ref: 'e2', role: 'AXTextArea', label: 'Deck notes', value: selection, valueTruncated: false, selectedText: selection.slice(0, 800), selectedTextLeft: 224 } })
  const both = await callTool(rt, 'desktop_ax', { window: 11, query: 'deck' }) as Record<string, any>
  assert.deepEqual([smaller.element.selectedTextLeft, both.element.selectedText.length, both.element.selectedTextLeft], [512, 512, 224 + 288])
  rt.session.close()
})

test('the only match of a search brings at most 512 bytes of each text, whatever the helper sent, and says what is left', async () => {
  // A search asked for a line. A helper that sends the match's whole value (8,192 bytes of a document) is held to the same small size.
  const helper = new WholeTextHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY })
  const bytes = (v: unknown) => Buffer.byteLength(typeof v === 'string' ? v : JSON.stringify(v))
  const log = Array.from({ length: 400 }, (_, i) => `Line ${i + 1} of the sailing log.`).join('\n')
  const line = `e2 AXTextArea "" value="${log.slice(0, 60).replace(/\n/g, ' ')}…" menu\n`
  helper.tree = () => ({ text: line, refs: 1, truncated: false, clipped: 1, element: { ref: 'e2', role: 'AXTextArea', label: '', value: log.slice(0, 8192), valueTruncated: true, valueLeft: bytes(log) - 8192 } })
  const found = await callTool(rt, 'desktop_ax', { window: 11, role: 'textArea' }) as Record<string, any>
  assert.deepEqual(found.element, { ref: 'e2', role: 'AXTextArea', label: '', value: log.slice(0, 512), valueLeft: bytes(log) - 512 })
  assert.ok(bytes(found) < 800, `${bytes(found)} bytes for a line of ${bytes(line)}`)
  // The helper holds it to that size itself, and then nothing is taken off.
  helper.tree = () => ({ text: line, refs: 1, truncated: false, clipped: 1, element: { ref: 'e2', role: 'AXTextArea', label: '', value: log.slice(0, 512), valueTruncated: true, valueLeft: bytes(log) - 512 } })
  assert.deepEqual((await callTool(rt, 'desktop_ax', { window: 11, query: 'sailing log', maxBytes: 65536 }) as Record<string, any>).element.valueLeft, bytes(log) - 512)
  // A message of a few hundred bytes is whole, which is what the element is there for.
  const message = 'The 07:15 sailing is cancelled because the gangway at pier 4 is closed for repair. '.repeat(4)
  helper.tree = () => ({ text: `e9 AXStaticText "${message.slice(0, 80)}…"\n`, refs: 1, truncated: false, clipped: 1, element: { ref: 'e9', role: 'AXStaticText', label: message, value: message, valueTruncated: false } })
  assert.deepEqual((await callTool(rt, 'desktop_ax', { window: 11, exactName: message }) as Record<string, any>).element, { ref: 'e9', role: 'AXStaticText', label: message })
  // A read by ref asked for the element: it has the read's own limit.
  helper.tree = () => ({ text: line, refs: 1, truncated: false, clipped: 0, element: { ref: 'e2', role: 'AXTextArea', label: '', value: log.slice(0, 8192), valueTruncated: true, valueLeft: bytes(log) - 8192 } })
  const read = await callTool(rt, 'desktop_ax', { window: 11, ref: 'e2' }) as Record<string, any>
  assert.deepEqual([bytes(read.element.value), read.element.valueLeft], [8192, bytes(log) - 8192])
  rt.session.close()
})

test('a name is taken from the start of a text, and only an agent\'s own search asks for the part that matched', async () => {
  // What the helper prints for a search of a sailing log held in one text area, above a field named "Deck notes:".
  // Unasked, each text is listed from its start, as the released helper lists it. Asked (excerpt), a line whose text
  // was cut is followed by the part around the match, in a part of its own.
  const area = (match: string, height: number) => `e2 AXTextArea "" value="Line 1 of the sailing log: the ferry left pier 4 on time. Li…"${match} menu @0,40 800×${height}`
  const note = '… 1 text cut short'
  const printed = (words: string, excerpt: boolean): string => words === 'deck notes'
    ? [area(excerpt ? ' match="…see the deck notes for berth six. Line 201 of th…"' : '', 400), 'e5 AXTextField "Deck notes:" @20,460 400×22', note, ''].join('\n')
    : [area(excerpt ? ' match="…Line 3000: gangway closed for repair. Line 3001 …"' : '', 500), ''].join('\n')
  const lookup = async (unasked: boolean) => {
    const helper = new WholeTextHelper()
    // `unasked` is a helper that sent the part without being asked: the name still comes from the value's start.
    helper.tree = f => f.query ? { text: printed(f.query, unasked || f.excerpt === true), refs: f.query === 'deck notes' ? 2 : 1, truncated: false, clipped: 1, window: 11, generation: 1 }
      : { text: 'e1 AXWindow "Sailing log"\n', refs: 1, truncated: false, window: 11, generation: 1 }
    helper.act = f => ({ method_used: f.method ?? 'ax', effect: f.act === 'scroll' ? 'unknown' : 'changed' })
    return { helper, rt: await createRuntime({ helper, policyPath: POLICY }) }
  }
  for (const unasked of [false, true]) {
    const { helper, rt } = await lookup(unasked)
    // A field by name: the write goes to the field named for the words, not to the document that mentions them.
    const set = await callTool(rt, 'desktop_intent', { verb: 'set_field', window: 11, target: { text: 'deck notes' }, text: 'Stow the gangway' }) as Record<string, any>
    assert.deepEqual([set.ok, helper.of('act').map(a => `${a.act} ${a.target?.ref}`)], [true, ['set_value e5']], `unasked ${unasked}`)
    // Words on line 3000 of a document are not on screen: scroll_until scrolls for them and does not claim to have found them.
    const before = helper.of('act').length
    const scroll = await callTool(rt, 'desktop_intent', { verb: 'scroll_until', window: 11, targetText: 'gangway closed', maxSteps: 6 }) as Record<string, any>
    assert.deepEqual([scroll.ok, scroll.error?.code, helper.of('act').slice(before).every(a => a.act === 'scroll')], [false, 'not_found', true], `unasked ${unasked}`)
    // A click by those words finds nothing to press.
    const acts = helper.of('act').length
    const click = await callTool(rt, 'desktop_intent', { verb: 'click', window: 11, target: { text: 'gangway closed' }, strategy: 'ax' }) as Record<string, any>
    assert.deepEqual([click.ok, click.error?.code, helper.of('act').length - acts], [false, 'not_found', 0], `unasked ${unasked}`)
    // None of these lookups asked for the part that matched: they send what the released host sends.
    assert.ok(helper.of('ax_tree').length > 0 && helper.of('ax_tree').every(f => !('excerpt' in f)), 'no lookup asks for an excerpt')
    rt.session.close()
  }

  // An agent's own search asks, and reads the part beside the value's start.
  const { helper, rt } = await lookup(false)
  const read = await callTool(rt, 'desktop_ax', { window: 11, query: 'deck notes' }) as Record<string, any>
  assert.equal(helper.of('ax_tree').at(-1)!.excerpt, true)
  assert.ok(read.text.includes('Li…" match="…see the deck notes for berth six. Line 201 of th…" menu'), read.text)
  assert.deepEqual(parseAxText(read.text).map(n => [n.ref, n.value]), [['e2', 'Line 1 of the sailing log: the ferry left pier 4 on time. Li…'], ['e5', undefined]], 'the part is not the value')
  // So does a wait and a batch step; a read with no query has nothing to excerpt and asks for nothing.
  await callTool(rt, 'desktop_ax', { window: 11, query: 'deck notes', waitMs: 0 })
  await callTool(rt, 'desktop_batch', { steps: [{ tool: 'desktop_ax', args: { window: 11, query: 'deck notes' } }] })
  assert.deepEqual(helper.of('ax_tree').slice(-2).map(f => f.excerpt), [true, true])
  for (const args of [{}, { role: 'textArea' }, { exactName: 'Deck notes:' }, { ref: 'e2' }, { query: '  ' }]) {
    await callTool(rt, 'desktop_ax', { window: 11, ...args }).catch(() => undefined)
    assert.equal('excerpt' in helper.of('ax_tree').at(-1)!, false, JSON.stringify(args))
  }
  rt.session.close()
})

/** A helper that reads past the visible part of the window and keeps a read to the page: its hello says so. */
class WideHelper extends ScriptedHelper {
  override hello: Record<string, unknown> = { ...new MemoryHelper().hello, capabilities: { ax_full_text: true, ax_offscreen: true, ax_web_scope: true, act_no_paste: true } }
}

test('ax --offscreen reads past the visible part of the window on a helper that can, and a plain read says what it left outside', async () => {
  const call = toolCall(['ax'], { window: '11', query: 'Final notice', offscreen: true })
  assert.deepEqual(call, { name: 'desktop_ax', args: { window: 11, query: 'Final notice', offscreen: true } })
  assert.deepEqual(toolCall(['ax'], { window: '11', in: 'web', 'wait-ms': '2000', query: 'Roster ready' }),
    { name: 'desktop_ax', args: { window: 11, query: 'Roster ready', in: 'web', waitMs: 2000 } })
  const tool = TOOLS.find(t => t.name === 'desktop_ax')!
  assert.deepEqual([tool.inputSchema.properties.offscreen, tool.inputSchema.properties.in], [{ type: 'boolean' }, { type: 'string', enum: ['web'] }])
  assert.match(tool.description, /offscreen counts what lies outside it.*offscreen: true reads and searches there too.*in: "web" keeps a read to the page/)
  const help = (await run('help')).out
  for (const words of ['[--offscreen]', '[--in web]', 'offscreen counts what a read left outside', '--offscreen reads and searches there too', '--in web keeps a read to the page']) assert.ok(help.includes(words), words)

  const helper = new WideHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY })
  const note = '… at least 121 elements out of view not searched; scroll, or search with offscreen\n'
  const hit = 'e40 AXStaticText "Final notice: gangway seven closes at dusk" offscreen in WebArea "Timetable"\n'
  helper.tree = f => f.offscreen ? { text: hit, refs: 1, truncated: false } : { text: note, refs: 0, truncated: false, offscreen: 121 }
  const clipped = await callTool(rt, 'desktop_ax', { window: 11, query: 'Final notice' }) as Record<string, any>
  assert.deepEqual([clipped.refs, clipped.truncated, clipped.offscreen, clipped.text], [0, false, 121, note], 'not in view is not the same as not there')
  const wide = await callTool(rt, call.name, call.args) as Record<string, any>
  assert.deepEqual([wide.refs, wide.text, 'offscreen' in wide], [1, hit, false])
  assert.deepEqual(helper.of('ax_tree').map(t => [t.query, t.offscreen ?? false]), [['Final notice', false], ['Final notice', true]])

  // The page scope goes to the helper as it was given, with a wait or without, and a scope that is not one stops here.
  await callTool(rt, 'desktop_ax', { window: 11, in: 'web', offscreen: true, query: 'Final notice', waitMs: 500 })
  assert.deepEqual([helper.of('ax_tree').at(-1)!.in, helper.of('ax_tree').at(-1)!.offscreen, helper.of('ax_tree').at(-1)!.fresh], ['web', true, true])
  await callTool(rt, 'desktop_ax', { window: 11 })
  assert.deepEqual(['in' in helper.of('ax_tree').at(-1)!, 'offscreen' in helper.of('ax_tree').at(-1)!], [false, false], 'a plain read asks for nothing new')
  const sent = helper.of('ax_tree').length
  await assert.rejects(callTool(rt, 'desktop_ax', { window: 11, in: 'page' }), (e: any) => e.code === 'bad_request' && /web/.test(e.message))
  assert.equal(helper.of('ax_tree').length, sent)
  // A batch step takes both, and a slip of a key is named.
  const batch = await callTool(rt, 'desktop_batch', { steps: [{ tool: 'desktop_ax', args: { window: 11, offscreen: true, in: 'web' } }] }) as { ok: boolean }
  assert.equal(batch.ok, true)
  await assert.rejects(callTool(rt, 'desktop_ax', { window: 11, offscren: true }), (e: any) => e.code === 'bad_request' && e.detail.suggestions.offscren === 'offscreen')
  // A word in the place of true is not read as true: the visible part would come back and stand for the whole window.
  const read = helper.of('ax_tree').length
  const said = async (call: Promise<unknown>) => { const e = await refusal(call); assert.equal(e.code, 'bad_request'); return e.message }
  assert.equal(await said(callTool(rt, 'desktop_ax', { window: 11, offscreen: 'yes' })), 'offscreen is true or false, not "yes"')
  assert.equal(await said(callTool(rt, 'desktop_ax', { window: 11, offscreen: 1 })), 'offscreen is true or false, not 1')
  assert.equal(await said(callTool(rt, 'desktop_ax', { window: 11, in: 5 })), 'in is one of web, not 5')
  assert.equal(await said(callTool(rt, 'desktop_batch', { steps: [{ tool: 'desktop_ax', args: { window: 11 } }, { tool: 'desktop_ax', args: { window: 11, offscreen: 'yes' } }] })), 'steps[1]: offscreen is true or false, not "yes"')
  assert.equal(await said(callTool(rt, 'desktop_batch', { steps: [{ tool: 'desktop_ax', args: { window: 11, in: 'page' } }] })), 'steps[0]: in is one of web, not "page"')
  assert.equal(helper.of('ax_tree').length, read, 'nothing was read')
  rt.session.close()
  // The command line holds both the same way, before a helper is asked for anything.
  const usage = async (...argv: string[]) => { const result = await run(...OFF, 'ax', '--window', '11', ...argv); assert.deepEqual([result.code, result.out], [2, ''], argv.join(' ')); return result.err.split('\n')[0] }
  assert.equal(await usage('--offscreen=maybe'), 'clara-screen: --offscreen expects true or false')
  assert.equal(await usage('--offscreen', 'true'), 'clara-screen: --offscreen is a switch and takes no value: write it alone, or write --offscreen=true')
  assert.equal(await usage('--offscreen', 'yes'), 'clara-screen: ax takes no word after it, not yes')
  const scope = await run(...OFF, 'ax', '--window', '11', '--in', 'page')
  assert.deepEqual([scope.code, scope.json?.error?.code, scope.json?.error?.message], [1, 'bad_request', 'in is one of web, not "page"'])

  // A helper from before these reads only the fields it knows: it would read the visible part, or the whole window, and say nothing.
  const old = new ScriptedHelper()
  const oldRt = await createRuntime({ helper: old, policyPath: POLICY })
  await assert.rejects(callTool(oldRt, call.name, call.args), (e: any) =>
    e.code === 'unavailable' && e.retryable === false && e.detail.reason === 'offscreen_unsupported' && e.detail.helperVersion === '1.0.0')
  await assert.rejects(callTool(oldRt, 'desktop_ax', { window: 11, in: 'web' }), (e: any) => e.code === 'unavailable' && e.detail.reason === 'in_unsupported')
  assert.equal(old.of('ax_tree').length, 0, 'nothing was read')
  // Its plain reads carry no count, and none is made up.
  assert.equal('offscreen' in (await callTool(oldRt, 'desktop_ax', { window: 11 }) as object), false)
  oldRt.session.close()
})

test('a read says that its lines carry the state an element is in, and hands those lines on as the helper wrote them', async () => {
  const tool = TOOLS.find(t => t.name === 'desktop_ax')!
  assert.match(tool.description, /A line says the state the app reports: selected, checked \(a menu item\), expanded or collapsed, level=N \(an outline row\), running \(a Dock item\)\./)
  const help = (await run('help')).out
  for (const words of ['a line says the state the app reports, after disabled and focused: selected,', 'checked (menu item), expanded or collapsed, level=2 (outline row), running (Dock)']) assert.ok(help.includes(words), words)

  const helper = new ScriptedHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY })
  const files = [
    'e1 AXOutline "Files" @0,40 400×400',
    '  e2 AXRow "docs" press expanded @0,40 400×20',
    '  e3 AXRow "guide.md" press selected level=1 @0,60 400×20',
    '  e4 AXRow "archive" press collapsed @0,80 400×20',
    '  e5 AXRow "" selected',
    '    e6 AXCell "tides.txt"',
  ].join('\n') + '\n'
  const menu = 'm7 AXMenuItem "Wrap to Page" [shift+cmd+w] cancel,press,pick checked\nm8 AXMenuItem "tides.txt" cancel,press,pick mark="•"\n'
  helper.tree = f => f.menubar ? { text: menu, refs: 2, truncated: false } : { text: files, refs: 6, truncated: false }
  const read = await callTool(rt, 'desktop_ax', { window: 11 }) as Record<string, any>
  assert.deepEqual([read.text, read.refs, read.truncated, read.clipped ?? 0], [files, 6, false, 0], 'a state word is no cut text')
  const bar = await callTool(rt, 'desktop_ax', { window: 11, menubar: true }) as Record<string, any>
  assert.deepEqual([bar.text, bar.refs, bar.clipped ?? 0], [menu, 2, 0])
  rt.session.close()
})

test('a read of the menu bar hands on the dialog that holds its commands back, and the help says what a press by ref answers under one', async () => {
  // A dialog of the app disables most of its menu commands, and a press by ref on a disabled one is refused as
  // disabled, with no window named. The helper names the dialog on its read of the menu bar, which a caller makes to
  // have a ref at all: it is in the answer, so that caller knows where to act first.
  const tool = TOOLS.find(t => t.name === 'desktop_ax')!
  assert.match(tool.description, /A menubar read names in blockedBy the dialog of the app that holds its menu commands back from the window, while one is open: act in that window first\./)
  const help = (await run('help')).out
  for (const words of [
    'blockedBy in its answer names the dialog of the app that holds the menu',
    'a command the dialog left enabled is refused with the reason blocked, in front or not, and the dialog',
    'refused as disabled, like any disabled control, and names no dialog: ax --menubar names it, in blockedBy',
  ]) assert.ok(help.includes(words), words)

  const helper = new ScriptedHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY })
  const dialog = { window: 17, title: 'Save changes?', app: 'Timetable' }
  const menu = 'm5 AXMenuItem "Close" [cmd+w] cancel,press,pick disabled\n'
  let open = true
  // The same field on a read of the window is not taken for one: only a read of the menu bar carries it.
  helper.tree = f => f.menubar ? { text: menu, refs: 1, truncated: false, ...(open ? { blocked_by: dialog } : {}) } : { text: 'e1 AXWindow "Sailings"\n', refs: 1, truncated: false, blocked_by: dialog }
  const bar = await callTool(rt, 'desktop_ax', { window: 11, menubar: true }) as Record<string, any>
  assert.deepEqual([bar.text, bar.blockedBy], [menu, dialog])
  assert.equal('blockedBy' in (await callTool(rt, 'desktop_ax', { window: 11 }) as object), false)
  // In a batch the read is a step that went through: the field is not read as input that another window took.
  const batch = await callTool(rt, 'desktop_batch', { steps: [{ tool: 'desktop_ax', args: { window: 11, menubar: true } }] }) as { ok: boolean; results: { ok: boolean; result: Record<string, any> }[] }
  assert.deepEqual([batch.ok, batch.results.map(r => [r.ok, r.result.blockedBy])], [true, [[true, dialog]]])
  // With the dialog answered the read names none.
  open = false
  assert.equal('blockedBy' in (await callTool(rt, 'desktop_ax', { window: 11, menubar: true }) as object), false)
  rt.session.close()
})

test('a read says how a page attached over DevTools is read, and its answer has the counts it names', async () => {
  // What an agent on MCP is told of a page read. Each sentence is looked for, so that a merge cannot drop one unseen.
  const tool = TOOLS.find(t => t.name === 'desktop_ax')!
  for (const words of [
    'A page attached over DevTools is read as an outline that takes query, role, exactName and maxBytes, in waits too.',
    'Its lines have no ref (refs counts them) and say offscreen outside the viewport.',
    'When it leaves elements out, truncated is true, omitted counts them and its last line says how many.',
  ]) assert.ok(tool.description.includes(words), words)
  const help = (await run('help')).out
  for (const words of ['takes --query, --role, --exact-name and --max-bytes, in waits too. Its lines have no', 'ref (refs counts them) and say offscreen outside the viewport; omitted counts what', '--max-bytes left out']) assert.ok(help.includes(words), words)

  // The tool's answer for a page whose script lists two of five elements.
  const rt = await createRuntime({ helper: new ScriptedHelper(), policyPath: POLICY })
  const page = rt.registry.attachCdp(Object.assign(new CdpBackend({ wsUrl: 'ws://page/1', bundle: 'com.example.browser', title: 'Timetable', webSocket: () => { throw new Error('the fake page has no socket') } }), {
    evaluate: async () => ({ lines: ['a "Sailing 1" 10,10 200x24', 'a "Sailing 2" offscreen 10,640 200x24'], total: 5, cuts: [] }),
    pageInfo: async () => ({ title: 'Timetable', url: 'https://timetable.example/' }), blocker: async () => undefined, viewport: async () => ({ width: 1280, height: 800, scale: 1 }),
  }))
  const read = await callTool(rt, 'desktop_ax', { window: page }) as Record<string, any>
  assert.deepEqual([read.refs, read.omitted, read.truncated], [2, 3, true])
  assert.deepEqual(read.text.split('\n'), ['a "Sailing 1" 10,10 200x24', 'a "Sailing 2" offscreen 10,640 200x24', '… 3 more elements not listed; use query, role or exactName, or raise maxBytes'])
  rt.session.close()
})

test('act on a named target that is not in view finds it past the visible part, scrolls it into view and says so', async () => {
  const line = 'e9 AXButton "Send order" press offscreen\n'
  const press = { act: 'press', window: 11, target: { exactName: 'Send order', role: 'AXButton' } }
  const rig = async () => {
    const helper = new WideHelper()
    helper.tree = f => f.offscreen ? { text: line, refs: 1, unique_ref: 'e9', truncated: false, generation: 1 } : { text: '', refs: 0, truncated: false, generation: 1, offscreen: 5 }
    helper.act = f => ({ method_used: 'ax', ...(f.name === 'scroll_to' ? { visible: true } : {}) })
    return { helper, rt: await createRuntime({ helper, policyPath: POLICY }) }
  }
  const a = await rig()
  const result = await callTool(a.rt, 'desktop_act', press) as Record<string, any>
  assert.deepEqual([result.offscreen, result.scrolledIntoView, result.methodUsed], [true, true, 'ax'])
  assert.deepEqual(a.helper.of('ax_tree').map(t => [t.exact_name, t.role, t.offscreen ?? false, t.fresh]), [['Send order', 'AXButton', false, true], ['Send order', 'AXButton', true, true]])
  assert.deepEqual(a.helper.of('act').map(x => [x.act, x.name, x.target.ref, x.generation]), [['action', 'scroll_to', 'e9', 1], ['press', undefined, 'e9', 1]])
  a.rt.session.close()

  // It cannot scroll itself into view: the press goes to it where it is, and the result says it stayed there.
  const b = await rig()
  b.helper.act = f => {
    if (f.name === 'scroll_to') throw new ScreenRefusal('unavailable', 'button cannot scroll itself into view (no AXScrollToVisible); scroll its container instead', { retryable: false, detail: { helper: true, helperCode: 'failed', reason: 'unsupported_action' } })
    return { method_used: 'ax' }
  }
  const stayed = await callTool(b.rt, 'desktop_act', press) as Record<string, any>
  assert.deepEqual([stayed.offscreen, stayed.scrolledIntoView], [true, false])
  assert.deepEqual(b.helper.of('act').map(x => x.act), ['action', 'press'])
  // A check on it reads where the act found it: a press that was delivered is not called a failure.
  const checked = await callTool(b.rt, 'desktop_act', { ...press, expect: { ax: { exists: true }, waitMs: 0 } }) as Record<string, any>
  assert.deepEqual([checked.ok, checked.verification.outcome, checked.scrolledIntoView], [true, 'verified', false])
  assert.deepEqual(b.helper.of('ax_tree').slice(-1).map(t => [t.exact_name, t.offscreen]), [['Send order', true]])
  b.rt.session.close()

  // It took the scroll and is still outside the window, where a page parks what a person is not meant to see: it is
  // not pressed by its name. The refusal has its line and its ref, and the ref still reaches it.
  const p = await rig()
  p.helper.act = f => ({ method_used: 'ax', ...(f.name === 'scroll_to' ? { effect: 'no_effect', visible: false } : {}) })
  const parked = await refusal(callTool(p.rt, 'desktop_act', press))
  assert.deepEqual([parked.code, parked.retryable], ['stale_ref', false])
  assert.deepEqual(parked.detail, { window: 11, reason: 'out_of_view', matches: 1, candidates: ['e9 AXButton "Send order" press offscreen'], ref: 'e9', offscreen: true, scrolledIntoView: false })
  assert.equal(parked.message, '"Send order" is e9, which is outside the visible part of the window and stayed there when asked to scroll into view. A page parks what a person is not meant to see that way, and one that is slow to scroll shows it a moment later: read the window to tell. That scroll is all that was sent to it, and the act itself was not: if it is the one meant, act on it by its ref.')
  // The scroll went, so `sent` is true, and the words beside it say which input that was.
  assert.equal(parked.sent, true)
  assert.deepEqual(p.helper.of('act').map(x => [x.act, x.name]), [['action', 'scroll_to']])
  const named = await callTool(p.rt, 'desktop_intent', { verb: 'click', window: 11, target: { exactName: 'Send order', role: 'AXButton' } }) as Record<string, any>
  assert.deepEqual([named.ok, named.error.code, named.error.retryable, named.error.detail.reason, named.error.detail.ref, named.error.message], [false, 'not_found', false, 'out_of_view', 'e9', parked.message])
  const byRef = await callTool(p.rt, 'desktop_act', { act: 'press', window: 11, target: 'ref:e9' }) as Record<string, any>
  assert.deepEqual([byRef.error, 'offscreen' in byRef, p.helper.of('act').at(-1)!.act], [undefined, false, 'press'])
  p.rt.session.close()

  // Two of that name outside the window: still no unique target, and the count says where it looked.
  const c = await rig()
  c.helper.tree = f => f.offscreen ? { text: line + 'e12 AXButton "Send order" press offscreen\n', refs: 2, truncated: false, generation: 1 } : { text: '', refs: 0, truncated: false, generation: 1, offscreen: 5 }
  await assert.rejects(callTool(c.rt, 'desktop_act', press), (e: any) => e.code === 'stale_ref' && e.detail.matches === 2 && e.detail.offscreen === true)
  // Their lines come back to choose from, each saying where it is, and the message says why none was pressed.
  const twins = await refusal(callTool(c.rt, 'desktop_act', press))
  assert.equal(twins.message, '2 elements are named "Send order" with role AXButton. Aim at one by its ref.')
  assert.deepEqual(twins.detail?.candidates, ['e9 AXButton "Send order" press offscreen', 'e12 AXButton "Send order" press offscreen'])
  assert.equal(c.helper.of('act').length, 0)
  c.rt.session.close()

  // Nothing was left outside the window, or the first read was cut short: one read, and the refusal as it always was.
  const d = await rig()
  d.helper.tree = () => ({ text: '', refs: 0, truncated: false, generation: 1 })
  await assert.rejects(callTool(d.rt, 'desktop_act', press), (e: any) => e.code === 'stale_ref' && e.detail.matches === 0 && !('offscreen' in e.detail))
  d.helper.tree = () => ({ text: '', refs: 0, truncated: true, generation: 1, offscreen: 5 })
  await assert.rejects(callTool(d.rt, 'desktop_act', press), (e: any) => e.code === 'stale_ref' && e.detail.truncated === true)
  assert.deepEqual(d.helper.of('ax_tree').map(t => t.offscreen ?? false), [false, false])
  d.rt.session.close()

  // In view: no second read, no scroll, no word about it.
  const e = await rig()
  e.helper.tree = () => ({ text: 'e3 AXButton "Send order" press\n', refs: 1, unique_ref: 'e3', truncated: false, generation: 1, offscreen: 5 })
  const near = await callTool(e.rt, 'desktop_act', press) as Record<string, any>
  assert.deepEqual(['offscreen' in near, 'scrolledIntoView' in near, e.helper.of('ax_tree').length, e.helper.of('act').map(x => x.act)], [false, false, 1, ['press']])
  // It came into view between the two reads: found by the second, and already where it should be.
  let reads = 0
  e.helper.tree = () => ++reads === 1 ? { text: '', refs: 0, truncated: false, generation: 1, offscreen: 5 } : { text: 'e3 AXButton "Send order" press\n', refs: 1, unique_ref: 'e3', truncated: false, generation: 1 }
  const arrived = await callTool(e.rt, 'desktop_act', press) as Record<string, any>
  assert.deepEqual(['offscreen' in arrived, e.helper.of('act').map(x => x.act)], [false, ['press', 'press']])
  e.rt.session.close()

  // A bare name on desktop_intent: a button in view that only holds the words gives way to the one of that very name below the fold.
  const g = await rig()
  const weak = 'e3 AXButton "Send order later" press\n'
  g.helper.tree = f => f.offscreen ? { text: weak + line, refs: 2, truncated: false, generation: 1 } : { text: weak, refs: 1, truncated: false, generation: 1, offscreen: 5 }
  const taken = await callTool(g.rt, 'desktop_intent', { verb: 'click', window: 11, target: 'Send order' }) as Record<string, any>
  assert.deepEqual([taken.ok, taken.backendUsed, taken.detail?.ref, taken.detail?.offscreen, taken.detail?.scrolledIntoView], [true, 'ax', 'e9', true, true])
  assert.deepEqual(g.helper.of('ax_tree').map(t => t.offscreen ?? false), [false, true])
  assert.deepEqual(g.helper.of('act').map(x => [x.act, x.target.ref]), [['action', 'e9'], ['press', 'e9']])
  assert.match(TOOLS.find(t => t.name === 'desktop_intent')!.description, /A named target is looked for once past the visible part of the window unless a control of that very name is in view \(an exactName: unless an element in view has it\); one match from a read that fell short comes back as a candidate, and one that stays out of view when asked to scroll there is refused with its ref \(reason out_of_view\)\./)
  g.rt.session.close()
})

test('scroll_to on a named target that is not in view is the one scroll, and a wait that ends with none in view says what lies outside it', async () => {
  const line = 'e9 AXButton "Send order" press offscreen\n'
  const scrollTo = { act: 'action', name: 'scroll_to', window: 11, target: { exactName: 'Send order', role: 'AXButton' } }
  const rig = async (scroll: Record<string, unknown>) => {
    const helper = new WideHelper()
    helper.tree = f => f.offscreen ? { text: line, refs: 1, unique_ref: 'e9', truncated: false, generation: 1 } : { text: '', refs: 0, truncated: false, generation: 1, offscreen: 5 }
    helper.act = () => ({ method_used: 'ax', ...scroll })
    return { helper, rt: await createRuntime({ helper, policyPath: POLICY }) }
  }
  // It came into view: one scroll, the act's own, and its answer as by ref, with where the name was found.
  const a = await rig({ visible: true, effect: 'changed' })
  const shown = await callTool(a.rt, 'desktop_act', scrollTo) as Record<string, any>
  assert.deepEqual([shown.sent, shown.offscreen, shown.scrolledIntoView, shown.visible, shown.effect, shown.found.ref], [true, true, true, true, 'changed', 'e9'])
  assert.deepEqual(a.helper.of('act').map(x => [x.act, x.name, x.target.ref]), [['action', 'scroll_to', 'e9']])
  const byRef = await callTool(a.rt, 'desktop_act', { ...scrollTo, target: 'ref:e9' }) as Record<string, any>
  assert.deepEqual([byRef.sent, byRef.visible, byRef.effect, 'offscreen' in byRef], [true, true, 'changed', false])
  a.rt.session.close()
  // It stayed outside the window: an answer, as by ref, and no refusal for the scroll that was asked for.
  const b = await rig({ visible: false, effect: 'no_effect' })
  const stayed = await callTool(b.rt, 'desktop_act', scrollTo) as Record<string, any>
  assert.deepEqual([stayed.sent, stayed.offscreen, stayed.scrolledIntoView, stayed.visible, stayed.error], [true, true, false, false, undefined])
  assert.deepEqual(b.helper.of('act').map(x => x.name), ['scroll_to'])

  // A wait for the same element to show, by a read of what is in view: its refusal has the count a read answers
  // with, and its words name the wait the tool already takes.
  const wait = { window: 11, exact_name: 'Send order', role: 'AXButton', wait_ms: 0 }
  const none = await refusal(callTool(b.rt, 'desktop_ax', wait))
  assert.deepEqual([none.code, none.retryable, none.detail?.offscreen], ['timeout', true, 5])
  assert.equal(none.message, 'No matching element appeared within the AX wait budget. The last read was of the visible part of the window, and elements lie outside it (offscreen: 5): the same wait with offscreen looks there too.')
  const found = await callTool(b.rt, 'desktop_ax', { ...wait, offscreen: true }) as Record<string, any>
  assert.deepEqual([found.refs, found.text, 'offscreen' in found], [1, line, false])
  // The words are ones the tool list has: the argument is in its schema, and nothing was added to the list for it.
  assert.deepEqual(TOOLS.find(t => t.name === 'desktop_ax')!.inputSchema.properties.offscreen, { type: 'boolean' })
  b.rt.session.close()
})

test('desktop_ax surfaces a sheet parent without reusing its refs or claiming absence', async () => {
  const helper = new ScriptedHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY })
  helper.tree = () => ({ text: '', refs: 0, sheet_in_parent_window: 42 })
  const result = await callTool(rt, 'desktop_ax', { window: 11 }) as any
  assert.deepEqual([result.window, result.refs, result.sheetInParentWindow], [11, 0, 42])
  await assert.rejects(callTool(rt, 'desktop_ax', { window: 11, role: 'button', waitMs: 0 }),
    (e: ScreenRefusal) => e.code === 'no_window' && e.detail?.sheetInParentWindow === 42)
  const checked = await callTool(rt, 'desktop_act', { act: 'keys', keys: ['tab'], window: 11,
    expect: { ax: { exactName: 'OK', exists: false }, waitMs: 0 } }) as any
  assert.equal(checked.verification.outcome, 'inconclusive')
  assert.ok(helper.of('ax_tree').every(f => f.window === 11))
  await rt.session.close()
})

test('unchanged AX column headers fail acts and intents without retrying a possible sort', async () => {
  const helper = new ScriptedHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY })
  helper.act = () => ({ method_used: 'ax', effect: 'no_effect', column_header: true })
  for (const [tool, args] of [['desktop_act', { act: 'press' }], ['desktop_intent', { verb: 'click' }]] as const) {
    const result = await callTool(rt, tool, { window: 11, target: 'ref:e3', ...args }) as any
    assert.equal(toolFailed(tool, result), true)
    assert.equal(result.error.code, 'no_effect')
  }
  assert.equal(helper.of('act').length, 2)
  helper.act = () => ({ method_used: 'ax', effect: 'changed', column_header: true })
  assert.equal(toolFailed('desktop_act', await callTool(rt, 'desktop_act', { window: 11, act: 'press', target: 'ref:e3' })), false)
  await rt.session.close()
})

test('a press that may have happened stops a batch at its intent after one input, and an act names the same doubt', async () => {
  const helper = new ScriptedHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY })
  // What the helper answers when the app returned an error to a press and nothing visible changed.
  helper.act = f => {
    if (f.act !== 'press') return { method_used: f.method ?? 'auto' }
    throw refusalFromHelper({ error: 'failed', detail: 'press failed (AXError -25204); it may have happened, so read the element before retrying', retryable: false, reason: 'delivery_unknown' })
  }
  const steps = [{ tool: 'desktop_intent', args: { verb: 'click', window: 11, target: 'ref:e3' } }, { tool: 'desktop_act', args: { act: 'type', window: 11, text: 'after' } }]
  const halted = await callTool(rt, 'desktop_batch', { steps }) as any
  assert.deepEqual([halted.ok, halted.completed, halted.failedAt, halted.stopped, halted.results.length], [false, 0, 0, true, 1])
  const click = halted.results[0].result
  assert.deepEqual([click.ok, click.triedBackends, click.error.retryable, click.error.detail.reason], [false, ['ax'], false, 'delivery_unknown'])
  assert.match(click.error.message, /^The click may have happened: ax sent it once and it was not confirmed\. No other route was tried\./)
  assert.deepEqual(helper.of('act').map(a => a.act), ['press'], 'no click by another route, and the step after it never ran')
  // The same press sent as an act carries the reason too, so a caller need not read the words.
  await assert.rejects(callTool(rt, 'desktop_act', { window: 11, act: 'press', target: 'ref:e3', method: 'ax' }),
    (e: unknown) => e instanceof ScreenRefusal && e.retryable === false && e.detail?.reason === 'delivery_unknown')
  await rt.session.close()
})

test('clipboard CLI, MCP and API share authorization, leases, results and redaction', async t => {
  const auditPath = join(scratch, 'clipboard-audit')
  const { helper, rt } = await runtime({ profile: 'unattended', auditPath })
  t.after(() => rt.session.close())
  const original = helper.request.bind(helper)
  helper.request = async (op, fields) => {
    const result = await original(op, fields)
    if (op !== 'clipboard') return result
    if (fields?.action === 'write') throw refusalFromHelper({ error: 'failed', detail: 'private value', restoration: 'notRequested', clipboard_code: 'writeFailed', retryable: true })
    return { text: 'private value', types: ['plain'], restoration: fields?.action === 'copy' ? 'restored' : 'notRequested' }
  }
  const call = toolCall(['clipboard', 'read'], { types: true })
  assert.deepEqual(call, { name: 'desktop_clipboard', args: { action: 'read', includeTypes: true } })
  const reply = await new McpServer(rt).handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: call.name, arguments: call.args } })
  assert.deepEqual((reply!.result as any).structuredContent, { text: 'private value', types: ['plain'], restoration: 'notRequested' })
  await assert.rejects(callTool(rt, call.name, { action: 'copy', window: 12 }), refusedAs('look_only'))
  await assert.rejects(callTool(rt, call.name, { action: 'copy', window: 11, keys: ['cmd+x'] }), refusedAs('bad_request'))
  const copy = await rt.session.clipboard(rt.caller, { action: 'copy', window: 11 })
  assert.equal(copy.restoration, 'restored')
  assert.equal(helper.of('lease_set').length, 1)
  assert.equal(helper.of('clipboard')[1]?.lease, helper.of('lease_set')[0]?.lease)
  await assert.rejects(callTool(rt, call.name, { action: 'write', text: 'private value' }), e =>
    e instanceof ScreenRefusal && e.retryable === false && e.detail?.restoration === 'notRequested' && !JSON.stringify(e.toJSON()).includes('private value'))
  assert.equal(helper.of('clipboard').length, 3)
  assert.doesNotMatch(readFileSync(auditPath, 'utf8'), /private value/)
  const denied = await run('clipboard', 'write', '--text', 'private value', '--profile', 'readonly', ...OFF)
  assert.equal(denied.json.error.code, 'policy_denied')
  assert.doesNotMatch(denied.out + denied.err, /private value/)
})

test('clipboard changes survive compact acts and native refusals', async t => {
  const { helper, rt } = await runtime()
  t.after(() => rt.session.close())
  const original = helper.request.bind(helper)
  helper.request = async (op, fields) => ({ ...await original(op, fields), ...(op === 'act' ? { clipboard_changed: true, restoration: 'restored' } : {}) })
  const batch = await callTool(rt, 'desktop_batch', { compact: true, steps: [{ tool: 'desktop_act', args: { window: 11, act: 'type', text: 'fixture' } }] }) as any
  assert.equal(batch.results[0].result.clipboardChanged, true)
  assert.equal(batch.results[0].result.restoration, 'restored')
  assert.equal(batch.results[0].result.raw, undefined)
  assert.equal(refusalFromHelper({ error: 'failed', clipboard_changed: true }).detail?.clipboardChanged, true)
})

test('an act says each thing once: raw keeps only what no field says, and a compact step leaves out only what another field says', async t => {
  const { helper, rt } = await runtime()
  t.after(() => rt.session.close())
  const original = helper.request.bind(helper)
  let said: Record<string, unknown> = {}
  helper.request = async (op, fields) => ({ ...await original(op, fields), ...(op === 'act' ? said : {}) })
  const type = { window: 11, act: 'type', text: 'Harbour 07:40', confirm: true }
  // A typed field the helper had to paste into, as it answers on the socket: its request id and ok, then the act.
  said = {
    id: 7, ok: true, method_used: 'ax_menu', generation: 4, took_focus: false, effect: 'changed', restoration: 'restored', clipboard_changed: true,
    fallback: 'paste', menu_item: 'Edit > Paste', confirmed: 'return', focused_at_confirm: true, focus_click: true, raised: true, picked: 'textfield "Departs"',
  }
  const receipt = {
    restoration: 'restored', clipboardChanged: true, methodUsed: 'ax_menu', generation: 4, tookFocus: false, effect: 'changed',
    raised: true, confirmed: 'return', focusedAtConfirm: true, fallback: 'paste', focusClick: true, menuItem: 'Edit > Paste', picked: 'textfield "Departs"', sent: true,
  }
  assert.deepEqual(await callTool(rt, 'desktop_act', type), receipt)
  const reply = await new McpServer(rt).handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'desktop_act', arguments: type } })
  assert.deepEqual((reply!.result as any).structuredContent, receipt)
  assert.deepEqual(JSON.parse((reply!.result as any).content[0].text), receipt)
  const steps = [{ tool: 'desktop_act', args: type }]
  for (const compact of [true, false]) {
    const batch = await callTool(rt, 'desktop_batch', { compact, steps }) as any
    assert.deepEqual(batch.results[0].result, receipt)
  }

  // A key from a newer helper has no field yet, and a field that says something else does not stand in for its key.
  said = { method_used: 'ax', effect: 'changed', window_title: 'Timetable (edited)', settle_passes: 2, repaired: 'twice' }
  assert.deepEqual(await callTool(rt, 'desktop_act', { window: 11, act: 'press', target: 'ref:e3' }), {
    methodUsed: 'ax', effect: 'unknown', windowTitle: 'Timetable (edited)', incidentalChange: true, sent: true, raw: { effect: 'changed', settle_passes: 2, repaired: 'twice' },
  })

  // Keys through the menu bar: the items pressed, and the one item a single combination matched.
  said = { method_used: 'ax_menu', menu_item: 'Edit > Undo', matched_menu: 'Edit > Undo' }
  assert.deepEqual(await callTool(rt, 'desktop_act', { window: 11, act: 'keys', keys: ['cmd+z'] }), { methodUsed: 'ax_menu', menuItem: 'Edit > Undo', matchedMenu: 'Edit > Undo', sent: true })
  said = { method_used: 'event', menu_item: 'Edit > Copy', menu_items: ['Edit > Copy', null] }
  assert.deepEqual(await callTool(rt, 'desktop_act', { window: 11, act: 'keys', keys: ['cmd+c', 'tab'] }), { methodUsed: 'event', menuItem: 'Edit > Copy', menuItems: ['Edit > Copy', null], sent: true })

  // A compact step says once what the helper says twice. A click by point that was pressed through accessibility
  // names its element as picked, a line, and as acted: acted stays. A picked that is not that element's line is kept.
  const brief = async (args: object) => (await callTool(rt, 'desktop_batch', { compact: true, steps: [{ tool: 'desktop_act', args }] }) as any).results[0].result
  const click = { window: 11, act: 'click', target: 'point:200,120' }
  const long = 'Add the 07:40 tram to Harbour Island from the depot'
  for (const [acted, picked, again] of [
    [{ role: 'button', label: 'Add tram' }, 'button "Add tram"', true],
    // A window button with no label of its own: acted says what it does. A label the helper cut, and one it wrote on a line.
    [{ role: 'button', label: 'close' }, 'button', true],
    [{ role: 'link', label: long }, `link "${long.slice(0, 40)}…"`, true],
    [{ role: 'cell', label: 'Platform "B"\nnorth' }, `cell "Platform 'B' north"`, true],
    // Another label, another role, and an ellipsis that is the label's own: forty characters come before a cut.
    [{ role: 'button', label: 'Add tram' }, 'button "Add bus"', false],
    [{ role: 'button', label: 'Add tram' }, 'row "Add tram"', false],
    [{ role: 'button', label: 'Add tram' }, 'button "Add…"', false],
  ] as const) {
    said = { method_used: 'ax', effect: 'changed', acted, picked }
    const whole = { methodUsed: 'ax', effect: 'changed', acted, picked, sent: true }
    assert.deepEqual(await callTool(rt, 'desktop_act', click), whole, picked)
    assert.deepEqual((await callTool(rt, 'desktop_batch', { steps: [{ tool: 'desktop_act', args: click }] }) as any).results[0].result, whole, picked)
    assert.deepEqual(await brief(click), { methodUsed: 'ax', effect: 'changed', acted, ...(again ? {} : { picked }), sent: true }, picked)
  }
  // One key combination names its menu item as menuItem and as matchedMenu: matchedMenu stays. Several do not.
  said = { method_used: 'ax_menu', menu_item: 'Edit > Undo', matched_menu: 'Edit > Undo' }
  assert.deepEqual(await brief({ window: 11, act: 'keys', keys: ['cmd+z'] }), { methodUsed: 'ax_menu', matchedMenu: 'Edit > Undo', sent: true })
  said = { method_used: 'ax_menu', menu_item: 'Edit > Undo; Edit > Redo', matched_menu: 'Edit > Undo' }
  assert.deepEqual(await brief({ window: 11, act: 'keys', keys: ['cmd+z'] }), { methodUsed: 'ax_menu', menuItem: 'Edit > Undo; Edit > Redo', matchedMenu: 'Edit > Undo', sent: true })
  said = { method_used: 'event', menu_item: 'Edit > Undo', menu_items: ['Edit > Undo', null] }
  assert.deepEqual(await brief({ window: 11, act: 'keys', keys: ['cmd+z', 'tab'] }), { methodUsed: 'event', menuItem: 'Edit > Undo', menuItems: ['Edit > Undo', null], sent: true })

  // An element asked to scroll itself into view: whether it is in the window now, also when it is not.
  const scrollTo = { window: 11, act: 'action', name: 'scroll_to', target: 'ref:e3' }
  for (const visible of [true, false]) {
    said = { method_used: 'ax', effect: 'changed', visible }
    assert.deepEqual(await callTool(rt, 'desktop_act', scrollTo), { methodUsed: 'ax', effect: 'changed', visible, sent: true })
    const batch = await callTool(rt, 'desktop_batch', { compact: true, steps: [{ tool: 'desktop_act', args: scrollTo }] }) as any
    assert.equal(batch.results[0].result.visible, visible)
  }
})

test('a megabyte label of the element an act acted on comes back as 512 bytes and a count, for an act, an intent and a batch step, and raw does not say it again', async t => {
  const { helper, rt } = await runtime()
  t.after(() => rt.session.close())
  const label = 'Sailing '.repeat(131_072)
  const held = { role: 'button', label: 'Sailing '.repeat(64), labelLeft: 1_048_576 - 512 }
  // The helper names the element whole, and beside it the line of the element it pressed, which it cuts itself.
  const picked = `button "${label.slice(0, 40)}…"`
  const original = helper.request.bind(helper)
  helper.request = async (op, fields) => ({ ...await original(op, fields), ...(op === 'act' ? { method_used: 'ax', effect: 'changed', acted: { role: 'button', label }, picked } : {}) })
  const click = { window: 11, act: 'click', target: 'point:200,120' }, tap = { verb: 'click', window: 11, target: 'Save' }
  // `raw` holds what no field says. The element is said once, held, and not again there at its whole length.
  assert.deepEqual(await callTool(rt, 'desktop_act', click), { methodUsed: 'ax', effect: 'changed', sent: true, acted: held, picked })
  const intent = await callTool(rt, 'desktop_intent', tap) as { ok: boolean; detail: Record<string, unknown> }
  assert.deepEqual([intent.ok, intent.detail.acted], [true, held])
  // A compact step still leaves out the line that names the same element: the held label begins as the line does.
  const batch = await callTool(rt, 'desktop_batch', { compact: true, steps: [{ tool: 'desktop_act', args: click }, { tool: 'desktop_intent', args: tap }] }) as any
  assert.deepEqual([batch.ok, batch.results[0].result, batch.results[1].result.detail.acted], [true, { methodUsed: 'ax', effect: 'changed', sent: true, acted: held }, held])
  // Over MCP each of the three answers is a few kilobytes, where it was over a megabyte.
  const server = new McpServer(rt)
  for (const [name, args] of [['desktop_act', click], ['desktop_intent', tap], ['desktop_batch', { steps: [{ tool: 'desktop_act', args: click }] }]] as const) {
    const reply = (await server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }))!
    const size = Buffer.byteLength(JSON.stringify(reply))
    assert.ok(size < 8_192, `${name}: ${size} bytes`)
  }
})

test('an act and an intent say whether input went into the app wherever they answer: the tool, the MCP reply, a batch step, and a refusal beside retryable', async t => {
  const helper = new ScriptedHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY, caller: 'tester', shotsPath: 'off' })
  t.after(() => rt.session.close())
  const press = { act: 'press', window: 11, target: 'ref:e3' }
  const type = { act: 'type', window: 11, target: 'ref:e3', text: 'Pier 9' }
  const over = async (name: string, args: object) => (await new McpServer(rt).handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }))!.result as { isError: boolean; structuredContent: any; content: { text: string }[] }
  const covered = () => refusalFromHelper({ ok: false, error: 'needs_foreground', detail: 'the window is covered; nothing was sent', retryable: true, input_sent: false })

  // The helper says it and the act says it once: `raw` does not repeat what `sent` says.
  helper.act = () => ({ method_used: 'ax', effect: 'changed', input_sent: true })
  const pressed = await callTool(rt, 'desktop_act', press) as Record<string, unknown>
  assert.deepEqual([pressed.sent, pressed.raw], [true, undefined])
  // A state verb that found things as wanted sent nothing.
  helper.act = () => ({ method_used: 'ax', effect: 'no_effect', already: true, checked: true, input_sent: false })
  const already = await callTool(rt, 'desktop_act', { act: 'action', name: 'check', window: 11, target: 'ref:e3' }) as Record<string, unknown>
  assert.deepEqual([already.sent, already.already, already.raw], [false, true, undefined])
  // A helper that does not say is read by what it answered, and the same field carries it.
  helper.act = () => ({ method_used: 'ax', effect: 'changed' })
  assert.equal((await callTool(rt, 'desktop_act', press) as Record<string, unknown>).sent, true)
  const reply = await over('desktop_act', press)
  assert.deepEqual([reply.isError, reply.structuredContent.sent, JSON.parse(reply.content[0]!.text).sent], [false, true, true])

  // A refusal says it beside retryable, and the two are not the same: this act had begun and typed three characters,
  // and the next one had begun and typed none.
  helper.act = () => { throw refusalFromHelper({ ok: false, error: 'user_active', detail: 'The user is using this window', retryable: false, typed_chars: 3, input_sent: true }) }
  const cut = await over('desktop_act', type)
  assert.deepEqual([cut.isError, cut.structuredContent.error.code, cut.structuredContent.error.retryable, cut.structuredContent.error.sent, cut.structuredContent.error.detail.typedChars], [true, 'user_active', false, true, 3])
  assert.deepEqual([Object.keys(cut.structuredContent.error).slice(0, 4), JSON.parse(cut.content[0]!.text).error.sent], [['code', 'message', 'retryable', 'sent'], true])
  helper.act = () => { throw refusalFromHelper({ ok: false, error: 'user_active', detail: 'The user is using this window', retryable: false, input_sent: false }) }
  const none = (await over('desktop_act', type)).structuredContent.error
  assert.deepEqual([none.code, none.retryable, none.sent], ['user_active', false, false])

  // Refused by the tool itself, before the session was asked: nothing was sent, and it says so in the same field.
  const acts = helper.of('act').length
  for (const [name, args] of [['desktop_act', { ...press, colour: 'red' }], ['desktop_act', { act: 'smash', window: 11 }], ['desktop_intent', { verb: 'fly', window: 11 }], ['desktop_intent', { verb: 'click', window: 11 }]] as const) {
    const refused = await refusal(callTool(rt, name, args))
    assert.deepEqual([refused.code, refused.sent], ['bad_request', false], JSON.stringify(args))
  }
  assert.equal(helper.of('act').length, acts)
  // A read is not an act: its refusal says nothing of input.
  const read = await refusal(callTool(rt, 'desktop_ax', {}))
  assert.deepEqual([read.sent, 'sent' in read.toJSON()], [undefined, false])

  // An intent says it at the top of its result, for all of its routes, and not inside its error.
  helper.act = f => ({ method_used: f.method ?? 'auto', input_sent: true })
  const clicked = await callTool(rt, 'desktop_intent', { verb: 'click', window: 11, target: 'Save' }) as Record<string, unknown>
  assert.deepEqual([clicked.ok, clicked.sent], [true, true])
  helper.act = () => { throw covered() }
  const unsent = await over('desktop_intent', { verb: 'click', window: 11, target: 'Save' })
  assert.deepEqual([unsent.isError, unsent.structuredContent.ok, unsent.structuredContent.sent, 'sent' in unsent.structuredContent.error], [true, false, false, false])

  // Each act or intent of a batch says it for itself, compact or not: on its result, or on its error when it was
  // refused. A step that the batch refuses before its tool is called (the window it was to act in never opened)
  // sent nothing, and a read has no such field.
  helper.act = f => { if (f.act === 'type') throw covered(); return { method_used: 'ax', effect: 'changed', input_sent: true } }
  const steps = [
    { tool: 'desktop_act', args: press }, { tool: 'desktop_act', args: { act: 'type', window: 11, text: 'Pier 9' } },
    { tool: 'desktop_act', args: { act: 'type', window: '$opened', text: 'Berth 4' } }, { tool: 'desktop_ax', args: { window: 11 } },
  ]
  for (const compact of [true, false]) {
    const batch = await callTool(rt, 'desktop_batch', { compact, continueOnError: true, steps }) as { results: { ok: boolean; result?: Record<string, unknown>; error?: Record<string, unknown> }[] }
    assert.deepEqual(batch.results.map(r => [r.ok, r.result?.sent, r.error?.code, r.error?.sent]), [
      [true, true, undefined, undefined], [false, undefined, 'needs_foreground', false], [false, undefined, 'bad_request', false], [true, undefined, undefined, undefined],
    ], `compact ${compact}`)
    assert.equal(batch.results[2]!.error!.message, 'The opening step failed')
  }

  // A minimized window's refusal is made again with the call that restores it, and still says what the first one said.
  rt.session.act = async () => { throw new ScreenRefusal('minimized', 'window 11 is minimized', { sent: true }) }
  const minimized = await refusal(callTool(rt, 'desktop_act', press))
  assert.deepEqual([minimized.code, minimized.sent], ['minimized', true])
})

test('an act\'s reply says where its time went once, a compact step leaves it out, and what each reply grows by is counted', async t => {
  const { helper, rt } = await runtime()
  t.after(() => rt.session.close())
  const original = helper.request.bind(helper)
  // What the helper says beside its plain reply to an op.
  const says: Record<string, Record<string, unknown>> = {}
  helper.request = async (op, fields) => ({ ...await original(op, fields), ...says[op] })
  const press = { window: 11, act: 'press', target: 'ref:e3' }
  const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v))
  // An ordinary press as the helper answers it: the six stages of its time and their sum.
  const stages = { checks: 3, glide: 87, baselines: 2, input: 12, settle: 200, evidence: 5, total: 309 }
  const answer = { id: 7, ok: true, method_used: 'ax', generation: 4, took_focus: false, effect: 'changed', input_sent: true }
  const receipt = { methodUsed: 'ax', generation: 4, tookFocus: false, effect: 'changed', sent: true }
  says.act = { ...answer, timing: stages }
  const result = await callTool(rt, 'desktop_act', press) as any
  const { timing, ...rest } = result
  // Said once: the field holds all that the helper's timing does, so raw has nothing left to say.
  assert.deepEqual(rest, receipt)
  const { call, ...own } = timing
  assert.deepEqual(own, stages)
  assert.deepEqual(Object.keys(timing), ['checks', 'glide', 'baselines', 'input', 'settle', 'evidence', 'total', 'call'])
  assert.ok(Number.isSafeInteger(call) && call >= 0, 'the whole call, on the clock of this run')

  // The bytes it adds to a reply, for this press with a whole call of 320 ms: 107 as JSON, which is what the CLI
  // prints. Over MCP a result goes twice, as structuredContent and as text, and in the text each quote takes a
  // byte more: 107 and 125. Never more than eight whole numbers as large as a number holds exactly.
  const grows = (timing: object): [number, number] => [bytes({ ...receipt, timing }) - bytes(receipt), bytes(JSON.stringify({ ...receipt, timing })) - bytes(JSON.stringify(receipt))]
  assert.deepEqual(grows({ ...stages, call: 320 }), [107, 125])
  assert.deepEqual(grows(Object.fromEntries(Object.keys(timing).map(key => [key, Number.MAX_SAFE_INTEGER]))), [219, 237])
  // And so a real reply over MCP grows, beside the same one from a helper that says no timing.
  const server = new McpServer(rt)
  const sent = async () => (await server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'desktop_act', arguments: press } }))!
  const withTiming = await sent()
  const twice = grows((withTiming.result as any).structuredContent.timing)
  says.act = answer
  const without = await sent()
  assert.deepEqual((without.result as any).structuredContent, receipt, 'a helper from before timing: the reply is what it was')
  assert.equal(bytes(withTiming) - bytes(without), twice[0] + twice[1])

  // A key a newer helper adds to its timing has no place in the field, so raw keeps the helper's own and it still arrives.
  says.act = { ...answer, timing: { ...stages, passes: 2 } }
  const newer = await callTool(rt, 'desktop_act', press) as any
  assert.deepEqual([Object.keys(newer.timing).length, newer.raw], [8, { timing: { ...stages, passes: 2 } }])
  // The front handed back for an earlier act is one more number, in the order it happened. It is said once: the
  // field holds all of the helper's timing, so raw has nothing left. Such an act's reply grows by 15 bytes more
  // as JSON and 17 in the text, and never by more than nine whole numbers.
  says.act = { ...answer, timing: { ...stages, handback: 150, total: 459 } }
  const handed = await callTool(rt, 'desktop_act', press) as any
  assert.deepEqual([Object.keys(handed.timing), 'raw' in handed], [['checks', 'glide', 'handback', 'baselines', 'input', 'settle', 'evidence', 'total', 'call'], false])
  assert.deepEqual(grows({ ...handed.timing, call: 470 }), [122, 142])
  assert.deepEqual(grows(Object.fromEntries(Object.keys(handed.timing).map(key => [key, Number.MAX_SAFE_INTEGER]))), [247, 267])
  // Stage times that are not whole: no field, and raw says what came.
  says.act = { ...answer, timing: { ...stages, settle: 199.5 } }
  assert.deepEqual(await callTool(rt, 'desktop_act', press), { ...receipt, raw: { timing: { ...stages, settle: 199.5 } } })

  // A compact step leaves timing out with the raw data. The step still says how long it took.
  says.act = { ...answer, timing: stages }
  const step = async (compact: boolean) => (await callTool(rt, 'desktop_batch', { compact, steps: [{ tool: 'desktop_act', args: press }] }) as any).results[0]
  const brief = await step(true), whole = await step(false)
  assert.deepEqual(brief.result, receipt)
  assert.equal(typeof brief.ms, 'number')
  assert.deepEqual([Object.keys(whole.result.timing).length, 'raw' in whole.result], [8, false])
  // An act the helper answered that then missed its check is no success: its step keeps timing, compact or not.
  const missed = (await callTool(rt, 'desktop_batch', { compact: true, steps: [{ tool: 'desktop_act', args: { ...press, expect: { ax: { exactName: 'No such control', exists: true }, waitMs: 1 } } }] }) as any).results[0]
  assert.deepEqual([missed.ok, missed.result.ok, Object.keys(missed.result.timing).length], [false, false, 8])

  // A read and a look say what they cost, two whole numbers each: 22 and 23 bytes here. A helper that says
  // neither leaves both replies as they were.
  const plainRead = await callTool(rt, 'desktop_ax', { window: 11 }) as any
  const plainLook = await callTool(rt, 'desktop_look', { window: 11, image: false }) as any
  assert.deepEqual([Object.keys(plainRead), Object.keys(plainLook).sort()], [['window', 'text', 'refs', 'truncated', 'generation'], ['generation', 'path', 'scale', 'shot', 'size', 'window']])
  says.ax_tree = { ms: 41, visited: 312 }
  says.capture = { ms: 58, bytes: 184_320 }
  const read = await callTool(rt, 'desktop_ax', { window: 11 }) as any
  assert.deepEqual(read, { ...plainRead, ms: 41, visited: 312 })
  assert.equal(bytes(read) - bytes(plainRead), 22)
  const look = await callTool(rt, 'desktop_look', { window: 11, image: false }) as any
  const { ms, bytes: size, ...picture } = look
  assert.deepEqual([ms, size, Object.keys(picture).sort()], [58, 184_320, Object.keys(plainLook).sort()])
  assert.equal(bytes(look) - bytes(picture), 23)
})

test('clipboard copy stops at a refused lease and never replays a lost reply', async t => {
  const { helper, rt } = await runtime({ profile: 'unattended' })
  t.after(() => rt.session.close())
  const original = helper.request.bind(helper)
  let deny = true
  helper.request = async (op, fields) => {
    const reply = await original(op, fields)
    if (op === 'lease_set' && deny) throw new ScreenRefusal('not_leased', 'busy')
    if (op === 'clipboard') throw new ScreenRefusal('timeout', 'lost', { retryable: true })
    return reply
  }
  const copy = () => rt.session.clipboard(rt.caller, { action: 'copy', window: 11 })
  await assert.rejects(copy(), refusedAs('not_leased'))
  assert.equal(helper.of('clipboard').length, 0)
  deny = false
  await assert.rejects(copy(), error => error instanceof ScreenRefusal && error.code === 'timeout' && error.retryable === false)
  assert.equal(helper.of('clipboard').length, 1)
  assert.equal(helper.of('act').length, 0)
})

test('a clipboard request whose reply was lost still says to read the clipboard first', async t => {
  // Through the real port: the write is taken and the connection drops before the receipt.
  const lossy = await lossyHelper()
  const real = await createRuntime({ socket: lossy.path, policyPath: POLICY, caller: 'tester', profile: 'unattended' })
  t.after(async () => { await real.session.close(); await lossy.close() })
  const refused = (code: string, message: string) => (e: unknown) => e instanceof ScreenRefusal && e.code === code && e.message === message
    && e.retryable === false && e.detail?.reason === 'delivery_unknown' && !JSON.stringify(e.toJSON()).includes('Harbour Island')
  await assert.rejects(callTool(real, 'desktop_clipboard', { action: 'write', text: 'Harbour Island' }),
    refused('unavailable', 'Clipboard operation failed. It may have taken effect: read the clipboard before sending it again'))
  assert.deepEqual(lossy.took, ['clipboard Harbour Island'])

  // A helper that went quiet is still there, so the copy may not be over.
  const { helper, rt } = await runtime({ profile: 'unattended' })
  t.after(() => rt.session.close())
  const original = helper.request.bind(helper)
  helper.request = async (op, fields) => {
    const reply = await original(op, fields)
    if (op === 'clipboard') throw new ScreenRefusal('timeout', 'Clara Screen did not answer clipboard within 30 s. Harbour Island', { retryable: false, detail: { reason: 'delivery_unknown', op: 'clipboard' } })
    return reply
  }
  await assert.rejects(rt.session.clipboard(rt.caller, { action: 'copy', window: 11 }),
    refused('timeout', 'Clipboard operation failed. It may still be running or may have taken effect: read the clipboard before sending it again'))
})

test('clipboard write only returns a receipt and a flag-shaped value stays literal', async t => {
  const { helper, rt } = await runtime({ profile: 'unattended' })
  t.after(() => rt.session.close())
  const original = helper.request.bind(helper)
  helper.request = async (op, fields) => ({ ...await original(op, fields), restoration: 'notRequested', clipboard_changed: true, text: 'discard' })
  assert.deepEqual(runtimeOptionsFromArgv(['clipboard', 'write', '--text', '--caller=sample']), {})
  const call = toolCall(['clipboard', 'write'], { text: '--caller=sample' })
  assert.deepEqual(await callTool(rt, call.name, call.args), { restoration: 'notRequested', clipboardChanged: true })
  assert.equal(helper.of('clipboard')[0]?.text, '--caller=sample')
})

// Strict arguments

/** One ordinary call of each tool, to add a key to that its schema does not list. */
const PLAIN: Record<string, Record<string, unknown>> = {
  desktop_intent: { verb: 'click', window: 11, target: 'Save' }, desktop_windows: {}, desktop_window: { window: 11, x: 5 }, desktop_look: { window: 11 },
  desktop_ax: { window: 11 }, desktop_act: { act: 'press', window: 11, target: 'ref:e3' }, desktop_vla: { window: 11, instruction: 'Click Save' },
  desktop_open: { app: 'Timetable' }, desktop_quit: { app: 'Timetable' }, desktop_batch: { steps: [{ tool: 'desktop_health' }] },
  desktop_cdp: { window: 11, method: 'Page.reload' }, desktop_lease: { action: 'hold', window: 11 }, desktop_health: {}, desktop_policy: {},
  desktop_clipboard: { action: 'read' }, desktop_read_text: { window: 11 },
}
// No app by any name: a call that should have been refused never starts or stops a real one.
const noApps = { launcher: { bundleOf: async () => undefined, launch: async () => {} } }
const refusal = (call: Promise<unknown>): Promise<ScreenRefusal> => call.then(() => assert.fail('the call was not refused'), (e: unknown) => { assert.ok(e instanceof ScreenRefusal, String(e)); return e })

for (const tool of TOOLS) test(`${tool.name} refuses a key its schema does not list, before the helper hears of the call or a lease is taken`, async () => {
  const { helper, rt } = await runtime(noApps)
  const accepted = Object.keys(tool.inputSchema.properties)
  assert.equal(tool.inputSchema.additionalProperties, false, 'a client that validates is told too')
  assert.ok(PLAIN[tool.name], 'a new tool needs an ordinary call above')
  const args = { ...PLAIN[tool.name], colour: 'red' }
  const refused = await refusal(callTool(rt, tool.name, args))
  // An act and an intent say of every refusal whether input went out, and none did here.
  const unsent = tool.name === 'desktop_act' || tool.name === 'desktop_intent' ? { sent: false } : {}
  assert.deepEqual(refused.toJSON(), { code: 'bad_request', message: `${tool.name} does not take colour. It takes ${accepted.join(', ')}`, ...unsent, detail: { unknown: ['colour'], suggestions: {} } })
  const reply = await new McpServer(rt).handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool.name, arguments: args } })
  assert.deepEqual([(reply!.result as any).isError, (reply!.result as any).structuredContent.error], [true, refused.toJSON()])
  assert.deepEqual([helper.calls, rt.session.leases.all()], [[], []])
  // Without the stray key it is an ordinary call: no key of its own is refused, and the helper hears of it unless
  // it only shows the rules, names an app there is none of, or needs a permission this profile does not give.
  const error = await callTool(rt, tool.name, PLAIN[tool.name]).then(() => undefined, (e: unknown) => e)
  assert.equal((error as ScreenRefusal | undefined)?.detail?.unknown, undefined)
  assert.equal(helper.calls.length > 0, !['desktop_open', 'desktop_quit', 'desktop_policy', 'desktop_clipboard'].includes(tool.name))
  await rt.session.close()
})

test('arguments that are not an object are refused, not read as none', async () => {
  const { helper, rt } = await runtime(noApps)
  const call = async (params: object) => (await new McpServer(rt).handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params }))!.result as any
  for (const args of [['Timetable'], 'Timetable', 7]) {
    const result = await call({ name: 'desktop_windows', arguments: args })
    assert.deepEqual([result.isError, result.structuredContent.error.code, result.structuredContent.error.message], [true, 'bad_request', 'desktop_windows takes its arguments as an object'], JSON.stringify(args))
  }
  const cli = await run(...OFF, 'call', 'desktop_windows', '--args', '["Timetable"]', '--compact')
  assert.deepEqual([cli.code, cli.json.error.message], [1, 'desktop_windows takes its arguments as an object'])
  assert.equal(helper.calls.length, 0)
  // None at all is still none.
  for (const params of [{ name: 'desktop_windows' }, { name: 'desktop_windows', arguments: null }]) assert.equal((await call(params)).isError, false)
  assert.deepEqual(helper.calls.map(c => c.op), ['windows', 'windows'])
  await rt.session.close()
})

test('a refusal names the key plainly meant: a typo, another spelling, an aim beside target, the other tool\'s word', async () => {
  const { helper, rt } = await runtime(noApps)
  const meant = async (tool: string, args: Record<string, unknown>) => (await refusal(callTool(rt, tool, args))).detail?.suggestions
  assert.deepEqual(await meant('desktop_windows', { apps: 'Timetable' }), { apps: 'app' })
  assert.deepEqual(await meant('desktop_windows', { app: 'Mail', on_screen_only: true }), { on_screen_only: 'onScreenOnly' })
  assert.deepEqual(await meant('desktop_ax', { window: 11, exactname: 'Save', waitms: 100, Fresh: true }), { exactname: 'exactName', waitms: 'waitMs', Fresh: 'fresh' })
  assert.deepEqual(await meant('desktop_look', { window: 11, crops: '0,0,10,10', annotated: true }), { crops: 'crop', annotated: 'annotate' })
  assert.deepEqual(await meant('desktop_open', { app: 'Timetable', timeout: 500 }), { timeout: 'timeoutMs' })
  // A wait is waitMs on the two tools that wait for a match, and a title is asked for by a part of it.
  assert.deepEqual(await meant('desktop_windows', { title: 'Export', timeoutMs: 500 }), { title: 'titleContains', timeoutMs: 'waitMs' })
  assert.deepEqual(await meant('desktop_ax', { window: 11, query: 'Save', timeoutMs: 500 }), { timeoutMs: 'waitMs' })
  assert.deepEqual(await meant('desktop_batch', { steps: [{ tool: 'desktop_health' }], continue_on_error: true }), { continue_on_error: 'continueOnError' })
  // The aim of an act is its target: a ref beside it would be lost, and the keys would go to whatever has the focus.
  const aimless = await refusal(callTool(rt, 'desktop_act', { act: 'type', window: 11, text: 'two returns, please', ref: 'e5' }))
  assert.match(aimless.message, /^desktop_act does not take ref \(did you mean target\?\)\. It takes expect, act, window, target, /)
  assert.deepEqual(aimless.detail?.suggestions, { ref: 'target' })
  assert.deepEqual(await meant('desktop_act', { verb: 'click', window: 11, point: { x: 1, y: 2 }, methd: 'event' }), { verb: 'act', point: 'target', methd: 'method' })
  assert.deepEqual(await meant('desktop_act', { act: 'drag', window: 11, from: 'point:1,2', to: 'point:3,4' }), { from: 'target' })
  assert.deepEqual(await meant('desktop_act', { act: 'press', window: 11, exactName: 'Save', role: 'button' }), { exactName: 'target', role: 'target' })
  assert.deepEqual(await meant('desktop_intent', { act: 'click', window: 11, name: 'Save', selector: '#save' }), { act: 'verb', name: 'target', selector: 'target' })
  // A guess that could be wrong is not made: the keys the tool takes are in the message either way.
  assert.deepEqual(await meant('desktop_ax', { window: 11, name: 'Save', wait: 100 }), {})
  assert.deepEqual(helper.calls, [])
  await rt.session.close()
})

test('targets, points and regions refuse a key of their own that they do not take, on both tools and the command line', async () => {
  const { helper, rt } = await runtime(noApps)
  const said = async (tool: string, args: Record<string, unknown>) => { const e = await refusal(callTool(rt, tool, args)); assert.equal(e.code, 'bad_request'); return e.message }
  const act = (args: Record<string, unknown>) => said('desktop_act', { act: 'drag', window: 11, ...args })
  const point = 'It takes ref, point, shot, x, y, shotPoint', takes = `${point}, exactName, name, text, role, in`
  assert.equal(await act({ target: { exactName: 'Save', rol: 'button' } }), `target does not take rol (did you mean role?). ${takes}`)
  assert.equal(await act({ target: { name: 'Save', rol: 'button' } }), `target does not take rol (did you mean role?). ${takes}`)
  assert.equal(await act({ target: 'e3', path: ['point:1,2', { pont: { x: 1, y: 2 } }] }), `path[1] does not take pont (did you mean point?). ${point}`)
  // A suggestion is made only where taking it gives a target. Beside a ref or a point nothing else belongs, and
  // only the target can be a name.
  assert.equal(await act({ target: { ref: 'e3', rol: 'button' } }), `target does not take rol. ${takes}`)
  // A name beside a ref is two aims: neither is dropped for the other.
  assert.equal(await act({ target: { ref: 'e2', role: 'AXTextArea', name: '' } }), 'target: name goes with role and in and nothing else, and ref was given beside it')
  assert.equal(await act({ target: 'e3', to: { point: { x: 1, y: 2 }, shot_point: 'shot_ab12:1,2' } }), `to does not take shot_point. ${point}`)
  assert.equal(await act({ target: 'e3', to: { name: 'Done' } }), `to does not take name. ${point}`)
  assert.equal(await act({ target: 'e3', to: { exactName: 'Done' } }), `to does not take exactName. ${point}`)
  assert.equal(await act({ target: { point: { x: 1, y: 2, screen: true } } }), 'target.point does not take screen. It takes x, y')
  assert.equal(await act({ target: { shotPoint: { shot: 'shot_ab12', x: 1, y: 2, scale: 2 } } }), 'target.shotPoint does not take scale. It takes shot, x, y')
  const intent = (args: Record<string, unknown>) => said('desktop_intent', { verb: 'drag', window: 11, ...args })
  const spec = 'It takes ref, role, name, exactName, text, selector, point, shotPoint, description, shot, x, y'
  assert.equal(await intent({ from: { name: 'Card', rle: 'row' }, to: 'Done' }), `from does not take rle (did you mean role?). ${spec}`)
  // An intent target takes an exact name as an act's does, and the same key beside it.
  assert.equal(await intent({ from: 'Card', to: { exactName: 'Done', rle: 'button' } }), `to does not take rle (did you mean role?). ${spec}`)
  assert.equal(await intent({ verb: 'scroll_until', targetText: 'Sailing 9', container: { ref: 'e7', point: { x: 1, y: 2, z: 3 } } }), 'container.point does not take z. It takes x, y')
  const region = 'It takes x, y, width, height, w, h'
  assert.equal(await said('desktop_look', { window: 11, crop: { x: 0, y: 0, widht: 100, height: 50 } }), `crop does not take widht (did you mean width?). ${region}, shot`)
  assert.equal(await said('desktop_look', { window: 11, crop: { x: 0, y: 0, width: 100, height: 50, scale: 2 } }), `crop does not take scale. ${region}, shot`)
  assert.equal(await said('desktop_look', { window: 11, crop: { shoot: 'shot_ab12', x: 0, y: 0, width: 100, height: 50 } }), `crop does not take shoot (did you mean shot?). ${region}, shot`)
  for (const tool of ['desktop_vla', 'desktop_intent']) {
    assert.equal(await said(tool, { ...PLAIN[tool], roi: { x: 0, y: 0, width: 100, hight: 50 } }), `roi does not take hight (did you mean height?). ${region}`)
    // A roi is in window points only.
    assert.equal(await said(tool, { ...PLAIN[tool], roi: { shot: 'shot_ab12', x: 0, y: 0, width: 100, height: 50 } }), `roi does not take shot. ${region}`)
    assert.match(await said(tool, { ...PLAIN[tool], roi: 'shot:shot_ab12:0,0,100,50' }), /^roi is \{x, y, width, height\} or "x,y,w,h" in window points, with a width and height above zero$/)
  }
  assert.deepEqual(helper.calls, [])
  assert.deepEqual(rt.session.leases.all(), [])
  await rt.session.close()

  // The command line reads the same objects: the stray key is named after its option, and the exit is 2.
  for (const [argv, said] of [
    [['act', 'press', '--window', '11', '--target', '{"exactName":"Save","rol":"button"}'], /--target does not take rol \(did you mean role\?\)/],
    [['act', 'press', '--window', '11', '--target', '{"ref":"e3","name":""}'], /--target: name goes with role and in and nothing else, and ref was given beside it/],
    [['intent', 'click', '--window', '11', '--target', '{"name":"Save","rle":"button"}'], /--target does not take rle \(did you mean role\?\)/],
    [['look', '--window', '11', '--crop', '{"x":0,"y":0,"width":9,"height":9,"scale":2}'], /--crop does not take scale/],
    [['vla', '--window', '11', '--instruction', 'Click Save', '--roi', '{"x":0,"y":0,"width":9,"hight":9}'], /--roi does not take hight \(did you mean height\?\)/],
  ] as const) {
    const result = await run(...OFF, ...argv)
    assert.deepEqual([result.code, result.out], [2, ''], argv.join(' '))
    assert.match(result.err, said)
  }
})

test('documented aliases, both spellings of a target and an act\'s generation are still taken', async () => {
  const helper = new ScriptedHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY })
  helper.tree = () => ({ text: 'e7 AXButton "Done"', refs: 1, unique_ref: 'e7', generation: 4, cached: false })
  await callTool(rt, 'desktop_ax', { window: 11, exact_name: 'Done', wait_ms: 0, max_bytes: 4096 })
  const read = helper.of('ax_tree').at(-1)!
  assert.deepEqual([read.exact_name, read.max_bytes, read.fresh], ['Done', 4096, true])
  assert.equal((await callTool(rt, 'desktop_intent', { window: 11, intent: 'click', target: { ref: 'e7', role: 'button', name: 'Done' } }) as { ok: boolean }).ok, true)
  for (const target of ['ref:e7', { ref: 'e7' }, 'point:4,5', { point: { x: 4, y: 5 } }, { x: 4, y: 5 }, 'name:Done', { exactName: 'Done', role: 'button' }]) {
    await callTool(rt, 'desktop_act', { act: 'press', window: 11, target })
  }
  assert.deepEqual(helper.of('act').slice(-7).map(f => f.target), [{ ref: 'e7' }, { ref: 'e7' }, { point: { x: 4, y: 5 } }, { point: { x: 4, y: 5 } }, { point: { x: 4, y: 5 } }, { ref: 'e7' }, { ref: 'e7' }])
  // The generation a read gave goes to the helper, which refuses the act once the window has been resized.
  assert.ok(TOOLS.find(t => t.name === 'desktop_act')!.inputSchema.properties.generation)
  await callTool(rt, 'desktop_act', { act: 'press', window: 11, target: 'e7', generation: 4 })
  assert.equal(helper.of('act').at(-1)!.generation, 4)
  // A step's expectChanged is requireEffect, and a region's w and h are its width and height.
  helper.act = () => ({ effect: 'no_effect' })
  const batch = await callTool(rt, 'desktop_batch', { steps: [{ tool: 'desktop_act', args: { act: 'click', window: 11, target: { x: 4, y: 5 } }, expectChanged: true }] }) as any
  assert.deepEqual([batch.ok, batch.results[0].error.code], [false, 'no_effect'])
  await callTool(rt, 'desktop_look', { window: 11, crop: { x: 1, y: 2, w: 30, h: 40 } })
  assert.deepEqual(helper.of('capture').at(-1)!.rect, { x: 1, y: 2, width: 30, height: 40 })
  await rt.session.close()
})

test('a batch checks the keys of every step before step one: a typo in a later step runs nothing', async () => {
  const { helper, rt } = await runtime(noApps)
  const type = (text: string) => ({ tool: 'desktop_act', args: { act: 'type', window: 11, text } })
  const said = async (...steps: object[]) => { const e = await refusal(callTool(rt, 'desktop_batch', { steps })); assert.equal(e.code, 'bad_request'); return e }
  // The third step would have typed into whatever has the focus.
  const aimless = await said(type('Harbour'), type('Island'), { tool: 'desktop_act', args: { act: 'type', window: 11, text: 'Mainland', ref: 'e5' } })
  assert.match(aimless.message, /^steps\[2\]: desktop_act does not take ref \(did you mean target\?\)\. It takes expect, act, /)
  assert.deepEqual([aimless.detail?.unknown, aimless.detail?.suggestions], [['ref'], { ref: 'target' }])
  // A reading that lost its filter would have been every window.
  assert.match((await said(type('Harbour'), { tool: 'desktop_windows', args: { apps: 'Timetable' } })).message, /^steps\[1\]: desktop_windows does not take apps \(did you mean app\?\)\. It takes app, titleContains, onScreenOnly, waitMs, gone, lines, systemChrome, orient, look$/)
  // Keys inside a target or a region, and the step's own.
  assert.match((await said(type('Harbour'), { tool: 'desktop_act', args: { act: 'press', window: 11, target: { exactName: 'Save', rol: 'button' } } })).message, /^steps\[1\]: target does not take rol \(did you mean role\?\)/)
  assert.match((await said(type('Harbour'), { tool: 'desktop_act', args: { act: 'drag', window: 11, target: 'e3', path: [{ point: { x: 1, y: 2, z: 3 } }] } })).message, /^steps\[1\]: path\[0\]\.point does not take z\. It takes x, y$/)
  assert.match((await said(type('Harbour'), { tool: 'desktop_intent', args: { verb: 'click', window: 11, target: { name: 'Save', rle: 'button' } } })).message, /^steps\[1\]: target does not take rle \(did you mean role\?\)/)
  // Where a drag ends and the points it passes are targets too.
  assert.equal((await said(type('Harbour'), { tool: 'desktop_act', args: { act: 'drag', window: 11, target: 'e3', to: { ref: 'e4', rle: 'button' } } })).message, 'steps[1]: to does not take rle. It takes ref, point, shot, x, y, shotPoint')
  assert.equal((await said(type('Harbour'), { tool: 'desktop_act', args: { act: 'drag', window: 11, target: 'e3', path: [{ ref: 'e4' }, { pont: { x: 1, y: 2 } }] } })).message, 'steps[1]: path[1] does not take pont (did you mean point?). It takes ref, point, shot, x, y, shotPoint')
  assert.match((await said(type('Harbour'), { tool: 'desktop_intent', args: { verb: 'drag', window: 11, from: { name: 'Card' }, to: { nme: 'Done' } } })).message, /^steps\[1\]: to does not take nme \(did you mean name\?\)\. It takes ref, role, name, /)
  assert.match((await said(type('Harbour'), { tool: 'desktop_intent', args: { verb: 'scroll_until', window: 11, targetText: 'Sailing 9', container: { ref: 'e6', colour: 'red' } } })).message, /^steps\[1\]: container does not take colour\. It takes ref, role, name, /)
  assert.match((await said(type('Harbour'), { tool: 'desktop_look', args: { window: 11, crop: { x: 0, y: 0, width: 9, height: 9, scale: 2 } } })).message, /^steps\[1\]: crop does not take scale\./)
  assert.match((await said(type('Harbour'), { tool: 'desktop_look', args: { window: 11, crop: { shot: 'shot_ab12', x: 0, y: 0, width: 9, height: 9, edge: 640 } } })).message, /^steps\[1\]: crop does not take edge\. It takes x, y, width, height, w, h, shot$/)
  assert.match((await said(type('Harbour'), { tool: 'desktop_vla', args: { window: 11, instruction: 'Click Save', noProgress: { windowMS: 900 } } })).message, /^steps\[1\]: noProgress does not take windowMS \(did you mean windowMs\?\)\. It takes windowMs, minCalls$/)
  const step = await said(type('Harbour'), { name: 'desktop_act', arguments: { act: 'type', window: 11, text: 'Island' } })
  assert.equal(step.message, 'steps[1] does not take name (did you mean tool?), arguments (did you mean args?). It takes tool, args, waitMs, expect, requireEffect, expectChanged, as')
  assert.match((await said(type('Harbour'), { ...type('Island'), wait_ms: 50, require_effect: true })).message, /^steps\[1\] does not take wait_ms \(did you mean waitMs\?\), require_effect \(did you mean requireEffect\?\)/)
  // What is the step's is said to be: the tool's list of keys would not tell where it goes.
  const press = (extra: object) => said(type('Harbour'), { tool: 'desktop_act', args: { act: 'press', window: 11, target: 'e3', ...extra } })
  assert.equal((await press({ requireEffect: true })).message, 'steps[1]: requireEffect goes on the step, beside tool and args, not in args')
  assert.equal((await press({ expectChanged: 'changed', requireEffect: false })).message, 'steps[1]: requireEffect, expectChanged go on the step, beside tool and args, not in args')
  assert.deepEqual((await press({ requireEffect: true, colour: 'red' })).detail, { unknown: ['requireEffect'], suggestions: {} })
  // A new window's wait may ride in the arguments of the step that waits for it, and nowhere else.
  assert.match((await press({ waitMs: 50 })).message, /^steps\[1\]: waitMs is the wait for window "\$new", a desktop_ax match or a desktop_windows listing: this step is none of them\. desktop_act takes expect, act, window, target, /)
  assert.equal((await said(type('Harbour'), { tool: 'desktop_open', args: { app: 'Timetable', waitMs: 500 } })).message, 'steps[1]: waitMs is the wait for window "$new", a desktop_ax match or a desktop_windows listing: this step is none of them. desktop_open takes app, url, reuse, activate, timeoutMs')
  assert.deepEqual(helper.calls, [], 'no step of any of them ran')
  assert.deepEqual(rt.session.leases.all(), [])
  // The same over MCP and from the command line, where the tool refuses and the exit is 1.
  const steps = [type('Harbour'), { tool: 'desktop_act', args: { act: 'type', window: 11, text: 'Island', ref: 'e5' } }]
  const reply = await new McpServer(rt).handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'desktop_batch', arguments: { steps } } })
  assert.deepEqual([(reply!.result as any).isError, (reply!.result as any).structuredContent.error.detail.unknown], [true, ['ref']])
  assert.deepEqual(helper.calls, [])
  const cli = await run('batch', '--steps', JSON.stringify(steps), '--compact', ...OFF)
  assert.deepEqual([cli.code, cli.json.error.code, cli.json.error.detail.suggestions], [1, 'bad_request', { ref: 'target' }])
  // Corrected, it runs whole.
  const done = await callTool(rt, 'desktop_batch', { steps: [type('Harbour'), { tool: 'desktop_act', args: { act: 'type', window: 11, text: 'Island', target: 'ref:e5' } }] }) as { ok: boolean; completed: number }
  assert.deepEqual([done.ok, done.completed, helper.of('act').map(a => [a.text, a.target])], [true, 2, [['Harbour', undefined], ['Island', { ref: 'e5' }]]])
  await rt.session.close()
})

// Strict values

/** A helper that reads `borrow_focus`: its hello says so. The stock one stands for a helper from before that. */
class BorrowingHelper extends MemoryHelper {
  override hello: Record<string, unknown> = { ...new MemoryHelper().hello, capabilities: { act_no_paste: true, borrow_focus: true } }
}

/**
 * What each kind of act, verb of an intent and action of the clipboard reads, as calls that work. `always` is what
 * every kind takes, the `calls` of a kind use every key it reads between them, and `value` has one for each key that
 * only some kinds read. A key of the tool that a kind does not read is refused for it, unless it is at a value that
 * asks for nothing: `idle` has those, as a client that writes every key out sends them.
 */
const KINDS: Record<string, { by: string; always: string[]; base: Record<string, unknown>; value: Record<string, unknown>; idle: Record<string, unknown[]>; calls: Record<string, Record<string, unknown>[]> }> = {
  desktop_act: {
    by: 'act', always: ['act', 'window', 'method', 'expect', 'sensitive', 'generation', 'settleMs', 'afterShot', 'changed', 'changedBytes', 'changedMs'], base: { window: 11, sensitive: false, generation: 1, settleMs: 100, afterShot: false, changed: false, changedBytes: 512, changedMs: 250 },
    value: { target: 'ref:e3', to: 'point:40,50', path: ['point:20,25', 'point:40,50'], button: 'right', count: 2, mods: ['shift'], text: 'Harbour', keys: ['return'], name: 'AXShowMenu', dialog: 'confirm', dx: 2, dy: 3, unit: 'pixel', confirm: true, borrowFocus: true },
    idle: { path: [[]], button: ['left'], count: [1], mods: [[]], text: [''], keys: [[], ''], name: [''], dx: [0], dy: [0], unit: ['line'], confirm: [false], borrowFocus: [false] },
    calls: {
      press: [{ target: 'ref:e3', button: 'right', count: 2, mods: ['shift'] }, { target: 'ref:e3', borrowFocus: true }],
      click: [{ target: 'point:4,5', button: 'right', count: 2, mods: ['cmd'] }, { target: 'ref:e3', borrowFocus: true }],
      action: [{ target: 'ref:e3', name: 'AXShowMenu' }],
      // A dialog is answered on a page, where settleMs and generation are refused: every other kind here is sent to a window, which takes them.
      // It may name the kind it answers. The page here says which dialog it answered and holds none open, so the word finds no other kind.
      dialog: [{ name: 'accept', text: 'Island', dialog: 'prompt', window: -1, settleMs: undefined, generation: undefined }],
      drag: [{ target: 'point:4,5', to: 'point:40,50', path: ['point:20,25', 'point:40,50'], button: 'left', mods: ['opt'] }],
      scroll: [{ target: 'point:4,5', dx: 0, dy: 3, unit: 'line' }],
      type: [{ target: 'ref:e3', text: 'Harbour', confirm: true }, { text: 'Harbour' }],
      keys: [{ target: 'ref:e3', keys: ['cmd+s', 'return'] }, { text: 's', mods: ['cmd'] }],
      set_value: [{ target: 'ref:e3', text: '', confirm: true }],
      focus: [{ target: 'ref:e3' }, { method: 'foreground' }],
    },
  },
  desktop_intent: {
    by: 'verb', always: ['verb', 'intent', 'window', 'strategy', 'hint', 'timeoutMs', 'roi', 'trace', 'noProgress', 'expect', 'afterShot', 'changed', 'changedBytes', 'changedMs'], base: { window: 11, strategy: 'auto', hint: 'in the toolbar', timeoutMs: 500, roi: '1,2,30,40', trace: true, noProgress: { windowMs: 900 }, afterShot: false, changed: false, changedBytes: 512, changedMs: 250 },
    value: { target: 'Save', from: 'point:4,5', to: 'point:40,50', text: 'Hello', path: ['File', 'Export'], targetText: 'Sailing 9', container: 'ref:e3', button: 'right', count: 2, submit: true, direction: 'up', maxSteps: 1, step: 3 },
    idle: { target: [''], from: [''], to: [''], container: [''], text: [''], path: [[], ''], targetText: [''], button: ['left'], count: [1], submit: [false], direction: ['down'] },
    calls: {
      click: [{ target: 'Save', button: 'right', count: 1 }, {}],
      drag: [{ from: 'point:4,5', to: 'point:40,50' }],
      set_field: [{ target: 'Save', text: 'Hello', submit: true }],
      choose: [{ target: 'Deck', text: 'Upper' }],
      menu: [{ path: ['File', 'Export'] }, { path: 'File > Export' }],
      scroll_until: [{ container: 'ref:e3', targetText: 'Sailing 9', direction: 'up', maxSteps: 1, step: 3 }, { targetText: 'Sailing 9' }],
    },
  },
  desktop_clipboard: {
    by: 'action', always: ['action'], base: {},
    value: { text: 'sample', window: 11, includeTypes: true },
    idle: { text: [''], includeTypes: [false] },
    calls: { read: [{ includeTypes: true }, {}], write: [{ text: 'sample' }], copy: [{ window: 11, includeTypes: true }] },
  },
}

for (const [tool, { by, always, base, value, idle, calls }] of Object.entries(KINDS)) test(`${tool} takes for each ${by} the keys that one reads, and refuses the tool's other keys instead of dropping them`, async () => {
  const helper = new BorrowingHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY, caller: 'tester', ...noApps, profile: 'unattended' })
  const accepted = Object.keys(TOOLS.find(t => t.name === tool)!.inputSchema.properties)
  // Every key of the tool is placed: one that is in neither list would be taken for every kind without a decision.
  assert.deepEqual(accepted.filter(key => !always.includes(key) && !(key in value)), [], `a new key of ${tool} goes in always or in the calls of the kinds that read it`)
  assert.deepEqual(Object.keys(value).filter(key => !Object.values(calls).some(list => list.some(call => key in call))), [], 'and no kind reads these')
  // Every kind the schema offers has its calls here, so a new one is held to the table like the rest.
  assert.deepEqual(Object.keys(calls).sort(), [...(TOOLS.find(t => t.name === tool)!.inputSchema.properties[by] as { enum: string[] }).enum].sort(), `a new ${by} of ${tool} goes in this table with calls that work, and in KINDS in packages/cli/src/mcp.ts with the keys it reads`)
  for (const [kind, list] of Object.entries(calls)) {
    const answers = kind === 'dialog' ? recordingDialogs(rt) : []
    for (const call of list) {
      const heard = helper.calls.length
      const code = await callTool(rt, tool, { ...base, [by]: kind, ...call }).then(result => (result as { error?: { code?: string } }).error?.code, (e: unknown) => (e as ScreenRefusal).code)
      assert.notEqual(code, 'bad_request', `${by} ${kind} ${JSON.stringify(call)}`)
      if (kind === 'dialog') assert.deepEqual(answers.pop(), [call.name === 'accept', call.text])
      else assert.ok(helper.calls.length > heard, `${by} ${kind} ${JSON.stringify(call)} reached the helper`)
    }
    try { await rt.session.release(rt.caller, kind === 'dialog' ? -1 : 11) } catch { /* this kind took no lease */ }
    const reads = new Set(list.flatMap(call => Object.keys(call)))
    const heard = helper.calls.length
    for (const key of accepted.filter(key => !always.includes(key) && !reads.has(key))) {
      const refused = await refusal(callTool(rt, tool, { ...base, [by]: kind, ...list[0], [key]: value[key] }))
      assert.equal(refused.code, 'bad_request', `${by} ${kind} with ${key}`)
      assert.ok(refused.message.startsWith(`${by} ${kind} does not take ${key} (`), refused.message)
      assert.ok(Buffer.byteLength(refused.message) <= 200, `${Buffer.byteLength(refused.message)} bytes: ${refused.message}`)
      assert.deepEqual(refused.detail?.unknown, [key])
    }
    assert.deepEqual([helper.calls.length, rt.session.leases.all()], [heard, []], `${by} ${kind}: nothing was asked of the desktop`)
    // At a value that asks for nothing the same key is not refused, alone or beside every other: a batch of such
    // calls is checked through to its last step, the one that cannot run.
    const unread = Object.entries(idle).filter(([key]) => !reads.has(key))
    const filled = [...unread.flatMap(([key, values]) => values.map(v => ({ [key]: v }))), Object.fromEntries(unread.map(([key, values]) => [key, values[0]]))]
    const steps = filled.map(extra => ({ tool, args: { ...base, [by]: kind, ...list[0], ...extra } }))
    assert.equal((await refusal(callTool(rt, 'desktop_batch', { steps: [...steps, { tool: 'desktop_act', args: { act: 'type', window: 11 } }] }))).message, `steps[${steps.length}]: type needs text`, `${by} ${kind}`)
    assert.deepEqual([helper.calls.length, rt.session.leases.all()], [heard, []])
  }
  await rt.session.close()
})

test('every kind of act, verb and clipboard action has its row in the table of kinds: without one a real call is refused as no kind at all', async () => {
  const { rt } = await runtime(noApps)
  const kinds: [tool: string, by: string, kinds: readonly string[]][] = [['desktop_act', 'act', ACT_KINDS], ['desktop_intent', 'verb', INTENT_VERBS], ['desktop_clipboard', 'action', ['read', 'write', 'copy']]]
  for (const [tool, by, list] of kinds) {
    assert.deepEqual([...(TOOLS.find(t => t.name === tool)!.inputSchema.properties[by] as { enum: string[] }).enum], [...list], `the schema of ${tool} offers the kinds there are`)
    for (const kind of list) {
      // Whatever a bare call of the kind comes to, it is not the refusal for a kind there is none of.
      const said = await callTool(rt, tool, { [by]: kind, ...(tool === 'desktop_clipboard' ? {} : { window: 11 }) }).then(result => (result as { error?: { message?: string } } | undefined)?.error?.message ?? '', (e: unknown) => (e as Error).message)
      assert.ok(!said.startsWith(`${by} is one of`), `${by} ${kind} has no row in KINDS in packages/cli/src/mcp.ts. Add the keys it reads there, what it cannot run without to actNeeds or intentNeeds, and calls that work to the table in this file`)
    }
  }
  await rt.session.close()
})

/** A real page backend that writes down what it would send over DevTools, attached to the runtime. Returns its window. */
const recordingPage = (rt: Awaited<ReturnType<typeof createRuntime>>, sent: unknown[], window?: number): number => rt.registry.attachCdp(Object.assign(new CdpBackend({ wsUrl: 'ws://page/1', bundle: 'com.example.browser', title: 'Timetable', webSocket: () => { throw new Error('the fake page has no socket') } }), {
  send: async (method: string, params: unknown) => { sent.push([method, params]); return {} }, evaluate: async () => true,
  pageInfo: async () => ({ title: 'Timetable', url: 'https://timetable.example/' }), blocker: async () => undefined, viewport: async () => ({ width: 1280, height: 800, scale: 1 }),
}), window === undefined ? {} : { window })

function recordingDialogs(rt: Awaited<ReturnType<typeof createRuntime>>) {
  const page = recordingPage(rt, [])
  assert.equal(page, -1)
  const answers: unknown[] = []
  rt.registry.cdpFor(page)!.answerDialog = async (accept, text) => {
    answers.push([accept, text])
    return { type: 'prompt', message: 'Destination?' }
  }
  return answers
}

test('the table of kinds can give a key to a kind on one route: read on a page alone, it passes there and is refused for a window', async () => {
  const { helper, rt } = await runtime({ ...noApps, profile: 'unattended' })
  const sent: unknown[] = [], page = recordingPage(rt, sent)
  // Page scroll reads mods. The synthetic focus row below is restored after the test.
  const paged = (await import('../src/mcp.ts')).KINDS.desktop_act!.page as Record<string, readonly string[]>
  const before = { ...paged }
  try {
    const scroll = { act: 'scroll', target: 'point:4,5', dy: 3, mods: ['shift'] }
    await callTool(rt, 'desktop_act', { ...scroll, window: page })
    assert.equal(sent.length > 0, true, 'the scroll reached the page')
    // Method cdp is the page's route too, whatever the window: only the page that is not there stops it.
    assert.equal((await refusal(callTool(rt, 'desktop_act', { ...scroll, window: 11, method: 'cdp' }))).code, 'unavailable')
    const held = rt.session.leases.all().length
    const refused = await refusal(callTool(rt, 'desktop_act', { ...scroll, window: 11 }))
    // Who takes it is said, and it is not among what a scroll is said to take, whatever else that list comes to hold.
    const [who, takes] = refused.message.split('. It takes ')
    assert.deepEqual([refused.code, who, refused.detail?.unknown], ['bad_request', 'act scroll does not take mods (press, click, drag, keys take it)', ['mods']])
    assert.deepEqual([takes!.split(', ').slice(0, 4), takes!.split(', ').includes('mods')], [['expect', 'window', 'target', 'method'], false])
    assert.deepEqual([helper.of('act'), rt.session.leases.all().length], [[], held], 'nothing was asked of the window')
    // At a value that asks for nothing it passes for a window as any other key does.
    await callTool(rt, 'desktop_act', { ...scroll, window: 11, mods: [] })
    assert.deepEqual(helper.of('act').map(a => [a.act, a.mods]), [['scroll', []]])
    // A key that no kind reads for a window is named as a page's.
    paged.focus = ['generation']
    assert.equal((await refusal(callTool(rt, 'desktop_act', { act: 'click', window: 11, target: 'ref:e3', generation: 3 }))).message.split('.')[0], 'act click does not take generation (focus takes it for a page)')
  } finally {
    for (const kind of Object.keys(paged)) delete paged[kind]
    Object.assign(paged, before)
  }
  await rt.session.close()
})

test('settleMs is refused for an act on a page, where no effect is read: it is not checked for its range and then dropped', async () => {
  const { helper, rt } = await runtime({ ...noApps, profile: 'unattended' })
  const sent: unknown[] = [], page = recordingPage(rt, sent)
  // The refusal names the ways to wait that work on a page.
  const said = 'an act on a page over DevTools (method cdp, or a headless page) reads no effect, so it takes no settleMs: to wait for a slow page, give the act an expect with waitMs or read the page afterwards with waitMs'
  const at = (x: number, y: number) => ({ point: { x, y } })
  // Each kind that has a page form, as a request that reaches the page, and the same with a wait before the effect is read.
  const calls: Record<string, Record<string, unknown>> = { press: { target: at(4, 5) }, click: { target: at(4, 5) }, drag: { target: at(4, 5), to: at(40, 50) }, scroll: { target: at(4, 5), dy: 3 }, type: { text: 'Harbour' }, keys: { keys: ['Enter'] } }
  for (const [kind, call] of Object.entries(calls)) {
    sent.length = 0
    await callTool(rt, 'desktop_act', { act: kind, window: page, ...call })
    assert.ok(sent.length > 0, `act ${kind} reached the page`)
    const plain = sent.map(s => (s as [string, unknown])[0])
    for (const settleMs of [900, 1, 2000]) {
      sent.length = 0
      const refused = await refusal(callTool(rt, 'desktop_act', { act: kind, window: page, ...call, settleMs }))
      assert.deepEqual([refused.code, refused.message, sent], ['bad_request', said, []], `act ${kind} with settleMs ${settleMs}`)
    }
    // No wait at all, and the 200 a window gets when the key is left out, ask a page for nothing it does not do. A
    // client that writes every key out sends them, and the act goes as it does without.
    for (const settleMs of [0, 200]) {
      sent.length = 0
      await callTool(rt, 'desktop_act', { act: kind, window: page, ...call, settleMs })
      assert.deepEqual(sent.map(s => (s as [string, unknown])[0]), plain, `act ${kind} with settleMs ${settleMs}`)
    }
  }
  // Method cdp is the page's route whatever the window, and a dialog is answered on a page.
  assert.equal((await refusal(callTool(rt, 'desktop_act', { act: 'click', window: 11, method: 'cdp', target: at(4, 5), settleMs: 900 }))).message, said)
  const answers: unknown[] = []
  rt.registry.cdpFor(page)!.answerDialog = async (accept, text) => { answers.push([accept, text]); return { type: 'prompt', message: 'Destination?' } }
  assert.equal((await refusal(callTool(rt, 'desktop_act', { act: 'dialog', window: page, name: 'accept', settleMs: 900 }))).message, said)
  assert.equal((await refusal(rt.session.act(rt.caller, { act: 'dialog', window: page, name: 'accept', settleMs: 900 }))).message, said)
  assert.deepEqual(answers, [], 'the dialog was not answered')
  // A dialog is answered on a page whatever window it names, so one on a window's own number is refused where the
  // others are: before a batch's first step, with the text that comes first not typed.
  assert.equal((await refusal(callTool(rt, 'desktop_act', { act: 'dialog', window: 11, name: 'accept', settleMs: 900 }))).message, said)
  const typed = helper.of('act').length
  const own = await refusal(callTool(rt, 'desktop_batch', { steps: [{ tool: 'desktop_act', args: { act: 'type', window: 11, text: 'Harbour' } }, { tool: 'desktop_act', args: { act: 'dialog', window: 11, name: 'accept', settleMs: 900 } }] }))
  assert.deepEqual([own.code, own.message, helper.of('act').length, answers], ['bad_request', `steps[1]: ${said}`, typed, []])
  // At 0 or 200 it is answered as it is without.
  await callTool(rt, 'desktop_act', { act: 'dialog', window: page, name: 'accept', settleMs: 200 })
  assert.deepEqual(answers.splice(0), [[true, undefined]])
  // A value out of range is still that, and one that is not given is not refused: a client that writes every key out sends null.
  assert.equal((await refusal(callTool(rt, 'desktop_act', { act: 'click', window: page, target: at(4, 5), settleMs: 5000 }))).message, 'settleMs must be an integer from 0 to 2000')
  sent.length = 0
  await callTool(rt, 'desktop_act', { act: 'click', window: page, target: at(4, 5), settleMs: null })
  assert.ok(sent.length > 0)

  // A batch knows before its first step: the press that comes first is not sent.
  sent.length = 0
  const acts = helper.of('act').length
  const batch = await refusal(callTool(rt, 'desktop_batch', { steps: [{ tool: 'desktop_act', args: { act: 'press', window: 11, target: 'ref:e3' } }, { tool: 'desktop_act', args: { act: 'click', window: page, target: at(4, 5), settleMs: 900 } }] }))
  assert.deepEqual([batch.code, batch.message, helper.of('act').length, sent], ['bad_request', `steps[1]: ${said}`, acts, []])
  // The session says the same to a host that calls it without the tool table.
  const direct = await refusal(rt.session.act(rt.caller, { act: 'click', window: page, target: at(4, 5), settleMs: 900 }))
  assert.deepEqual([direct.code, direct.message, sent], ['bad_request', said, []])
  // Over MCP and from the command line.
  const reply = await new McpServer(rt).handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'desktop_act', arguments: { act: 'click', window: page, target: 'point:4,5', settleMs: 900 } } })
  assert.deepEqual([(reply!.result as any).isError, (reply!.result as any).structuredContent.error], [true, direct.toJSON()])
  await rt.session.close()
  const cli = await run(...OFF, 'act', 'click', '--window', '11', '--method', 'cdp', '--target', 'point:4,5', '--settle-ms', '900', '--compact')
  assert.deepEqual([cli.code, cli.json.error.code, cli.json.error.message], [1, 'bad_request', said])
  // For a window it is what it was: the wait goes to the helper.
  const { helper: desk, rt: rt2 } = await runtime()
  await callTool(rt2, 'desktop_act', { act: 'press', window: 11, target: 'ref:e3', settleMs: 900 })
  assert.equal(desk.of('act').at(-1)!.settle_ms, 900)
  await rt2.session.close()
  // A refusal that lists what a page act takes does not list it, and one for a window still does.
  const { rt: rt3 } = await runtime({ ...noApps, profile: 'unattended' })
  const paged = recordingPage(rt3, [])
  const takes = async (call: Record<string, unknown>) => (await refusal(callTool(rt3, 'desktop_act', call))).message.split('. It takes ')[1]!.split(', ')
  assert.deepEqual([(await takes({ act: 'click', window: paged, target: at(4, 5), name: 'Save' })).includes('settleMs'), (await takes({ act: 'click', window: 11, target: 'ref:e3', name: 'Save' })).includes('settleMs')], [false, true])
  await rt3.session.close()
  // Where an agent reads it: the argument's description and the help.
  // Both say which windows the wait is for, so that "a slow page" is not read as a page over DevTools, and what to do there.
  assert.match((TOOLS.find(t => t.name === 'desktop_act')!.inputSchema.properties.settleMs as { description: string }).description, /such as a browser window, reads no_effect\. Over DevTools \(method cdp, or a headless page\) no effect is read, so a wait is refused there: use expect with waitMs\.$/)
  assert.match((await run('help')).out, /--settle-ms n waits[^\n]*\n +to show a change, such as a browser window\. Over DevTools \(--method cdp, or a headless page\) no effect is\n +read, so a wait is refused there: wait with --expect and its waitMs, or with ax --wait-ms afterwards\n/)
})

test('borrowFocus goes with a click or press on a window to a helper that reads it, and is refused for a page', async () => {
  const helper = new BorrowingHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY, caller: 'tester', ...noApps, profile: 'unattended' })
  const press = { act: 'press', window: 11, target: 'ref:e3' }
  const last = () => helper.of('act').at(-1)!
  // The word reaches the helper under its own name, and only when it is true.
  for (const act of ['press', 'click']) {
    await callTool(rt, 'desktop_act', { ...press, act, borrowFocus: true })
    assert.deepEqual([last().act, last().borrow_focus], [act, true])
  }
  await callTool(rt, 'desktop_act', { ...press, borrowFocus: false })
  assert.equal('borrow_focus' in last(), false, 'false is left out')
  await callTool(rt, 'desktop_act', press)
  assert.equal('borrow_focus' in last(), false)
  // As a batch step, over MCP and from the command line.
  const batch = await callTool(rt, 'desktop_batch', { steps: [{ tool: 'desktop_act', args: { ...press, borrowFocus: true } }] }) as { ok: boolean }
  assert.deepEqual([batch.ok, last().borrow_focus], [true, true])
  const reply = await new McpServer(rt).handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'desktop_act', arguments: { ...press, borrowFocus: true } } })
  assert.deepEqual([(reply!.result as any).isError, last().borrow_focus], [false, true])
  assert.deepEqual(toolCall(['act', 'press'], { window: '11', target: 'e3', 'borrow-focus': true }).args, { act: 'press', window: 11, target: { ref: 'e3' }, borrowFocus: true })
  assert.equal('borrowFocus' in toolCall(['act', 'press'], { window: '11', target: 'e3' }).args, false)
  // On the command line it is a switch: on by being there, and a word after it is not its value.
  const written = await run(...OFF, 'act', 'press', '--window', '11', '--target', 'e3', '--borrow-focus', 'true')
  assert.deepEqual([written.code, written.out, written.err.split('\n')[0]], [2, '', 'clara-screen: --borrow-focus is a switch and takes no value: write it alone, or write --borrow-focus=true'])
  // Only a click and a press read it. Another kind refuses it and is not sent.
  const sent = helper.of('act').length
  const typed = await refusal(callTool(rt, 'desktop_act', { act: 'type', window: 11, target: 'ref:e3', text: 'Harbour', borrowFocus: true }))
  assert.deepEqual([typed.code, typed.message.split('.')[0], helper.of('act').length], ['bad_request', 'act type does not take borrowFocus (press, click take it)', sent])
  // An intent has no such key: its foreground route is the one that brings the app forward.
  const routed = await refusal(callTool(rt, 'desktop_intent', { verb: 'click', window: 11, target: 'ref:e3', borrowFocus: true }))
  assert.deepEqual([routed.code, routed.detail?.unknown], ['bad_request', ['borrowFocus']])

  // A page over DevTools gets no focus write through accessibility, so the word would be dropped there: refused.
  const said = 'an act on a page over DevTools (method cdp, or a headless page) writes no keyboard focus through accessibility, so it takes no borrowFocus'
  const pages: unknown[] = [], page = recordingPage(rt, pages)
  const at = (x: number, y: number) => ({ point: { x, y } })
  for (const act of ['press', 'click']) {
    const refused = await refusal(callTool(rt, 'desktop_act', { act, window: page, target: at(4, 5), borrowFocus: true }))
    assert.deepEqual([refused.code, refused.message, pages], ['bad_request', said, []], act)
  }
  assert.equal((await refusal(callTool(rt, 'desktop_act', { act: 'click', window: 11, method: 'cdp', target: at(4, 5), borrowFocus: true }))).message, said)
  // The session says the same to a host that calls it without the tool table, and a batch knows before its first step.
  const direct = await refusal(rt.session.act(rt.caller, { act: 'click', window: page, target: at(4, 5), borrowFocus: true }))
  assert.deepEqual([direct.code, direct.message, pages], ['bad_request', said, []])
  const acts = helper.of('act').length
  const stopped = await refusal(callTool(rt, 'desktop_batch', { steps: [{ tool: 'desktop_act', args: press }, { tool: 'desktop_act', args: { act: 'click', window: page, target: at(4, 5), borrowFocus: true } }] }))
  assert.deepEqual([stopped.code, stopped.message, helper.of('act').length], ['bad_request', `steps[1]: ${said}`, acts])
  // At false it asks for nothing, on a page as anywhere.
  await callTool(rt, 'desktop_act', { act: 'click', window: page, target: at(4, 5), borrowFocus: false })
  assert.ok(pages.length > 0)
  // Where it would allow nothing it is refused before anything is asked of the desktop. A pointer event has no key
  // to send and the real pointer brings the app forward itself. The helper refuses the same calls, but only once
  // the window is leased and, for the real pointer, the foreground asked for.
  const nowhere = 'borrowFocus goes with a click or press on an element, under method auto or ax: it allows keyboard focus and a key behind other apps. A click at a point or by method event is a pointer event alone, and method foreground brings the app forward itself'
  const asked = helper.calls.length
  for (const call of [{ method: 'event' }, { method: 'foreground' }, { target: 'point:4,5' }, { act: 'press', method: 'foreground' }]) {
    const refused = await refusal(callTool(rt, 'desktop_act', { ...press, act: 'click', ...call, borrowFocus: true }))
    assert.deepEqual([refused.code, refused.message, helper.calls.length], ['bad_request', nowhere, asked], JSON.stringify(call))
  }
  const held = await refusal(rt.session.act(rt.caller, { act: 'click', window: 11, target: { ref: 'e3' }, method: 'foreground', borrowFocus: true }))
  assert.deepEqual([held.code, held.message, helper.calls.length], ['bad_request', nowhere, asked])
  const early = await refusal(callTool(rt, 'desktop_batch', { steps: [{ tool: 'desktop_act', args: press }, { tool: 'desktop_act', args: { ...press, method: 'foreground', borrowFocus: true } }] }))
  assert.deepEqual([early.code, early.message, helper.calls.length], ['bad_request', `steps[1]: ${nowhere}`, asked])
  // The list of what a press takes does not name it: with it the sentence would pass its 200 bytes and lose the
  // name it says back.
  assert.match((await refusal(callTool(rt, 'desktop_act', { ...press, name: 'Save' }))).message, /^act press does not take name \(action, dialog take it, to aim by name give target "name:Save"\)\. It takes expect, window, target, method, button, count, mods, sensitive, generation, settleMs$/)
  await rt.session.close()

  // A helper from before the word would drop it, and its click would pass for the one that was asked for.
  const { helper: old, rt: rt2 } = await runtime({ ...noApps, profile: 'unattended' })
  const unread = await refusal(callTool(rt2, 'desktop_act', { ...press, borrowFocus: true }))
  assert.deepEqual([unread.code, unread.retryable, unread.detail?.reason, unread.detail?.helperVersion, old.of('act').length], ['unavailable', false, 'borrow_focus_unsupported', '1.0.0', 0])
  assert.match(unread.message, /older than borrowFocus and would drop it, so nothing was sent\. Update the app, or send the click without it$/)
  await callTool(rt2, 'desktop_act', { ...press, borrowFocus: false })
  assert.equal(old.of('act').length, 1, 'without the word the same helper is sent the press')
  await rt2.session.close()
  // Where an agent reads it: the argument's description and the help.
  assert.match((TOOLS.find(t => t.name === 'desktop_act')!.inputSchema.properties.borrowFocus as { description: string }).description, /^For click or press on a ref, method auto or ax\..*not_in_front.*tookFocus and focusRestored/)
  const help = (await run('help')).out
  assert.match(help, /press, click --target P \[--button right\] \[--count 2\] \[--mods cmd,shift\] \[--borrow-focus\]/)
  assert.match(help, /--borrow-focus on a click or press by ref \(method auto or ax\) allows the way that takes the keyboard/)
})

test('a key that changes what a page is sent is one its kind takes for a page: the table refuses nothing the page route reads', async () => {
  const { rt } = await runtime({ ...noApps, profile: 'unattended' })
  const sent: unknown[] = [], page = recordingPage(rt, sent)
  const at = (x: number, y: number) => ({ point: { x, y } })
  // The kinds that have a page form, as requests that work there, and for each key a value that asks for something.
  const calls: Record<string, Record<string, unknown>> = { press: { target: at(4, 5) }, click: { target: at(4, 5) }, drag: { target: at(4, 5), to: at(40, 50) }, scroll: { target: at(4, 5), dy: 3 }, type: { text: 'Harbour' }, keys: { keys: ['Enter'] } }
  const value: Record<string, unknown> = { target: at(9, 9), to: at(60, 70), path: [at(20, 25), at(60, 70)], button: 'right', count: 2, mods: ['shift'], text: 'Island', keys: ['Tab'], name: 'AXShowMenu', dx: 2, dy: 7, unit: 'pixel', confirm: true }
  // What the page is sent for a request, and how it ends, asked of the session: below the table, where every key is read or not.
  const asked = async (request: Record<string, unknown>): Promise<string> => {
    sent.length = 0
    const end = await rt.session.act(rt.caller, request as never).then(() => 'done', (error: unknown) => (error as Error).message)
    return JSON.stringify([end, sent])
  }
  const tabled = async (request: Record<string, unknown>): Promise<string> => callTool(rt, 'desktop_act', request).then(() => '', (error: unknown) => /^act \w+ does not take /.test((error as Error).message) ? (error as Error).message : '')
  let read = 0
  for (const [kind, call] of Object.entries(calls)) {
    const request = { act: kind, window: page, ...call }
    assert.equal(await tabled(request), '', `act ${kind} as a page takes it`)
    await asked(request)
    for (const [key, v] of Object.entries(value)) {
      if (key in call || await asked(request) === await asked({ ...request, [key]: v })) continue
      read++
      assert.equal(await tabled({ ...request, [key]: v }), '', `A page reads ${key} for act ${kind}, and the table of kinds refuses it there. Add it to the row of ${kind} in KINDS in packages/cli/src/mcp.ts, or to its page row if the helper does not read it for a window`)
    }
  }
  assert.ok(read >= 6, `the page was asked, and read ${read} of the keys it was given`)
  await rt.session.close()
})

test('generation is refused for an act on a page, where nothing holds an act to a read of the window: it is not taken and then dropped', async () => {
  const { helper, rt } = await runtime({ ...noApps, profile: 'unattended' })
  const sent: unknown[] = [], page = recordingPage(rt, sent)
  const said = 'an act on a page over DevTools (method cdp, or a headless page) is not held to a read of the window, so it takes no generation'
  const at = (x: number, y: number) => ({ point: { x, y } })
  // Each kind that has a page form, as a request that reaches the page, and the same with the generation of a read.
  const calls: Record<string, Record<string, unknown>> = { press: { target: at(4, 5) }, click: { target: at(4, 5) }, drag: { target: at(4, 5), to: at(40, 50) }, scroll: { target: at(4, 5), dy: 3 }, type: { text: 'Harbour' }, keys: { keys: ['Enter'] } }
  for (const [kind, call] of Object.entries(calls)) {
    sent.length = 0
    await callTool(rt, 'desktop_act', { act: kind, window: page, ...call })
    assert.ok(sent.length > 0, `act ${kind} reached the page`)
    sent.length = 0
    const refused = await refusal(callTool(rt, 'desktop_act', { act: kind, window: page, ...call, generation: 3 }))
    assert.deepEqual([refused.code, refused.message, sent], ['bad_request', said, []], `act ${kind} with a generation`)
  }
  // Method cdp is the page's route whatever the window, and a dialog is answered on a page.
  assert.equal((await refusal(callTool(rt, 'desktop_act', { act: 'click', window: 11, method: 'cdp', target: at(4, 5), generation: 3 }))).message, said)
  const answers: unknown[] = []
  rt.registry.cdpFor(page)!.answerDialog = async (accept, text) => { answers.push([accept, text]); return { type: 'prompt', message: 'Destination?' } }
  assert.equal((await refusal(callTool(rt, 'desktop_act', { act: 'dialog', window: page, name: 'accept', generation: 3 }))).message, said)
  assert.equal((await refusal(rt.session.act(rt.caller, { act: 'dialog', window: page, name: 'accept', generation: 3 }))).message, said)
  assert.deepEqual(answers, [], 'the dialog was not answered')
  // The session goes by the route and the kind alone, whatever the window, before it looks for the page.
  assert.equal((await refusal(rt.session.act(rt.caller, { act: 'click', window: 11, method: 'cdp', target: at(4, 5), generation: 3 }))).message, said)
  assert.equal((await refusal(rt.session.act(rt.caller, { act: 'dialog', window: 11, name: 'accept', generation: 3 }))).message, said)
  // One that is not given is not refused: a client that writes every key out sends null.
  sent.length = 0
  await callTool(rt, 'desktop_act', { act: 'click', window: page, target: at(4, 5), generation: null })
  assert.ok(sent.length > 0)

  // A batch knows before its first step: the press that comes first is not sent. A dialog is the page's by its kind
  // alone, in a window as on a headless page.
  sent.length = 0
  const acts = helper.of('act').length
  const press = { tool: 'desktop_act', args: { act: 'press', window: 11, target: 'ref:e3' } }
  for (const args of [{ act: 'click', window: page, target: at(4, 5), generation: 3 }, { act: 'dialog', window: 11, name: 'accept', generation: 3 }]) {
    const batch = await refusal(callTool(rt, 'desktop_batch', { steps: [press, { tool: 'desktop_act', args }] }))
    assert.deepEqual([batch.code, batch.message, helper.of('act').length, sent], ['bad_request', `steps[1]: ${said}`, acts, []], args.act)
  }
  // The session says the same to a host that calls it without the tool table.
  const direct = await refusal(rt.session.act(rt.caller, { act: 'click', window: page, target: at(4, 5), generation: 3 }))
  assert.deepEqual([direct.code, direct.message, sent], ['bad_request', said, []])
  // Over MCP and from the command line.
  const reply = await new McpServer(rt).handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'desktop_act', arguments: { act: 'click', window: page, target: 'point:4,5', generation: 3 } } })
  assert.deepEqual([(reply!.result as any).isError, (reply!.result as any).structuredContent.error], [true, direct.toJSON()])
  await rt.session.close()
  const cli = await run(...OFF, 'call', 'desktop_act', '--args', JSON.stringify({ act: 'click', window: 11, method: 'cdp', target: 'point:4,5', generation: 3 }), '--compact')
  assert.deepEqual([cli.code, cli.json.error.code, cli.json.error.message], [1, 'bad_request', said])
  // For a window it is what it was: the generation goes to the helper.
  const { helper: desk, rt: rt2 } = await runtime()
  await callTool(rt2, 'desktop_act', { act: 'press', window: 11, target: 'ref:e3', generation: 3 })
  assert.equal(desk.of('act').at(-1)!.generation, 3)
  await rt2.session.close()
  // A refusal that lists what a page act takes does not list it, and one for a window still does.
  const { rt: rt3 } = await runtime({ ...noApps, profile: 'unattended' })
  const paged = recordingPage(rt3, [])
  const takes = async (call: Record<string, unknown>) => (await refusal(callTool(rt3, 'desktop_act', call))).message.split('. It takes ')[1]!.split(', ')
  assert.deepEqual([(await takes({ act: 'click', window: paged, target: at(4, 5), name: 'Save' })).includes('generation'), (await takes({ act: 'click', window: 11, target: 'ref:e3', name: 'Save' })).includes('generation')], [false, true])
  await rt3.session.close()
  // Where an agent reads it: the argument's description.
  assert.match((TOOLS.find(t => t.name === 'desktop_act')!.inputSchema.properties.generation as { description: string }).description, / Refused over DevTools \(method cdp, or a headless page\), where no act is held to one\.$/)
})

test('a batch gives the generation of a window that opened to the helper\'s act there and not to a page\'s, which would refuse it', async () => {
  const sheet = { bundle: 'com.apple.Mail', app: 'Mail', generation: 7, frame: { x: 40, y: 60, width: 480, height: 320 }, onscreen: true }
  const scripted = new ScriptedHelper()
  const rt = await createRuntime({ helper: scripted, policyPath: POLICY, caller: 'tester', openSettleMs: 40, ...noApps, profile: 'unattended' })
  scripted.act = f => { if (f.window === 11) scripted.extraWindows.push({ ...sheet, window: 22, title: 'Timetable' }); return { effect: 'changed' } }
  scripted.tree = () => ({ text: 'e4 AXButton "Book" press', refs: 1, generation: 7 })
  // A page is bound to the window that opens: what is typed and answered there goes over DevTools.
  const sent: unknown[] = [], answers: unknown[] = []
  recordingPage(rt, sent, 22)
  rt.registry.cdpFor(22)!.answerDialog = async (accept, text) => { answers.push([accept, text]); return { type: 'alert', message: 'Booked' } }
  const batch = await callTool(rt, 'desktop_batch', { steps: [
    { tool: 'desktop_act', args: { window: 11, act: 'press', target: 'ref:e3' } },
    { tool: 'desktop_act', args: { window: '$new', act: 'type', method: 'cdp', text: 'Harbour' } },
    { tool: 'desktop_act', args: { window: '$new', act: 'dialog', name: 'accept' } },
    { tool: 'desktop_act', args: { window: '$new', act: 'press', target: 'ref:e4' } },
  ] }) as { ok: boolean; completed: number; results: { ok: boolean; error?: { message: string } }[] }
  assert.deepEqual([batch.results.map(r => r.error?.message), batch.ok, batch.completed], [[undefined, undefined, undefined, undefined], true, 4])
  assert.deepEqual([sent.length > 0, answers], [true, [[true, undefined]]], 'the page was typed into and its dialog answered')
  // The act the helper makes in the new window is still held to the window as it was bound.
  assert.deepEqual(scripted.of('act').map(a => [a.window, a.generation]), [[11, undefined], [22, 7]])
  // Given by the caller, it is refused for the page before the first step, as in any other window.
  const refused = await refusal(callTool(rt, 'desktop_batch', { steps: [
    { tool: 'desktop_act', args: { window: 11, act: 'press', target: 'ref:e3' } },
    { tool: 'desktop_act', args: { window: '$new', act: 'type', method: 'cdp', text: 'Harbour', generation: 7 } },
  ] }))
  assert.deepEqual([refused.code, refused.message, scripted.of('act').length], ['bad_request', 'steps[1]: an act on a page over DevTools (method cdp, or a headless page) is not held to a read of the window, so it takes no generation', 2])
  await rt.session.close()
})

test('a DevTools method the caller sent by its name makes its pictures of that window stale: over MCP, in a batch, and from one command to the next, and a method that only reads leaves them good', async () => {
  const helper = new ScriptedHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY, caller: 'tester' })
  const sent: unknown[] = []
  recordingPage(rt, sent, 11)
  const server = new McpServer(rt)
  const call = async (name: string, args: object) => (await server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }))!.result as { isError: boolean; structuredContent: any }
  const look = async (): Promise<string> => (await call('desktop_look', { window: 11, image: false })).structuredContent.shot
  const click = (shot: string) => ({ act: 'click', window: 11, target: `shot:${shot}:400,300`, method: 'event' })
  const raw = (method: string, params: object = {}) => ({ window: 11, method, params })
  // A method that only reads: the picture is as good as it was.
  const first = await look()
  assert.equal((await call('desktop_cdp', raw('Page.getLayoutMetrics'))).isError, false)
  assert.equal((await call('desktop_act', click(first))).isError, false)
  // A script: whatever it says, the picture is not taken to show the page as it is.
  assert.equal((await call('desktop_cdp', raw('Runtime.evaluate', { expression: 'scrollTo(0, 5000)' }))).isError, false)
  const refused = await call('desktop_act', click(first))
  assert.equal(refused.isError, true, 'the click by the picture from before the script is refused')
  const stale = refused.structuredContent.error
  assert.deepEqual([stale.code, stale.retryable, stale.detail], ['stale_shot', true, { window: 11, reason: 'cdp_method' }])
  assert.match(stale.message, /^a DevTools method that you called on the page of window 11 after shot shot_[\w-]+ may have moved or changed what it shows; look again$/)
  // A batch that sends a method and then clicks by a picture from before it stops at the click.
  const second = await look()
  const batch = await call('desktop_batch', { steps: [{ tool: 'desktop_cdp', args: raw('Page.reload') }, { tool: 'desktop_act', args: click(second) }, { tool: 'desktop_act', args: { act: 'type', window: 11, text: 'Harbour' } }] })
  assert.deepEqual([batch.isError, batch.structuredContent.failedAt, batch.structuredContent.results.length, batch.structuredContent.results[1]?.error?.code, batch.structuredContent.results[1]?.error?.detail?.reason], [true, 1, 2, 'stale_shot', 'cdp_method'])
  // The method, a look, the click is the order that works.
  const third = await look()
  assert.equal((await call('desktop_act', click(third))).isError, false)
  assert.deepEqual((sent as [string, unknown][]).map(([method]) => method), ['Page.getLayoutMetrics', 'Runtime.evaluate', 'Page.reload'])
  await rt.session.close()

  // The command line: the look, the method and the click are three processes. The mark is in the shots file, and
  // says there that it is of a method.
  const file = join(mkdtempSync(join(scratch, 'method-')), 'shots.json')
  const run = async (argv: string[], options: Record<string, string>) => {
    const scripted = new ScriptedHelper()
    const runtime = await createRuntime({ helper: scripted, policyPath: POLICY, caller: 'tester', shotsPath: file })
    recordingPage(runtime, [], 11)
    const { name, args } = toolCall(argv, options)
    try { return { result: await callTool(runtime, name, args) as any, sent: scripted.of('act').length } } finally { await runtime.session.close() }
  }
  const seen = (await run(['look'], { window: '11' })).result.shot as string
  const target = `shot:${seen}:400,300`
  assert.equal((await run(['act', 'click'], { window: '11', target, method: 'event' })).sent, 1)
  await run(['cdp'], { window: '11', method: 'Page.reload' })
  await assert.rejects(run(['act', 'click'], { window: '11', target, method: 'event' }), (e: unknown) => refusedAs('stale_shot')(e) && /^a DevTools method that you called on the page of window 11/.test((e as Error).message))
  const marked = (JSON.parse(readFileSync(file, 'utf8')) as { shots: { id: string; scrolled?: string; byMethod?: boolean }[] }).shots
  assert.deepEqual(marked.map(s => [s.id, s.scrolled, s.byMethod]), [[seen, 'tester', true]])
  // A look after the method is good in the next process too.
  const again = (await run(['look'], { window: '11' })).result.shot as string
  assert.equal((await run(['act', 'click'], { window: '11', target: `shot:${again}:400,300`, method: 'event' })).sent, 1)
})

test('the reported case is refused on every surface: a name beside a type is not an aim, and nothing is typed', async () => {
  const { helper, rt } = await runtime(noApps)
  const args = { act: 'type', window: 11, text: 'Mainland', name: 'Port' }
  const refused = await refusal(callTool(rt, 'desktop_act', args))
  assert.deepEqual(refused.toJSON(), {
    code: 'bad_request',
    message: 'act type does not take name (action, dialog take it, to aim by name give target "name:Port"). It takes expect, window, target, method, text, confirm, sensitive, generation, settleMs',
    sent: false,
    detail: { unknown: ['name'], suggestions: {} },
  })
  const reply = await new McpServer(rt).handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'desktop_act', arguments: args } })
  assert.deepEqual([(reply!.result as any).isError, (reply!.result as any).structuredContent.error], [true, refused.toJSON()])
  const cli = await run(...OFF, 'act', 'type', '--window', '11', '--text', 'Mainland', '--name', 'Port', '--compact')
  assert.deepEqual([cli.code, cli.json.error.code, cli.json.error.detail.unknown], [1, 'bad_request', ['name']])
  const batch = await refusal(callTool(rt, 'desktop_batch', { steps: [{ tool: 'desktop_act', args: { act: 'type', window: 11, text: 'Harbour' } }, { tool: 'desktop_act', args }] }))
  assert.match(batch.message, /^steps\[1\]: act type does not take name \(/)
  assert.deepEqual([helper.calls, rt.session.leases.all()], [[], []])
  // Which kinds read the key is said, several at once are named, and a word of the other tool is pointed at its own.
  const said = async (tool: string, call: Record<string, unknown>) => { const e = await refusal(callTool(rt, tool, { window: 11, ...call })); assert.equal(e.code, 'bad_request'); return e }
  assert.match((await said('desktop_act', { act: 'click', target: 'point:4,5', to: 'point:40,50', dy: 3 })).message, /^act click does not take to \(drag takes it\), dy \(scroll takes it\)\. It takes expect, window, target, method, button, count, mods, sensitive, generation, settleMs$/)
  assert.match((await said('desktop_act', { act: 'scroll', target: 'point:4,5', dy: 3, mods: ['shift'] })).message, /^act scroll does not take mods \(press, click, drag, keys take it\)\./)
  assert.match((await said('desktop_act', { act: 'press', target: 'ref:e3', name: 'Save' })).message, /^act press does not take name \(action, dialog take it, to aim by name give target "name:Save"\)\./)
  assert.match((await said('desktop_intent', { verb: 'click', target: 'Search', text: 'ferry' })).message, /^verb click does not take text \(set_field, choose take it\)\. It takes roi, trace, noProgress, expect, window, target, strategy, hint, button, count, timeoutMs$/)
  const drag = await said('desktop_intent', { verb: 'drag', target: 'Card', to: 'Done' })
  assert.match(drag.message, /^verb drag does not take target \(did you mean from\?\)\. It takes /)
  assert.deepEqual(drag.detail, { unknown: ['target'], suggestions: { target: 'from' } })
  assert.deepEqual((await said('desktop_intent', { intent: 'scroll_until', text: 'Sailing 9' })).detail, { unknown: ['text'], suggestions: { text: 'targetText' } })
  assert.match((await refusal(callTool(rt, 'desktop_clipboard', { action: 'write', text: 'sample', window: 11 }))).message, /^action write does not take window \(copy takes it\)\. It takes text$/)
  assert.deepEqual([helper.calls, rt.session.leases.all()], [[], []])
  // A refusal stays short. A long name is not said back, and the key that names the kind is not listed: the call has it.
  const long = await said('desktop_act', { act: 'drag', target: 'point:4,5', to: 'point:40,50', name: 'The crossing that leaves the island at seven' })
  assert.equal(long.message, 'act drag does not take name (action, dialog take it, to aim by name give target "name:..."). It takes expect, window, target, to, path, method, button, mods, sensitive, generation, settleMs')
  for (const call of [{ act: 'drag', target: 'point:4,5', to: 'point:40,50', name: 'AXShowMenu' }, { act: 'type', text: 'Harbour', name: 'The crossing that leaves the island at seven' }]) assert.ok(Buffer.byteLength((await said('desktop_act', call)).message) <= 200)
  assert.ok(Buffer.byteLength((await said('desktop_intent', { verb: 'scroll_until', targetText: 'Sailing 9', target: 'Timetable' })).message) <= 200)
  // A key given as null or left undefined is not given, as everywhere else.
  await callTool(rt, 'desktop_act', { act: 'type', window: 11, text: 'Harbour', name: null, to: undefined })
  assert.deepEqual(helper.of('act').map(a => [a.act, a.text, 'name' in a]), [['type', 'Harbour', false]])
  await rt.session.close()
})

test('a key of another kind at a value that asks for nothing is let through: a client that writes every key out is not refused', async () => {
  const { helper, rt } = await runtime(noApps)
  // False, nothing in a string or a list, and the default. Each ran before the kinds were checked, and the helper is
  // sent what it was sent then, but for keys and a path with nothing in them. Those its own parser refuses beside
  // any act, once the lease is taken: they go as if they had been left out, which is what they asked for.
  const filled: Record<string, unknown>[] = [
    { act: 'click', window: 11, target: 'ref:e3', confirm: false },
    { act: 'type', window: 11, text: 'Harbour', button: 'left', count: 1 },
    { act: 'keys', window: 11, keys: ['cmd+s'], mods: [], text: '' },
    { act: 'press', window: 11, target: 'ref:e3', text: '', keys: [], name: '', path: [], dx: 0, dy: 0, unit: 'line', confirm: false },
    { act: 'focus', window: 11, target: 'ref:e3', keys: '', mods: [], button: 'left', count: 1 },
  ]
  for (const call of filled) await callTool(rt, 'desktop_act', call)
  const arrives = ({ keys, path, ...call }: Record<string, unknown>) => ({ ...call, ...(call.act === 'keys' ? { keys } : {}), ...(call.target ? { target: { ref: 'e3' } } : {}) })
  // What the tool takes, as the helper got it. What the session adds for itself, a lease or the app rules, is not the tool's.
  const takes = TOOLS.find(t => t.name === 'desktop_act')!.inputSchema.properties
  const arrived = (sent: Record<string, unknown>) => Object.fromEntries(Object.entries(sent).filter(([key]) => key in takes))
  assert.deepEqual(helper.of('act').map(arrived), filled.map(arrives))
  // Beside every kind of act, and in a drag of its own that has a to: neither key reaches the helper, and nothing else is lost.
  const answers = recordingDialogs(rt)
  for (const [kind, [call]] of Object.entries(KINDS.desktop_act!.calls)) {
    for (const hollow of [{ path: [] }, ...(kind === 'keys' ? [] : [{ keys: [] }, { keys: '' }, { keys: [], path: [] }])]) {
      helper.calls = []
      const whole: Record<string, unknown> = { act: kind, window: 11, ...call, ...hollow }
      await callTool(rt, 'desktop_act', whole)
      if (kind === 'dialog') {
        assert.deepEqual(answers.pop(), [whole.name === 'accept', whole.text])
        assert.deepEqual(helper.of('act'), [])
        continue
      }
      const [sent] = helper.of('act')
      assert.deepEqual(Object.keys(arrived(sent!)).sort(), Object.keys(whole).filter(key => !(key in hollow)).sort(), `${kind} ${JSON.stringify(hollow)}`)
    }
    try { await rt.session.release(rt.caller, kind === 'dialog' ? -1 : 11) } catch { /* this kind took no lease */ }
  }
  const click = await callTool(rt, 'desktop_intent', { verb: 'click', window: 11, target: 'Save', submit: false, text: '', path: [], targetText: '', direction: 'down' }) as { ok: boolean; backendUsed?: string }
  assert.deepEqual([click.ok, click.backendUsed], [true, 'ax'])
  // In a later step of a batch it no longer stops the batch before step one.
  const batch = await callTool(rt, 'desktop_batch', { steps: [{ tool: 'desktop_act', args: { act: 'type', window: 11, text: 'Harbour' } }, { tool: 'desktop_act', args: { act: 'click', window: 11, target: 'ref:e3', confirm: false } }] }) as { ok: boolean; completed: number }
  assert.deepEqual([batch.ok, batch.completed], [true, 2])
  // From the command line the tool is asked, and only the missing helper stops it.
  const cli = await run(...OFF, 'act', 'type', '--window', '11', '--text', 'Harbour', '--count', '1', '--button', 'left', '--compact')
  assert.deepEqual([cli.code, cli.json.error.code], [1, 'unavailable'])
  // What a kind reads is as it was: no text is still a text to set, and clears the field.
  helper.calls = []
  await callTool(rt, 'desktop_act', { act: 'set_value', window: 11, target: 'ref:e3', text: '' })
  assert.deepEqual(helper.of('act').map(a => [a.act, a.text]), [['set_value', '']])
  // One step from such a value the key asks for something, and is refused as before.
  await rt.session.release(rt.caller, 11)
  helper.calls = []
  const asks: [tool: string, call: Record<string, unknown>, key: string][] = [
    ['desktop_act', { act: 'click', target: 'ref:e3', confirm: true }, 'confirm'], ['desktop_act', { act: 'type', text: 'Harbour', button: 'right' }, 'button'],
    ['desktop_act', { act: 'type', text: 'Harbour', count: 2 }, 'count'], ['desktop_act', { act: 'click', target: 'ref:e3', dx: 1 }, 'dx'],
    ['desktop_act', { act: 'click', target: 'ref:e3', unit: 'pixel' }, 'unit'], ['desktop_act', { act: 'click', target: 'ref:e3', text: ' ' }, 'text'],
    ['desktop_act', { act: 'click', target: 'ref:e3', keys: [''] }, 'keys'], ['desktop_intent', { verb: 'click', target: 'Save', submit: true }, 'submit'],
    ['desktop_intent', { verb: 'click', target: 'Save', direction: 'up' }, 'direction'], ['desktop_intent', { verb: 'click', target: 'Save', maxSteps: 40 }, 'maxSteps'],
    ['desktop_clipboard', { action: 'write', text: 'sample', includeTypes: true }, 'includeTypes'],
  ]
  for (const [tool, call, key] of asks) assert.deepEqual((await refusal(callTool(rt, tool, { ...(tool === 'desktop_clipboard' ? {} : { window: 11 }), ...call }))).detail?.unknown, [key], JSON.stringify(call))
  assert.deepEqual([helper.calls, rt.session.leases.all()], [[], []])
  // The clipboard's own rule is still its own, in its own words.
  assert.match((await refusal(callTool(rt, 'desktop_clipboard', { action: 'write', text: 'sample', includeTypes: false }))).message, /^Clipboard needs read, write with text, or copy with a native window\./)
  await rt.session.close()
})

test('what a kind needs is asked before the desktop is: no lease is taken for a call that cannot run', async () => {
  const { helper, rt } = await runtime(noApps)
  const click = 'click needs a target: a ref, a name, text, a selector, a point, or a hint for a pointer model'
  const needs: [tool: string, call: Record<string, unknown>, message: string][] = [
    ['desktop_act', { act: 'press' }, 'press needs target'],
    ['desktop_act', { act: 'click', button: 'right' }, 'click needs target'],
    ['desktop_act', { act: 'scroll' }, 'scroll needs dx or dy'],
    ['desktop_act', { act: 'scroll', target: 'point:4,5' }, 'scroll needs dx or dy'],
    ['desktop_act', { act: 'scroll', target: 'point:4,5', dx: 0, dy: 0 }, 'scroll needs dx or dy'],
    ['desktop_act', { act: 'focus' }, 'focus needs target, or method foreground to bring the window forward'],
    ['desktop_act', { act: 'action', target: 'ref:e3' }, 'action needs target {ref} and name'],
    ['desktop_act', { act: 'action', name: 'AXShowMenu' }, 'action needs target {ref} and name'],
    ['desktop_act', { act: 'set_value', target: 'ref:e3' }, 'set_value needs target and text'],
    ['desktop_act', { act: 'drag', target: 'point:4,5' }, 'drag needs target and to'],
    ['desktop_act', { act: 'drag', to: 'point:4,5' }, 'drag needs target and to'],
    ['desktop_act', { act: 'drag', target: 'point:4,5', path: [] }, 'drag needs target and to'],
    ['desktop_act', { act: 'type' }, 'type needs text'],
    ['desktop_act', { act: 'type', target: 'ref:e3' }, 'type needs text'],
    ['desktop_act', { act: 'keys' }, 'keys needs keys'],
    ['desktop_act', { act: 'keys', keys: [] }, 'keys needs keys'],
    // Beside keys, the helper reads neither: the modifier was dropped and a bare s typed.
    ['desktop_act', { act: 'keys', keys: ['s'], mods: ['cmd'] }, 'mods go with one key given as text. Beside keys, write them in each combination, as "cmd+s"'],
    ['desktop_act', { act: 'keys', keys: ['return'], text: 'Harbour' }, 'keys takes keys, or one key as text, not both'],
    ['desktop_intent', { verb: 'click' }, click], ['desktop_intent', { verb: 'click', target: '' }, click], ['desktop_intent', { verb: 'click', target: {}, button: 'right' }, click],
    ['desktop_intent', { verb: 'drag', from: 'Card' }, 'drag needs from and to, or a hint for a pointer model'],
    ['desktop_intent', { verb: 'set_field', target: 'Subject' }, 'set_field needs a target and text'],
    ['desktop_intent', { verb: 'set_field', text: 'Hello', hint: 'the subject line' }, 'set_field needs a target and text'],
    ['desktop_intent', { verb: 'choose', target: 'Deck' }, 'choose needs a target and text: the option to choose'],
    ['desktop_intent', { verb: 'choose', text: 'Upper' }, 'choose needs a target and text: the option to choose'],
    ['desktop_intent', { verb: 'menu' }, 'menu needs a path of item names'],
    ['desktop_intent', { verb: 'menu', path: [] }, 'menu needs a path of item names'],
    ['desktop_intent', { verb: 'menu', path: 'File > ' }, 'menu needs a path of item names'],
    ['desktop_intent', { verb: 'scroll_until', container: 'ref:e3' }, 'scroll_until needs targetText'],
    ['desktop_intent', { verb: 'scroll_until', targetText: ' ' }, 'scroll_until needs targetText'],
  ]
  for (const [tool, call, message] of needs) {
    const refused = await refusal(callTool(rt, tool, { window: 11, ...call }))
    assert.deepEqual([refused.code, refused.message], ['bad_request', message], JSON.stringify(call))
  }
  assert.equal((await refusal(callTool(rt, 'desktop_clipboard', { action: 'write' }))).message, 'action write needs text')
  assert.equal((await refusal(callTool(rt, 'desktop_clipboard', { action: 'copy', includeTypes: true }))).message, 'action copy needs window')
  // The same over MCP and in a batch, where it is known before the first step.
  const reply = await new McpServer(rt).handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'desktop_intent', arguments: { verb: 'click', window: 11 } } })
  assert.deepEqual([(reply!.result as any).isError, (reply!.result as any).structuredContent.error], [true, { code: 'bad_request', message: click, sent: false }])
  assert.deepEqual([helper.calls, rt.session.leases.all()], [[], []])
  // A page has rules of its own, and they are still the page's to give.
  for (const call of [{ act: 'type', window: -1, text: 'Harbour', confirm: true }, { act: 'click', window: 11, method: 'cdp' }, { act: 'focus', window: 11, method: 'cdp' }]) {
    assert.notEqual((await refusal(callTool(rt, 'desktop_act', call))).code, 'bad_request', JSON.stringify(call))
  }
  // The words for an intent are the router's own: it is asked the same, and says the same.
  for (const [tool, call, message] of needs) {
    if (tool !== 'desktop_intent') continue
    const routed = await rt.session.intent(rt.caller, { window: 11, ...call } as unknown as Intent)
    assert.deepEqual([routed.ok, routed.error?.code, routed.error?.message], [false, 'bad_request', message], JSON.stringify(call))
  }
  await rt.session.close()
})

test('a value of the wrong type is refused by name, never coerced, dropped or left to crash after the act', async () => {
  const { helper, rt } = await runtime(noApps)
  const said = async (tool: string, args: Record<string, unknown>) => { const e = await refusal(callTool(rt, tool, args)); assert.equal(e.code, 'bad_request', JSON.stringify(args)); return e.message }
  // "false" was true, and submitted the form.
  assert.equal(await said('desktop_intent', { verb: 'set_field', window: 11, target: 'Subject', text: 'Hello', submit: 'false' }), 'submit is true or false, not "false"')
  // The click went through and the reply was a TypeError.
  assert.equal(await said('desktop_act', { act: 'click', window: 11, target: 'ref:e3', mods: 'cmd' }), 'mods is a list of strings, not "cmd"')
  // The filter was dropped and every window listed.
  assert.equal(await said('desktop_windows', { app: ['Timetable'] }), 'app is a string, not ["Timetable"]')
  assert.equal(await said('desktop_health', { force: 'false' }), 'force is true or false, not "false"')
  assert.equal(await said('desktop_act', { act: 'click', window: 11, target: 'ref:e3', count: 2.5 }), 'count is a whole number, not 2.5')
  assert.equal(await said('desktop_act', { act: 'click', window: 11, target: 'ref:e3', count: '2' }), 'count is a whole number, not "2"')
  assert.equal(await said('desktop_act', { act: 'tap', window: 11, target: 'ref:e3' }), 'act is one of press, action, click, drag, scroll, type, keys, set_value, focus, dialog, not "tap"')
  assert.equal(await said('desktop_act', { act: 'keys', window: 11, keys: 13 }), 'keys is a list of strings or a string, not 13')
  assert.equal(await said('desktop_act', { act: 'keys', window: 11, keys: ['cmd+s', 13] }), 'keys is a list of strings or a string, not ["cmd+s",13]')
  assert.equal(await said('desktop_act', { act: 'type', window: 11, text: 2026 }), 'text is a string, not 2026')
  assert.equal(await said('desktop_act', { act: 'press', window: 11, target: 'ref:e3', method: 'mouse' }), 'method is one of auto, ax, event, foreground, cdp, not "mouse"')
  assert.equal(await said('desktop_intent', { verb: 'click', window: 11, target: 'Save', strategy: 'mouse' }), 'strategy is one of auto, ax, cdp, vla, event, foreground, not "mouse"')
  assert.equal(await said('desktop_intent', { verb: 'menu', window: 11, path: { item: 'File' } }), 'path is a list of strings or a string, not {"item":"File"}')
  assert.equal(await said('desktop_look', { window: 11, edge: '960' }), 'edge is a whole number, not "960"')
  assert.equal(await said('desktop_ax', { window: 11, query: 'Save', waitMs: 30001 }), 'waitMs is a whole number from 0 to 30000, not 30001')
  assert.equal(await said('desktop_window', { window: 11, width: 0 }), 'width is a number above 0, not 0')
  assert.equal(await said('desktop_window', { window: 11, display: 'left' }), 'display is one of main, secondary or a whole number of at least 1, not "left"')
  assert.equal(await said('desktop_vla', { window: 11, instructions: 'Click Save' }), 'instructions is a list of strings, not "Click Save"')
  assert.equal(await said('desktop_cdp', { window: 11, method: 'Page.reload', params: 'ignoreCache' }), 'params is an object, not "ignoreCache"')
  assert.equal(await said('desktop_open', { app: 'Timetable', activate: 'true' }), 'activate is true or false, not "true"')
  assert.equal(await said('desktop_policy', { action: 'check', actionClass: 'act.background', userActive: 'false' }), 'userActive is true or false, not "false"')
  assert.equal(await said('desktop_batch', { steps: [{ tool: 'desktop_health' }], continueOnError: 'true' }), 'continueOnError is true or false, not "true"')
  assert.equal(await said('desktop_clipboard', { action: 'paste' }), 'action is one of read, write, copy, not "paste"')
  // A long value is cut short in the reply.
  assert.equal(await said('desktop_windows', { app: Array.from({ length: 5000 }, () => 'Timetable') }), `app is a string, not ${JSON.stringify(Array.from({ length: 5 }, () => 'Timetable')).slice(0, 40)}...`)
  // A window is a number, or the digits of one.
  for (const window of ['eleven', 1.5, true, [11], '11.0']) assert.equal(await said('desktop_look', { window }), 'window must be a window number', JSON.stringify(window))
  assert.equal(await said('desktop_clipboard', { action: 'copy', window: '11' }), 'window must be a window number')
  assert.deepEqual([helper.calls, rt.session.leases.all()], [[], []])
  await callTool(rt, 'desktop_look', { window: '11' })
  // Null is not given, as before.
  await callTool(rt, 'desktop_windows', { app: null, onScreenOnly: null })
  assert.deepEqual(helper.calls.map(c => c.op).filter(op => op === 'capture' || op === 'windows').slice(-2), ['capture', 'windows'])
  await rt.session.close()
})

test('keys given as one string is a list of one on both routes: never pressed letter by letter, and never split here', async () => {
  const { helper, rt } = await runtime(noApps)
  // A page that writes down the keys it is asked for: one at a time, as the session asks today, or as the list it
  // was handed, if the session comes to hand over the whole of it. The methods are replaced on a real CdpBackend, as in the router's tests.
  const pressed: string[] = []
  const page = rt.registry.attachCdp(Object.assign(new CdpBackend({ wsUrl: 'ws://page/1', bundle: 'com.example.browser', title: 'Timetable', webSocket: () => { throw new Error('the fake page has no socket') } }), {
    key: async (key: string) => { pressed.push(key) }, keys: async (keys: string | readonly string[]) => { pressed.push(...[keys].flat()) },
    pageInfo: async () => ({ title: 'Timetable', url: 'https://timetable.example/' }), blocker: async () => undefined, viewport: async () => ({ width: 1280, height: 800, scale: 1 }),
  }))
  const written = ['cmd+s', 'cmd+,', 'cmd+a,delete', 'Enter']
  for (const keys of written) {
    await callTool(rt, 'desktop_act', { act: 'keys', window: 11, keys })
    await callTool(rt, 'desktop_act', { act: 'keys', window: page, keys })
  }
  // A native window: the helper reads each item of a list as it read a string, so what a string meant there is unchanged.
  assert.deepEqual(helper.of('act').map(a => a.keys), written.map(keys => [keys]))
  // A page: "cmd+s" was sent as c, m, d, +, s. It gets what the list of one always sent.
  assert.deepEqual(pressed, written)
  // The list is as it was on both, and a string inside it is not looked into either.
  pressed.length = 0
  helper.calls = []
  await callTool(rt, 'desktop_act', { act: 'keys', window: 11, keys: ['cmd+a', 'delete'] })
  await callTool(rt, 'desktop_act', { act: 'keys', window: page, keys: ['Tab', 'Enter'] })
  assert.deepEqual([helper.of('act').map(a => a.keys), pressed], [[['cmd+a', 'delete']], ['Tab', 'Enter']])
  // In a batch a string passes the check before step one, and reaches both the same way.
  pressed.length = 0
  helper.calls = []
  const batch = await callTool(rt, 'desktop_batch', { steps: [{ tool: 'desktop_act', args: { act: 'keys', window: 11, keys: 'cmd+s' } }, { tool: 'desktop_act', args: { act: 'keys', window: page, keys: 'Enter' } }] }) as { ok: boolean; completed: number }
  assert.deepEqual([batch.ok, batch.completed, helper.of('act').map(a => a.keys), pressed], [true, 2, [['cmd+s']], ['Enter']])
  // No keys is no keys, however it is written and wherever it goes. An item with nothing in it is no key either:
  // the helper passed over it, and a page was sent a key with no name.
  helper.calls = []
  pressed.length = 0
  const empty = (at: number) => `keys[${at}] is empty. Each is a key or a combination, as "return" or "cmd+s"`
  for (const window of [11, page]) {
    for (const keys of ['', [], ['']]) assert.equal((await refusal(callTool(rt, 'desktop_act', { act: 'keys', window, keys }))).message, 'keys needs keys', `${window}: ${JSON.stringify(keys)}`)
    assert.equal((await refusal(callTool(rt, 'desktop_act', { act: 'keys', window, keys: ['cmd+s', ''] }))).message, empty(1))
    assert.equal((await refusal(callTool(rt, 'desktop_act', { act: 'keys', window, keys: ['', 'Enter', ''] }))).message, empty(0))
  }
  for (const [keys, message] of [['', 'keys needs keys'], [['Enter', ''], empty(1)]] as const) assert.equal((await refusal(callTool(rt, 'desktop_act', { act: 'keys', window: 11, method: 'cdp', keys }))).message, message)
  // No key at all is the same, left out or given as a text with nothing in it: a page pressed nothing and answered
  // done, and the helper was asked, with a lease, for what it refuses.
  for (const window of [11, page]) {
    for (const none of [{}, { text: '' }, { mods: ['cmd'] }, { text: '', mods: ['cmd'] }, { keys: null, text: null }]) assert.equal((await refusal(callTool(rt, 'desktop_act', { act: 'keys', window, ...none }))).message, 'keys needs keys', `${window}: ${JSON.stringify(none)}`)
  }
  for (const none of [{}, { text: '' }]) assert.equal((await refusal(callTool(rt, 'desktop_act', { act: 'keys', window: 11, method: 'cdp', ...none }))).message, 'keys needs keys')
  assert.equal((await refusal(callTool(rt, 'desktop_batch', { steps: [{ tool: 'desktop_act', args: { act: 'keys', window: page, keys: 'Enter' } }, { tool: 'desktop_act', args: { act: 'keys', window: page } }] }))).message, 'steps[1]: keys needs keys')
  // A batch knows before its first step, so the keys before the empty one are not pressed either.
  assert.equal((await refusal(callTool(rt, 'desktop_batch', { steps: [{ tool: 'desktop_act', args: { act: 'keys', window: page, keys: 'Enter' } }, { tool: 'desktop_act', args: { act: 'keys', window: page, keys: ['Tab', ''] } }] }))).message, `steps[1]: ${empty(1)}`)
  // Spaces separate combinations on both routes. The space bar is written as space.
  assert.equal((await refusal(callTool(rt, 'desktop_act', { act: 'keys', window: 11, keys: '  ' }))).message, 'keys needs keys')
  for (const blank of [{ keys: [' '] }, { keys: [' ', '  '] }, { text: ' ' }, { text: ' ', mods: ['cmd'] }]) assert.equal((await refusal(callTool(rt, 'desktop_act', { act: 'keys', window: 11, ...blank }))).message, 'keys needs keys', JSON.stringify(blank))
  // What goes beside keys is the same for a string.
  assert.equal((await refusal(callTool(rt, 'desktop_act', { act: 'keys', window: 11, keys: 's', mods: ['cmd'] }))).message, 'mods go with one key given as text. Beside keys, write them in each combination, as "cmd+s"')
  assert.equal((await refusal(callTool(rt, 'desktop_act', { act: 'click', window: 11, target: 'ref:e3', keys: 'cmd+s' }))).message.split('.')[0], 'act click does not take keys (keys takes it)')
  assert.deepEqual([helper.of('act'), pressed], [[], []])
  await assert.rejects(callTool(rt, 'desktop_act', { act: 'keys', window: page, keys: ' ' }), /between 1 and 32 key combinations/)
  await callTool(rt, 'desktop_act', { act: 'keys', window: page, keys: 'space' })
  assert.deepEqual(pressed, ['space'])
  await rt.session.close()
})

for (const tool of TOOLS) test(`${tool.name} refuses a wrongly typed value for each key it takes, before the helper hears of the call`, async () => {
  const { helper, rt } = await runtime(noApps)
  const boolean = (schema: any): boolean => schema.type === 'boolean' || (schema.anyOf ?? []).some(boolean)
  for (const [key, schema] of Object.entries(tool.inputSchema.properties)) {
    const refused = await refusal(callTool(rt, tool.name, { ...PLAIN[tool.name], [key]: boolean(schema) ? 'yes' : true }))
    assert.equal(refused.code, 'bad_request', `${key}: ${refused.message}`)
    assert.ok(refused.message.includes(key), `${key}: ${refused.message}`)
  }
  assert.deepEqual([helper.calls, rt.session.leases.all()], [[], []])
  await rt.session.close()
})

test('a batch checks every step in full before step one: a wrong value, kind, target or region in a later step runs nothing', async () => {
  const { helper, rt } = await runtime(noApps)
  const type = { tool: 'desktop_act', args: { act: 'type', window: 11, text: 'Harbour' } }
  const act = (args: object) => ({ tool: 'desktop_act', args: { window: 11, ...args } })
  const intent = (args: object) => ({ tool: 'desktop_intent', args: { window: 11, ...args } })
  const later: [step: object, message: RegExp][] = [
    [act({ act: 'tap', target: 'ref:e3' }), /^steps\[1\]: act is one of press, action, click, /],
    [intent({ verb: 'press', target: 'Save' }), /^steps\[1\]: verb is one of click, drag, set_field, menu, scroll_until, choose, not "press"$/],
    [intent({ verb: 'click', target: 'Save', strategy: 'mouse' }), /^steps\[1\]: strategy is one of auto, ax, cdp, vla, event, foreground, not "mouse"$/],
    [act({ act: 'click', target: 'point:oops' }), /^steps\[1\]: target: a point is \{x, y\} or "x,y"$/],
    [act({ act: 'click', target: 'two words' }), /^steps\[1\]: target is \{ref\}, /],
    [act({ act: 'drag', target: 'ref:e3', to: { point: { x: 1 } } }), /^steps\[1\]: to: a point is \{x, y\} or "x,y"$/],
    [act({ act: 'drag', target: 'ref:e3', path: ['point:1,2', 'point:oops'] }), /^steps\[1\]: path\[1\]: a point is \{x, y\} or "x,y"$/],
    [act({ act: 'drag', target: 'ref:e3', path: 'point:1,2' }), /^steps\[1\]: path is a list of targets$/],
    [intent({ verb: 'click', target: { point: 'oops' } }), /^steps\[1\]: target: a point is \{x, y\} or "x,y"$/],
    [intent({ verb: 'scroll_until', targetText: 'Sailing 9', container: 7 }), /^steps\[1\]: container is a name, or an object with any of /],
    [{ tool: 'desktop_look', args: { window: 11, crop: '1,2,3' } }, /^steps\[1\]: crop is \{x, y, width, height\} or "x,y,w,h" in window points/],
    [{ tool: 'desktop_look', args: { window: 11, edge: 0 } }, /^steps\[1\]: edge is the longest side of the image in pixels$/],
    [{ tool: 'desktop_vla', args: { window: 11, instruction: 'Click Save', roi: { x: 1, y: 2, width: 0, height: 4 } } }, /^steps\[1\]: roi is \{x, y, width, height\} or "x,y,w,h" in window points/],
    [{ tool: 'desktop_vla', args: { window: 11, instruction: 'Click Save', noProgress: { minCalls: 1 } } }, /^steps\[1\]: noProgress\.minCalls must be an integer of at least 2$/],
    [intent({ verb: 'set_field', target: 'Subject', text: 'Hello', submit: 'false' }), /^steps\[1\]: submit is true or false, not "false"$/],
    [act({ act: 'click', target: 'ref:e3', mods: 'cmd' }), /^steps\[1\]: mods is a list of strings, not "cmd"$/],
    [act({ act: 'click', target: 'ref:e3', count: 2.5 }), /^steps\[1\]: count is a whole number, not 2\.5$/],
    [act({ act: 'type', text: 'Mainland', name: 'Port' }), /^steps\[1\]: act type does not take name \(/],
    [intent({ verb: 'click', target: 'Search', text: 'ferry' }), /^steps\[1\]: verb click does not take text \(set_field, choose take it\)/],
    [act({ act: 'dialog', window: -1, name: 'yes' }), /^steps\[1\]: a dialog act needs name accept or dismiss/],
    [act({ act: 'dialog', window: -1, name: 'accept', method: 'ax' }), /^steps\[1\]: a dialog act goes to the page over DevTools/],
    [act({ act: 'dialog', window: -1, name: 'accept', dialog: 'sheet' }), /^steps\[1\]: dialog is one of alert, confirm, prompt, beforeunload, not "sheet"$/],
    [act({ act: 'click', target: 'ref:e3', dialog: 'confirm' }), /^steps\[1\]: act click does not take dialog \(dialog takes it\)/],
    [act({ act: 'action', name: 'choose', target: 'ref:e3' }), /^steps\[1\]: choose needs text/],
    [intent({ verb: 'choose', target: 'Deck', text: ' ' }), /^steps\[1\]: choose needs a target and text/],
    [intent({ verb: 'choose', target: 'Deck', text: 'Main\nUpper' }), /^steps\[1\]: choose takes one option/],
    [act({ act: 'action', name: 'Choose', target: 'ref:e3', text: 'x'.repeat(201) }), /^steps\[1\]: choose takes one option/],
    [act({ act: 'keys', window: -1, keys: ['Enter', 'bogus'] }), /^steps\[1\]: unknown key "bogus"/],
    [act({ act: 'keys', method: 'cdp', text: 's', mods: ['bogus'] }), /^steps\[1\]: unknown modifier "bogus"/],
    [act({ act: 'type' }), /^steps\[1\]: type needs text$/],
    [act({ act: 'drag', target: 'ref:e3' }), /^steps\[1\]: drag needs target and to$/],
    [intent({ verb: 'set_field', target: 'Subject' }), /^steps\[1\]: set_field needs a target and text$/],
    [intent({ verb: 'click' }), /^steps\[1\]: click needs a target: /],
    [act({ act: 'press', window: 'eleven', target: 'ref:e3' }), /^steps\[1\]: window must be a window number$/],
    [{ tool: 'desktop_ax', args: { window: 11, query: 'Save', waitMs: 30001 } }, /^steps\[1\]: waitMs is a whole number from 0 to 30000, not 30001$/],
    [{ tool: 'desktop_open', args: { app: ' ' } }, /^steps\[1\]: app is an app name such as "Numbers"$/],
    [{ tool: 'desktop_quit', args: { app: 7 } }, /^steps\[1\]: app is a string, not 7$/],
    [{ tool: 'desktop_cdp', args: { window: 11 } }, /^steps\[1\]: method is a DevTools method name such as Page\.navigate$/],
    [{ tool: 'desktop_lease', args: { action: 'grab', window: 11 } }, /^steps\[1\]: action is one of list, hold, release, not "grab"$/],
    [{ tool: 'desktop_lease', args: { action: 'hold' } }, /^steps\[1\]: window must be a window number$/],
    [{ tool: 'desktop_policy', args: { action: 'check' } }, /^steps\[1\]: actionClass is one of observe\.metadata, /],
    [{ tool: 'desktop_clipboard', args: { action: 'write', text: 'sample', window: 11 } }, /^steps\[1\]: action write does not take window \(copy takes it\)/],
    [{ tool: 'desktop_clipboard', args: { action: 'copy' } }, /^steps\[1\]: action copy needs window$/],
    // The step's own wait is for a window that is not there yet: on any other step it was dropped.
    [{ ...act({ act: 'press', target: 'ref:e3' }), waitMs: 500 }, /^steps\[1\]: waitMs on a step is the wait for window "\$new" or "\$opened", which this step does not ask for$/],
    [{ tool: 'desktop_ax', args: { window: 11, query: 'Save' }, waitMs: 500 }, /^steps\[1\]: waitMs on a step is the wait for window "\$new" or "\$opened", which this step does not ask for\. A wait for a match or a listing goes in args$/],
  ]
  for (const [step, message] of later) {
    for (const continueOnError of [false, true]) {
      const refused = await refusal(callTool(rt, 'desktop_batch', { steps: [type, step], continueOnError }))
      assert.equal(refused.code, 'bad_request', JSON.stringify(step))
      assert.match(refused.message, message, JSON.stringify(step))
    }
  }
  // A step in a window that is not there yet is checked like any other.
  const opens = act({ act: 'press', target: 'ref:e3' })
  const fresh = (args: object) => refusal(callTool(rt, 'desktop_batch', { steps: [opens, { tool: 'desktop_act', args: { window: '$new', ...args } }] }))
  assert.equal((await fresh({ act: 'type', text: 7 })).message, 'steps[1]: text is a string, not 7')
  assert.equal((await fresh({ act: 'click', target: 'point:oops', waitMs: 500 })).message, 'steps[1]: target: a point is {x, y} or "x,y"')
  assert.deepEqual((await fresh({ act: 'type', text: 'Mainland', name: 'Port' })).detail?.unknown, ['name'])
  assert.deepEqual([helper.calls, rt.session.leases.all()], [[], []], 'no step of any of them ran')
  // Over MCP and from the command line it is the same refusal, and exit 1.
  const steps = [type, act({ act: 'click', target: 'ref:e3', mods: 'cmd' })]
  const reply = await new McpServer(rt).handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'desktop_batch', arguments: { steps } } })
  assert.deepEqual([(reply!.result as any).isError, (reply!.result as any).structuredContent.error], [true, { code: 'bad_request', message: 'steps[1]: mods is a list of strings, not "cmd"' }])
  const cli = await run('batch', '--steps', JSON.stringify(steps), '--compact', ...OFF)
  assert.deepEqual([cli.code, cli.json.error.message], [1, 'steps[1]: mods is a list of strings, not "cmd"'])
  assert.deepEqual(helper.calls, [])
  // Corrected, the batch runs whole: every kind of step, and a window that opens on the way.
  const done = await callTool(rt, 'desktop_batch', { steps: [
    type, act({ act: 'click', target: 'ref:e3', mods: ['cmd'] }), act({ act: 'drag', target: 'ref:e3', to: { point: { x: 1, y: 2 } }, path: ['point:1,2'] }),
    intent({ verb: 'set_field', target: 'Save', text: 'Hello', submit: false }), { tool: 'desktop_look', args: { window: 11, crop: '1,2,30,40', edge: 640 } },
    { tool: 'desktop_ax', args: { window: 11, query: 'Save', waitMs: 0 } }, { tool: 'desktop_lease', args: { action: 'list' } }, { tool: 'desktop_health' },
  ] }) as { ok: boolean; completed: number; total: number }
  assert.deepEqual([done.ok, done.completed, done.total], [true, 8, 8])
  await rt.session.close()
})

test('a command refuses an option it does not take, with the nearest it does, and exits 2', async () => {
  const stray = async (...argv: string[]) => { const result = await runRefused(...argv); assert.deepEqual([result.code, result.out], [2, ''], argv.join(' ')); return result.err }
  assert.equal(await stray('windows', '--apps', 'Timetable'), 'clara-screen: windows does not take --apps (did you mean --app?). It takes --app, --title-contains, --on-screen-only, --wait-ms, --gone, --lines, --no-system-chrome, --orient, --look and the options every command does\nRun clara-screen help for the commands.')
  assert.match(await stray('ax', '--window', '11', '--exact_name', 'Save'), /ax does not take --exact_name \(did you mean --exact-name\?\)\. It takes --window, --query, /)
  assert.match(await stray('ax', '--window', '11', '--exactName', 'Save', '--refresh', '1'), /--exactName \(did you mean --exact-name\?\), --refresh \(did you mean --fresh\?\)/)
  // An aim spelt as its own option is the target.
  assert.match(await stray('act', 'type', '--window', '11', '--text', 'Harbour', '--ref', 'e5'), /act does not take --ref \(did you mean --target\?\)\. It takes --window, --target, --from, --to, /)
  assert.match(await stray('intent', 'click', '--window', '11', '--name', 'Save', '--role', 'button'), /intent does not take --name \(did you mean --target\?\), --role \(did you mean --target\?\)\. It takes /)
  assert.match(await stray('act', 'press', '--window', '11', '--exact-name', 'Save', '--role', 'button'), /act does not take --exact-name \(did you mean --target\?\), --role \(did you mean --target\?\)\. It takes /)
  assert.match(await stray('intent', 'click', '--window', '11', '--selector', '#save', '--description', 'the blue button'), /intent does not take --selector \(did you mean --target\?\), --description \(did you mean --target\?\)\. It takes /)
  assert.match(await stray('intent', 'click', '--window', '11', '--exact-name', 'Save'), /intent does not take --exact-name \(did you mean --target\?\)\. It takes --window, --target, /)
  // And not where it does not: an act target has no selector and no description.
  assert.match(await stray('act', 'click', '--window', '11', '--selector', '#save'), /act does not take --selector\. It takes --window, --target, /)
  assert.match(await stray('act', 'click', '--window', '11', '--description', 'the blue button'), /act does not take --description\. It takes --window, --target, /)
  assert.match(await stray('look', '--window', '11', '--ref', 'e5'), /look does not take --ref\. It takes --window, --out, /)
  // choose takes no position, on the command line as over MCP: the option that is meant is pressed by its ref.
  assert.match(await stray('intent', 'choose', '--window', '11', '--target', 'Deck', '--text', 'Main deck', '--index', '2'), /intent does not take --index\. It takes /)
  assert.match(await stray('look', '--window', '11', '--querry', 'Save'), /look does not take --querry\. It takes --window, --out, /)
  assert.match(await stray('health', '--window', '11'), /health does not take --window\. It takes --force and the options every command does/)
  assert.match(await stray('open', '--app', 'Timetable', '--timeout', '500'), /open does not take --timeout \(did you mean --timeout-ms\?\)/)
  assert.match(await stray('batch', '--steps', '[{"tool":"desktop_health"}]', '--compact_steps', '1'), /--compact_steps \(did you mean --compact-steps\?\)/)
  assert.match(await stray('call', 'desktop_windows', '--app', 'Timetable'), /call does not take --app\. It takes --args and the options every command does/)
  // A misspelt option every command takes is the wrong profile, policy or helper for the run: refused too.
  for (const command of [['mcp'], ['windows'], ['policy', 'show'], ['vla-check'], ['version'], ['tools']]) {
    assert.match(await stray(...command, '--profle', 'readonly'), /does not take --profle \(did you mean --profile\?\)/, command.join(' '))
  }
  assert.match(await stray('version', '--verbose', '1'), /version does not take --verbose\. It takes only the options every command does/)
  assert.match(await stray('setup', '--jsn', '1'), /setup does not take --jsn \(did you mean --json\?\)/)
  // A misspelt switch takes the next word for its value, or is last and has none: it is named either way.
  assert.match(await stray('ax', '--window', '11', '--frsh', '--query', 'Save'), /ax does not take --frsh \(did you mean --fresh\?\)/)
  assert.equal(await stray('health', '--frce'), 'clara-screen: health does not take --frce (did you mean --force?). It takes --force and the options every command does')
  assert.equal(await stray('windows', '--app'), 'clara-screen: --app needs a value')
  // The options every command takes stay good on every command, and a known option still does its work.
  const everywhere = ['--caller', 'tester', '--profile', 'readonly', '--audit', join(scratch, 'strict-audit.jsonl'), '--shots-file', 'off', '--vla-url', 'ws://127.0.0.1:9/ws', '--cdp-window', '11', '--surface', 'local-macos', '--colour', '#2f6fd0', '--compact']
  for (const command of [['policy', 'show'], ['health'], ['lease', 'list'], ['version'], ['tools']]) {
    assert.equal((await run(...OFF, ...everywhere, ...command)).code, 0, command.join(' '))
  }
  assert.equal((await run(...OFF, 'policy', 'check', '--class', 'act.background', '--bundle', 'com.apple.Mail', '--for', 'agent-7', '--trust-tier', 'local', '--user-idle')).code, 0)
  assert.equal((await run(...OFF, 'version', '--cdp-url', 'http://127.0.0.1:9/json')).code, 0)
  assert.equal((await run(...OFF, 'policy', 'show', '--color', '#2f6fd0', '--pretty')).code, 0)
  assert.match(await stray('policy', 'show', '--colur', '#2f6fd0'), /policy does not take --colur \(did you mean --colou?r\?\)/)
  assert.match(await stray('health', '--prety'), /health does not take --prety \(did you mean --pretty\?\)/)
})

test('a word a command does not take, a value on a switch and an aim given twice are refused, not dropped', async () => {
  const stray = async (...argv: string[]) => { const result = await runRefused(...argv); assert.deepEqual([result.code, result.out], [2, ''], argv.join(' ')); return result.err.split('\n')[0] }
  // The word was dropped and every window listed, with exit 0.
  assert.equal(await stray('windows', 'Timetable'), 'clara-screen: windows takes no word after it, not Timetable. Filter by app with --app')
  assert.equal(await stray('call', 'desktop_windows', '{"app":"Timetable"}'), 'clara-screen: call takes one word after it, the tool, not {"app":"Timetable"}. The tool\'s arguments go in --args \'{...}\'')
  assert.equal(await stray('health', 'now'), 'clara-screen: health takes no word after it, not now')
  assert.equal(await stray('look', '11'), 'clara-screen: look takes no word after it, not 11')
  assert.equal(await stray('act', 'click', 'e3', '--window', '11'), 'clara-screen: act takes one word after it, the kind of act, not e3')
  assert.equal(await stray('intent', 'click', 'Save', 'now', '--window', '11'), 'clara-screen: intent takes one word after it, the verb, not Save now')
  assert.equal(await stray('lease', 'hold', '11'), 'clara-screen: lease takes one word after it, list, hold or release, not 11')
  assert.equal(await stray('policy', 'check', 'act.background'), 'clara-screen: policy takes one word after it, show, profiles or check, not act.background')
  assert.equal(await stray('clipboard', 'read', 'text'), 'clara-screen: clipboard takes one word after it, read, write or copy, not text')
  assert.equal(await stray('window', '11', '40', '60'), 'clara-screen: window takes one word after it, the window number, not 40 60')
  assert.equal(await stray('open', 'Timetable', 'Almanac'), 'clara-screen: open takes one word after it, the app, not Almanac')
  assert.equal(await stray('quit', '--app', 'Timetable', 'Almanac'), 'clara-screen: quit takes the app as --app or as one word after it, not both')
  for (const command of ['version', 'tools', 'mcp', 'vla-check', 'setup', 'batch', 'ax', 'vla', 'cdp']) assert.equal(await stray(command, 'now'), `clara-screen: ${command} takes no word after it, not now`)
  assert.equal(await stray('launch-at-login', 'on', 'now'), 'clara-screen: launch-at-login takes one word after it, status, on or off, not now')
  assert.equal(await stray('windows', ...Array.from({ length: 9 }, (_, i) => `w${i}`)), 'clara-screen: windows takes no word after it, not w0 w1 w2 and 6 more. Filter by app with --app')
  assert.equal(await stray('windows', 'T'.repeat(5000)), `clara-screen: windows takes no word after it, not ${'T'.repeat(40)}.... Filter by app with --app`)
  // A switch is on by being there: the word after it was dropped, so false forced the probe.
  assert.equal(await stray('health', '--force', 'false'), 'clara-screen: --force is a switch and takes no value: leave it out, or write --force=false')
  assert.equal(await stray('intent', 'set_field', '--window', '11', '--target', 'Subject', '--text', 'Hello', '--submit', 'true'), 'clara-screen: --submit is a switch and takes no value: write it alone, or write --submit=true')
  assert.equal(await stray('health', '--force=maybe'), 'clara-screen: --force expects true or false')
  assert.equal(await stray('look', '--window', '11', '--annotate=yes'), 'clara-screen: --annotate expects true or false')
  assert.equal(await stray('windows', '--on-screen-only=0'), 'clara-screen: --on-screen-only expects true or false')
  // Nothing is not a number: it was read as 0, and sent as that count, that distance or that window.
  assert.equal(await stray('act', 'click', '--window', '11', '--target', 'e3', '--count', ''), 'clara-screen: --count must be a number')
  assert.equal(await stray('act', 'scroll', '--window', '11', '--target', 'point:1,2', '--dy', ' '), 'clara-screen: --dy must be a number')
  assert.equal(await stray('look', '--window', ''), 'clara-screen: --window must be a number')
  assert.equal(await stray('ax', '--window', '11', '--query', 'Save', '--wait-ms='), 'clara-screen: --wait-ms must be a number')
  assert.deepEqual(toolCall(['act', 'scroll'], { window: '11', target: 'point:1,2', dx: '0', dy: ' 3 ' }).args, { act: 'scroll', window: 11, target: { point: { x: 1, y: 2 } }, dx: 0, dy: 3 }, 'a 0 that is written is a 0')
  // --from is another name for --target on an act drag: with both, the second was dropped. No other act has a start.
  assert.equal(await stray('act', 'drag', '--window', '11', '--target', 'e1', '--from', 'e2', '--to', 'e3'), 'clara-screen: act takes --target or --from, another name for it, not both')
  assert.equal(await stray('act', 'click', '--window', '11', '--from', 'e1'), 'clara-screen: act click does not take --from, the start of a drag. Aim with --target')
  assert.equal(await stray('act', 'type', '--window', '11', '--from', 'e1', '--text', 'Harbour'), 'clara-screen: act type does not take --from, the start of a drag. Aim with --target')
  // An option every command takes is held to its values too.
  assert.equal(await stray('health', '--cdp-window', 'eleven'), 'clara-screen: --cdp-window is a window number')
  assert.equal(await stray('health', '--surface', 'desk'), 'clara-screen: --surface is one of local-macos, headless-cdp, tart-vm, linux-wayland')
  // Nothing where the value of an option of the runtime goes was the default, and for --policy no policy file at all.
  // Asked of a command that reads the rules and nothing else, so that it stays one if this is ever let through.
  for (const name of RUNTIME_OPTIONS) for (const empty of [[`--${name}`, ''], [`--${name}=`]]) assert.equal(await stray('policy', 'show', ...empty), `clara-screen: --${name} needs a value`, empty.join(' '))
  assert.equal(await stray('windows', '--app', 'Timetable', '--policy', ''), 'clara-screen: --policy needs a value')
  // What is still taken: the app as a word, a switch spelt out, a value that only looks like a switch's.
  assert.deepEqual(toolCall(['open', 'Timetable'], {}), { name: 'desktop_open', args: { app: 'Timetable' } })
  assert.equal((await run(...OFF, 'health', '--force=false', '--compact')).code, 0)
  assert.equal((await run(...OFF, 'health', '--force=true', '--compact')).code, 0)
  assert.equal((await run(...OFF, 'health', '--force')).code, 0)
  const typed = await run(...OFF, 'act', 'type', '--window', '11', '--text', 'false', '--compact')
  assert.deepEqual([typed.code, typed.json.error.code], [1, 'unavailable'], 'the text false is a value, and the call got as far as the helper that is off')
})

test('an option left without its value does not take the next option for it: the bare name of an option the command takes is no value', async () => {
  const usage = async (...argv: string[]) => { const result = await runRefused(...argv); assert.deepEqual([result.code, result.out], [2, ''], argv.join(' ')); return result.err.split('\n')[0] }
  const says = (name: string, value: string, of: string): string => `--${name} needs a value: ${value} is an option ${of} takes. To give it as the value, write --${name}=${value}`
  // The words "--offscreen" were searched for, and nothing past the view was read.
  assert.equal(await usage('ax', '--window', '11', '--query', '--offscreen'), `clara-screen: ${says('query', '--offscreen', 'ax')}`)
  // The text "--submit" went into the field, and the form was not sent.
  assert.equal(await usage('intent', 'set_field', '--window', '11', '--target', 'Search', '--text', '--submit'), `clara-screen: ${says('text', '--submit', 'intent')}`)
  assert.equal(await usage('windows', '--app', '--lines'), `clara-screen: ${says('app', '--lines', 'windows')}`)
  // An option every command takes, as the value and as the one left without, and a command that comes after its options.
  assert.equal(await usage('ax', '--window', '11', '--query', '--help'), `clara-screen: ${says('query', '--help', 'ax')}`)
  assert.equal(await usage('policy', 'show', '--profile', '--caller', 'tester'), `clara-screen: ${says('profile', '--caller', 'policy')}`)
  assert.equal(await usage('--query', '--offscreen', 'ax', '--window', '11'), `clara-screen: ${says('query', '--offscreen', 'ax')}`)
  // Where a number goes the refusal named the number, not the value that was left out.
  assert.equal(await usage('ax', '--window', '--offscreen'), `clara-screen: ${says('window', '--offscreen', 'ax')}`)
  // An option the command does not take is still said to be that.
  assert.match(await usage('ax', '--window', '11', '--querry', '--offscreen'), /^clara-screen: ax does not take --querry \(did you mean --query\?\)/)

  // What stays the value as written: one joined with =, a word that names no option of this command, and one that
  // carries a value of its own. Each reaches the helper as the words to look for, and nothing is read past the view.
  const memory = new MemoryHelper(), path = join(tmpdir(), `cs-dashed-${process.pid}.sock`)
  const listener = createSocketServer(socket => {
    let buffer = ''
    socket.setEncoding('utf8').on('data', chunk => {
      buffer += chunk
      for (let nl = buffer.indexOf('\n'); nl >= 0; nl = buffer.indexOf('\n')) {
        const { id, op, ...fields } = JSON.parse(buffer.slice(0, nl)) as { id: number; op: string }
        buffer = buffer.slice(nl + 1)
        void memory.request(op, fields).then(reply => socket.write(JSON.stringify({ id, ok: true, ...reply }) + '\n'))
      }
    })
  })
  await new Promise<void>(resolve => listener.listen(path, resolve))
  try {
    for (const [argv, query] of [[['--query=--offscreen'], '--offscreen'], [['--query', '--lines'], '--lines'], [['--query', '--colour=teal'], '--colour=teal'], [['--query', '--'], '--']] as const) {
      const result = await run('--socket', path, '--policy', POLICY, '--compact', 'ax', '--window', '11', ...argv)
      const sent = memory.of('ax_tree').at(-1)!
      assert.deepEqual([result.code, sent.query, sent.offscreen], [0, query, undefined], argv.join(' '))
    }
  } finally { await new Promise(resolve => listener.close(resolve)) }

  // The server's own command line: read as the value, the audit trail went to a file named --socket.
  const refused = async (...argv: string[]) => { const result = await shell(MCP, argv); assert.deepEqual([result.code, result.stdout], [2, ''], argv.join(' ')); return result.stderr.trim() }
  assert.equal(await refused('--audit', '--socket'), `clara-screen-mcp: ${says('audit', '--socket', 'the server')}`)
  assert.equal(await refused('--policy', '--profile', 'readonly'), `clara-screen-mcp: ${says('policy', '--profile', 'the server')}`)
  assert.deepEqual(serverOptionsFromArgv(['--caller=--profile', '--socket', 'off']), { caller: '--profile', socket: 'off' })
})

test('the server refuses a command line it cannot read: a misspelt option would serve under the default profile', async () => {
  const takes = `It takes ${SERVER_OPTIONS.map(name => `--${name}`).join(', ')}`
  const refused = async (...argv: string[]) => { const result = await shell(MCP, argv); assert.deepEqual([result.code, result.stdout], [2, ''], argv.join(' ')); return result.stderr.trim() }
  assert.equal(await refused('--profle', 'readonly'), `clara-screen-mcp: the server does not take --profle (did you mean --profile?). ${takes}`)
  assert.equal(await refused('--profle=readonly', '--flavour', 'mint'), `clara-screen-mcp: the server does not take --profle (did you mean --profile?), --flavour. ${takes}`)
  assert.equal(await refused('--profile', 'readonly', '--polcy'), `clara-screen-mcp: the server does not take --polcy (did you mean --policy?). ${takes}`)
  // An option it has no near name for, with its value: the server started all the same and ignored both.
  assert.equal(await refused('--no-such-option', '1'), `clara-screen-mcp: the server does not take --no-such-option. ${takes}`)
  assert.equal(await refused('readonly'), 'clara-screen-mcp: the server takes options only, not readonly')
  assert.equal(await refused('--profile'), 'clara-screen-mcp: --profile needs a value')
  assert.equal(await refused('--surface', 'desk'), 'clara-screen-mcp: --surface is one of local-macos, headless-cdp, tart-vm, linux-wayland')
  assert.equal(await refused('--cdp-window', '1.5'), 'clara-screen-mcp: --cdp-window is a window number')
  // Nothing where a value goes, as a shell variable that is not set leaves it. The server started all the same:
  // with no policy file at all, not even the one in the home folder, or under the default profile.
  assert.equal(await refused('--policy', ''), 'clara-screen-mcp: --policy needs a value')
  assert.equal(await refused('--policy='), 'clara-screen-mcp: --policy needs a value')
  assert.equal(await refused('--policy', POLICY, '--profile', ''), 'clara-screen-mcp: --profile needs a value')
  assert.deepEqual(await shell(CLI, ['mcp', '--profile', '']).then(r => [r.code, r.stdout, r.stderr.trim().split('\n')[0]]), [2, '', 'clara-screen: --profile needs a value'])
  // Asked for its help it prints it and stops, as a command does.
  const help = await shell(MCP, ['--help'])
  assert.deepEqual([help.code, help.stdout, help.stderr], [0, SERVER_USAGE + '\n', ''])
  assert.ok(SERVER_OPTIONS.every(name => SERVER_USAGE.includes(`--${name}`)))
  // A profile there is none of was refused already, with exit 1.
  const unknown = await shell(MCP, ['--profile', 'readonli'])
  assert.deepEqual([unknown.code, unknown.stdout, unknown.stderr.trim()], [1, '', 'clara-screen-mcp: no profile named readonli'])
  // Read, it serves under what it was given.
  const child = spawn(process.execPath, [MCP, '--profile', 'readonly', '--caller=tester', '--surface', 'local-macos', '--cdp-window', '11'], { env: ENV, stdio: ['pipe', 'pipe', 'pipe'], timeout: 20_000 })
  const exited = new Promise<number | null>(resolve => child.on('exit', resolve))
  const line = new Promise<string>((resolve, reject) => createInterface({ input: child.stdout }).once('line', resolve).once('close', () => reject(new Error('the server ended before it answered'))))
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'desktop_policy', arguments: {} } }) + '\n')
  const shown = JSON.parse(await line).result.structuredContent
  child.stdin.end()
  assert.deepEqual([shown.caller, shown.profile.name, shown.source, await exited], ['tester', 'readonly', 'default', 0])
})

test('every option the runtime reads is one the server takes, and every command too unless the server alone reads it', () => {
  // The names are read off the source of the one function that reads them: an option added there and to no list
  // would be read by nothing, because the server and every command refuse an option they do not list.
  const source = readFileSync(MCP, 'utf8')
  const reads = source.slice(source.indexOf('export function runtimeOptionsFromArgv('), source.indexOf('export function serverOptionsFromArgv('))
  const names = [...reads.matchAll(/case '([a-z-]+)':/g)].map(match => match[1]!).filter(name => name !== 'text')
  assert.ok(names.length >= 10, 'the function is where it was')
  assert.deepEqual(names.sort(), [...SERVER_OPTIONS].sort(), 'an option runtimeOptionsFromArgv reads goes in RUNTIME_OPTIONS and in the Options of the help, or in SERVER_OPTIONS when the server alone reads it')
  // The server takes all that the commands do. What it alone reads, the mcp command lists as its own and no other command takes.
  assert.deepEqual(SERVER_OPTIONS.slice(0, RUNTIME_OPTIONS.length), [...RUNTIME_OPTIONS])
  assert.deepEqual(SERVER_OPTIONS.slice(RUNTIME_OPTIONS.length), [...COMMAND_OPTIONS.mcp!], 'an option of the server alone goes in SERVER_OPTIONS in packages/cli/src/mcp.ts, and beside mcp in COMMAND_OPTIONS in packages/cli/src/cli.ts')
})

test('the mcp command says why the server did not start on stderr, and leaves stdout to the protocol', async () => {
  // A policy file that is not JSON stopped the server already. Started through the CLI, the reason was printed on
  // stdout as the JSON of a failed command, where a client reads the protocol.
  const broken = join(scratch, 'broken-policy.json')
  writeFileSync(broken, '{ "version": 1, ')
  const server = await shell(MCP, ['--policy', broken])
  assert.deepEqual([server.code, server.stdout], [1, ''])
  assert.match(server.stderr.trim(), /^clara-screen-mcp: the policy file is not valid JSON: /)
  const viaCli = await shell(CLI, ['mcp', '--policy', broken])
  const said = viaCli.stderr.trim().split('\n')
  assert.deepEqual([viaCli.code, viaCli.stdout, said.length, said[1]], [1, '', 2, 'The MCP server did not start.'])
  assert.match(said[0]!, /^clara-screen: the policy file is not valid JSON: /)
  // The same for a profile there is none of.
  const unknown = await shell(CLI, ['mcp', '--profile', 'readonli'])
  assert.deepEqual([unknown.code, unknown.stdout, unknown.stderr.trim().split('\n')], [1, '', ['clara-screen: no profile named readonli', 'The MCP server did not start.']])
  // Any other command answers on stdout as before, in JSON.
  const shown = await run('--socket', 'off', '--policy', broken, 'policy', 'show', '--compact')
  assert.deepEqual([shown.code, shown.json.error.code, shown.err], [1, 'bad_config', ''])
})

test('a policy file with a key it does not take stops the command and the server, naming the key', async () => {
  const file = (name: string, policy: object): string => { const path = join(scratch, name); writeFileSync(path, JSON.stringify(policy)); return path }
  const takes = 'It takes version, defaultProfile, systemChrome, bundles, callers, trustTiers, profiles, protectedHosts, apps'
  // Each of these loaded as the default profile with nothing hidden, and said nothing.
  const misspelt = file('misspelt-policy.json', { defaultProfle: 'readonly' })
  const shown = await run('--socket', 'off', '--policy', misspelt, 'policy', 'show', '--compact')
  assert.deepEqual([shown.code, shown.json.error], [1, { code: 'bad_config', message: `the policy file does not take defaultProfle (did you mean defaultProfile?). ${takes}`, detail: { unknown: ['defaultProfle'], suggestions: { defaultProfle: 'defaultProfile' } } }])
  const rules = file('misspelt-rules.json', { bundels: { 'com.example.ledger': 'hidden' }, caller: { 'agent-7': 'readonly' } })
  const listed = await run('--socket', 'off', '--policy', rules, 'windows', '--compact')
  assert.deepEqual([listed.code, listed.json.error.code, listed.json.error.message], [1, 'bad_config', `the policy file does not take bundels (did you mean bundles?), caller (did you mean callers?). ${takes}`])
  const server = await shell(MCP, ['--policy', misspelt])
  assert.deepEqual([server.code, server.stdout, server.stderr.trim()], [1, '', `clara-screen-mcp: the policy file does not take defaultProfle (did you mean defaultProfile?). ${takes}`])
  // Started through the CLI it says the same, where a person or a client's log reads it: stdout is the protocol's.
  const viaCli = await shell(CLI, ['mcp', '--policy', misspelt])
  assert.deepEqual([viaCli.code, viaCli.stdout, viaCli.stderr.trim().split('\n')], [1, '', [`clara-screen: the policy file does not take defaultProfle (did you mean defaultProfile?). ${takes}`, 'The MCP server did not start.']])
  // A key of the writer's own stops nothing: a note and an editor's schema are passed over, and the rules are read.
  const noted = file('noted-policy.json', { $schema: 'https://policy.example/schema.json', $comment: 'reviewed in spring', _comment: 'agents may not open the ledger', version: 1, defaultProfile: 'readonly', bundles: { 'com.example.ledger': 'hidden' } })
  const kept = await run('--socket', 'off', '--policy', noted, 'policy', 'show', '--compact')
  assert.deepEqual([kept.code, kept.json.profile.name, kept.json.warnings], [0, 'readonly', undefined])
  assert.deepEqual([(await run('--socket', 'off', '--policy', noted, 'health', '--compact')).json.error, (await run('--socket', 'off', '--policy', misspelt, 'health', '--compact')).json.error?.code], [undefined, 'bad_config'])
  for (const entry of [[MCP], [CLI, 'mcp']]) {
    const child = spawn(process.execPath, [...entry, '--policy', noted], { env: ENV, stdio: ['pipe', 'pipe', 'pipe'], timeout: 20_000 })
    const exited = new Promise<number | null>(resolve => child.on('exit', resolve))
    const line = new Promise<string>((resolve, reject) => createInterface({ input: child.stdout }).once('line', resolve).once('close', () => reject(new Error('the server ended before it answered'))))
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'desktop_policy', arguments: {} } }) + '\n')
    const served = JSON.parse(await line).result.structuredContent
    child.stdin.end()
    assert.deepEqual([served.profile.name, await exited], ['readonly', 0], entry.join(' '))
  }
  // Spelt right, the same file decides.
  const right = await run('--socket', 'off', '--policy', file('right-policy.json', { version: 1, defaultProfile: 'readonly', bundles: { 'com.example.ledger': 'hidden' } }), 'policy', 'show', '--compact')
  assert.deepEqual([right.code, right.json.profile.name, right.json.warnings], [0, 'readonly', undefined])
})

test('a policy file that writes a key twice stops the command and the server, naming the key and its lines', async () => {
  const twice = join(scratch, 'twice-policy.json')
  writeFileSync(twice, '{\n  "version": 1,\n  "bundles": { "com.example.till": "hidden" },\n  "callers": { "night-desk": "readonly" },\n  "bundles": { "com.example.roster": "look" }\n}\n')
  const message = 'the policy file writes "bundles" twice, on lines 3 and 5: only the last would be read. Write it once'
  // Read as the parser reads it, the second `bundles` was the file's: the till was not hidden, a check of an act on
  // it answered allow, and the server served the same.
  const check = await run('--socket', 'off', '--policy', twice, 'policy', 'check', '--class', 'act.background', '--bundle', 'com.example.till', '--compact')
  assert.deepEqual([check.code, check.json.error, check.json.effect], [1, { code: 'bad_config', message, detail: { reason: 'key_twice', key: 'bundles', in: [], lines: [3, 5] } }, undefined])
  const shown = await run('--socket', 'off', '--policy', twice, 'policy', 'show', '--compact')
  assert.deepEqual([shown.code, shown.json.error.message, shown.err], [1, message, ''])
  const server = await shell(MCP, ['--policy', twice])
  assert.deepEqual([server.code, server.stdout, server.stderr.trim()], [1, '', `clara-screen-mcp: ${message}`])
  const viaCli = await shell(CLI, ['mcp', '--policy', twice])
  assert.deepEqual([viaCli.code, viaCli.stdout, viaCli.stderr.trim().split('\n')], [1, '', [`clara-screen: ${message}`, 'The MCP server did not start.']])
  // Written once, the file decides, and the till is hidden.
  const once = join(scratch, 'once-policy.json')
  writeFileSync(once, '{\n  "version": 1,\n  "bundles": { "com.example.till": "hidden", "com.example.roster": "look" },\n  "callers": { "night-desk": "readonly" }\n}\n')
  const decided = await run('--socket', 'off', '--policy', once, 'policy', 'check', '--class', 'act.background', '--bundle', 'com.example.till', '--compact')
  assert.deepEqual([decided.json.effect, decided.json.code], ['deny', 'hidden_app'])
})

test('a policy file that would be read looser than it was written stops the command and the server, naming the key and what its place takes', async () => {
  const file = (name: string, policy: object): string => { const path = join(scratch, name); writeFileSync(path, JSON.stringify(policy)); return path }
  const open = { 'observe.metadata': 'allow', 'observe.ax': 'allow', 'observe.pixels': 'allow', 'act.background': 'allow', 'act.foreground': 'allow', 'act.sensitive': 'prompt', clipboard: 'deny' }
  const none = Object.fromEntries(Object.keys(open).map(actionClass => [actionClass, 'deny']))
  // The restriction that keeps the front for when the person is idle, written inside `effects`: a check of an act in
  // front while the person is at work answered allow. `readonly` written again to deny a look: a check of a look
  // answered allow. `systemChrome` written "false" in quotes: it stayed on. Each loaded, with at most a warning.
  const stops: [name: string, policy: object, command: string[], message: string][] = [
    ['late-brace-policy.json', { version: 1, defaultProfile: 'careful', profiles: { careful: { effects: { ...open, idleOnlyForeground: true } } } },
      ['policy', 'check', '--class', 'act.foreground', '--bundle', 'com.example.till', '--user-active'], 'effects of profile careful holds idleOnlyForeground, which is a key of the profile: it goes beside effects, not in it'],
    ['builtin-again-policy.json', { version: 1, defaultProfile: 'readonly', profiles: { readonly: { effects: none } } },
      ['policy', 'check', '--class', 'observe.pixels', '--bundle', 'com.example.till'], 'profiles in the policy file holds readonly, which is a built-in profile: a built-in is not written again. Give yours another name'],
    ['quoted-false-policy.json', { version: 1, systemChrome: 'false' }, ['policy', 'show'], 'systemChrome in the policy file is true or false, not a text'],
  ]
  for (const [name, policy, command, message] of stops) {
    const path = file(name, policy)
    const answer = await run('--socket', 'off', '--policy', path, ...command, '--compact')
    assert.deepEqual([answer.code, answer.json.error, answer.json.effect, answer.json.systemChrome, answer.err], [1, { code: 'bad_config', message }, undefined, undefined, ''], name)
    const server = await shell(MCP, ['--policy', path])
    assert.deepEqual([server.code, server.stdout, server.stderr.trim()], [1, '', `clara-screen-mcp: ${message}`], name)
    const viaCli = await shell(CLI, ['mcp', '--policy', path])
    assert.deepEqual([viaCli.code, viaCli.stdout, viaCli.stderr.trim().split('\n')], [1, '', [`clara-screen: ${message}`, 'The MCP server did not start.']], name)
  }
  // Each written as its place takes it, the file decides: the front is kept for when the person is idle, a profile
  // under a name of its own denies the look, and the preference is off.
  const right = file('right-place-policy.json', { version: 1, defaultProfile: 'careful', systemChrome: false, callers: { 'night-desk': 'blind' }, profiles: { careful: { effects: open, idleOnlyForeground: true }, blind: { effects: none } } })
  const front = await run('--socket', 'off', '--policy', right, 'policy', 'check', '--class', 'act.foreground', '--bundle', 'com.example.till', '--user-active', '--compact')
  const look = await run('--socket', 'off', '--policy', right, 'policy', 'check', '--class', 'observe.pixels', '--bundle', 'com.example.till', '--for', 'night-desk', '--compact')
  const shown = await run('--socket', 'off', '--policy', right, 'policy', 'show', '--compact')
  assert.deepEqual([front.json.code, look.json.effect, shown.json.systemChrome, shown.json.warnings], ['user_active', 'deny', false, undefined])
})

test('a server that starts on a policy file with warnings says each once on its standard error, by the keys alone', async () => {
  const noisy = join(scratch, 'noisy-policy.json')
  writeFileSync(noisy, JSON.stringify({ version: 1, defaultProfile: 'readonly', bundles: { 'com.example.till': 'v'.repeat(3000), Roster: 'look' } }))
  const warnings = [
    'policy: app com.example.till has an access that is not drive, look, prompt or hidden; hiding it',
    'policy: app Roster has no "." in it, which reads like an app\'s name and not its bundle id (such as com.example.bank). The rule applies only to an app whose id is exactly so',
  ]
  /** A server started on a policy file: what it says on its standard error, and the warnings an agent is told. */
  const serve = async (entry: string[], path: string, more: Record<string, string> = {}): Promise<{ code: number | null; said: string; warnings: unknown }> => {
    const child = spawn(process.execPath, [...entry, '--policy', path], { env: { ...ENV, ...more }, stdio: ['pipe', 'pipe', 'pipe'], timeout: 20_000 })
    const closed = new Promise<number | null>(resolve => child.on('close', resolve))
    let said = ''
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { said += chunk })
    const line = new Promise<string>((resolve, reject) => createInterface({ input: child.stdout }).once('line', resolve).once('close', () => reject(new Error('the server ended before it answered'))))
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'desktop_policy', arguments: {} } }) + '\n')
    const told = JSON.parse(await line).result.structuredContent.warnings
    child.stdin.end()
    return { code: await closed, said, warnings: told }
  }
  for (const entry of [[MCP], [CLI, 'mcp']]) {
    // A warning is in the answers an agent gets, and the person who wrote the file reads none of those. The server
    // says each once as it starts, where that person or a client's log reads it, and nothing that a key holds.
    assert.deepEqual(await serve(entry, noisy), { code: 0, said: warnings.map(warning => `clara-screen-mcp: ${warning}\n`).join(''), warnings }, entry.join(' '))
    // A file that is read with no warning says nothing there.
    assert.deepEqual(await serve(entry, POLICY), { code: 0, said: '', warnings: undefined }, entry.join(' '))
    // What else a server was started with is told in the answers alone: such a warning can repeat what the
    // environment held.
    const other = await serve(entry, POLICY, { CLARA_SCREEN_OWN_WINDOWS: '99' })
    assert.deepEqual([other.code, other.said, (other.warnings as string[]).map(warning => warning.split(':')[0])], [0, '', ['own windows']], entry.join(' '))
  }
})

test('a policy file that is no JSON, or that protects a host it cannot read, stops the command and the server by the place alone', async () => {
  // A token of the test's own making, written where each stop repeated what stood there: a word where a value goes,
  // which the parser's own sentence quoted, a text beside a missing comma, and an entry of protectedHosts.
  const token = 'tok-7f3a9c41-made-up'
  const stops: [name: string, text: string, message: string][] = [
    ['bare-word-policy.json', `{ "version": 1, "callers": { "night-desk": ${token} } }`, 'the policy file is not valid JSON: the parser names no place for it'],
    ['no-comma-policy.json', `{\n  "version": 1,\n  "callers": { "night-desk": "${token}" "day-desk": "readonly" }\n}`, 'the policy file is not valid JSON: it goes wrong at line 3 column 53'],
    ['unread-host-policy.json', JSON.stringify({ version: 1, protectedHosts: ['intranet.example', `https://${token}.example/`] }), 'entry 2 of protectedHosts in the policy file cannot be read: only an address takes a /: a block is written 192.0.2.0/24, and a name has no path'],
  ]
  for (const [name, text, message] of stops) {
    const path = join(scratch, name)
    writeFileSync(path, text)
    const answer = await run('--socket', 'off', '--policy', path, 'policy', 'show', '--compact')
    assert.deepEqual([answer.code, answer.json.error, answer.err], [1, { code: 'bad_config', message }, ''], name)
    const server = await shell(MCP, ['--policy', path])
    assert.deepEqual([server.code, server.stdout, server.stderr.trim()], [1, '', `clara-screen-mcp: ${message}`], name)
    const viaCli = await shell(CLI, ['mcp', '--policy', path])
    assert.deepEqual([viaCli.code, viaCli.stdout, viaCli.stderr.trim().split('\n')], [1, '', [`clara-screen: ${message}`, 'The MCP server did not start.']], name)
    for (const told of [answer.out, server.stderr, viaCli.stderr]) assert.ok(!/tok-|7f3a|made-up/.test(told), name)
  }
})

test('a default policy file that cannot be reached stops the command and the server: only a name that is not there is no file', async () => {
  const { chmodSync } = await import('node:fs')
  const { policyFile } = await import('../src/mcp.ts')
  // Homes of the test's own making, each with its own default place. Nothing here looks at the home of whoever
  // runs the tests, and a command that is started gets its home and no policy named.
  let homes = 0
  const home = (): string => { const made = join(scratch, `home-${++homes}`); mkdirSync(made); return made }
  const place = (of: string): string => join(of, '.config/clara-screen/policy.json')
  const folder = (of: string): string => { const made = join(of, '.config/clara-screen'); mkdirSync(made, { recursive: true }); return made }
  const at = (of: string, file: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> => new Promise(resolve =>
    execFile(process.execPath, [file, ...args], { env: { ...ENV, HOME: of, CLARA_SCREEN_POLICY: '' }, timeout: 20_000 }, (error, stdout, stderr) => resolve({ code: error ? Number((error as { code?: number }).code ?? 1) : 0, stdout, stderr })))
  const strict = JSON.stringify({ version: 1, defaultProfile: 'readonly', bundles: { 'com.example.till': 'hidden' } })
  const elsewhere = join(scratch, 'kept-elsewhere')
  mkdirSync(elsewhere)
  writeFileSync(join(elsewhere, 'kept.json'), strict)
  // How the stop ends for the default place: with whose it is to settle, and with no word on how to run by another
  // file. Whoever ran the command reads it, and an agent that named a file of its own would run by none of these rules.
  const whose = ". That is the user's to settle: tell them, and name no other file in its place"

  // The default place is a link to a file that is not there. Asked whether a file exists, that is a no, and the
  // session ran under the default profile with nothing hidden, exit 0, with no word of it.
  const dangling = home()
  symlinkSync(join(elsewhere, 'gone.json'), join(folder(dangling), 'policy.json'))
  const message = `the policy file ${place(dangling)} cannot be read: it is a link to something that is not there${whose}`
  const shown = await at(dangling, CLI, ['policy', 'show', '--compact'])
  assert.deepEqual([shown.code, JSON.parse(shown.stdout), shown.stderr], [1, { error: { code: 'bad_config', message, detail: { reason: 'policy_unreadable', file: place(dangling), cause: 'ENOENT' } } }, ''])
  const bare = home(), plain = home()
  writeFileSync(join(folder(plain), 'policy.json'), strict)

  // The same, asked of the lookup itself, for everything that can stand at the place.
  const stop = (of: string, named?: string): { message: string; detail: unknown } => {
    try { policyFile(named, of) } catch (error) { assert.ok(refusedAs('bad_config')(error), String(error)); return { message: (error as ScreenRefusal).message, detail: (error as ScreenRefusal).detail } }
    return assert.fail(`${named ?? of} was read`)
  }
  const unread = (of: string, why: string, cause: string) => ({ message: `the policy file ${place(of)} cannot be read: ${why}${whose}`, detail: { reason: 'policy_unreadable', file: place(of), cause } })
  // No file: a name on the way is not there. A home with nothing in it, one with `.config` alone, one with the
  // folder and no file in it, and a home that is not there itself.
  const half = home(), empty = home()
  mkdirSync(join(half, '.config'))
  folder(empty)
  for (const each of [bare, half, empty, join(scratch, 'no-such-home')]) assert.equal(policyFile(undefined, each), undefined, each)
  // A file, and a link to one: read, and named by the place it was looked up at.
  const linked = home()
  symlinkSync(join(elsewhere, 'kept.json'), join(folder(linked), 'policy.json'))
  for (const each of [plain, linked]) assert.deepEqual(policyFile(undefined, each), { path: place(each), text: strict }, each)
  // The names asked about are those of the path that is read. A home written by way of a folder that is not there
  // still names its file, which was found before and is found now.
  assert.deepEqual(policyFile(undefined, plain.replace(scratch, `${scratch}/not-here/..`)), { path: place(plain), text: strict })
  // Where the file cannot be read, the names asked about are those of that path too. Asked by the home as it was
  // written, the folder that is not there would make this place no file at all.
  assert.deepEqual(stop(dangling.replace(scratch, `${scratch}/not-here/..`)), unread(dangling, 'it is a link to something that is not there', 'ENOENT'))
  // A link at the place that leads to nothing, to itself, or round by another link.
  const circle = home(), pair = home()
  symlinkSync(place(circle), join(folder(circle), 'policy.json'))
  symlinkSync(join(folder(pair), 'other.json'), place(pair))
  symlinkSync(place(pair), join(pair, '.config/clara-screen/other.json'))
  assert.deepEqual(stop(dangling), unread(dangling, 'it is a link to something that is not there', 'ENOENT'))
  assert.deepEqual(stop(circle), unread(circle, 'it is a link that leads in a circle', 'ELOOP'))
  assert.deepEqual(stop(pair), unread(pair, 'it is a link that leads in a circle', 'ELOOP'))
  // A folder on the way that is such a link, or that is no folder.
  const lost = home(), round = home(), flat = home(), flatter = home()
  mkdirSync(join(lost, '.config'))
  symlinkSync(join(elsewhere, 'no-such-folder'), join(lost, '.config/clara-screen'))
  mkdirSync(join(round, '.config'))
  symlinkSync(join(round, '.config/clara-screen'), join(round, '.config/clara-screen'))
  writeFileSync(join(flat, '.config'), '')
  mkdirSync(join(flatter, '.config'))
  writeFileSync(join(flatter, '.config/clara-screen'), strict)
  assert.deepEqual(stop(lost), unread(lost, `${join(lost, '.config/clara-screen')} is a link to something that is not there`, 'ENOENT'))
  assert.deepEqual(stop(round), unread(round, `${join(round, '.config/clara-screen')} is a link that leads in a circle`, 'ELOOP'))
  assert.deepEqual(stop(flat), unread(flat, `${join(flat, '.config')} is not a folder`, 'ENOTDIR'))
  assert.deepEqual(stop(flatter), unread(flatter, `${join(flatter, '.config/clara-screen')} is not a folder`, 'ENOTDIR'))
  // A folder that is a link to a folder leads on: the file in it is the policy, named by where it was looked up.
  const moved = home()
  mkdirSync(join(moved, '.config'))
  mkdirSync(join(elsewhere, 'rules'))
  writeFileSync(join(elsewhere, 'rules/policy.json'), strict)
  symlinkSync(join(elsewhere, 'rules'), join(moved, '.config/clara-screen'))
  assert.deepEqual(policyFile(undefined, moved), { path: place(moved), text: strict })
  // A folder where the file goes.
  const dir = home()
  mkdirSync(place(dir), { recursive: true })
  assert.deepEqual(stop(dir), unread(dir, 'it is a folder', 'EISDIR'))
  // What cannot be looked at: a folder that cannot be searched, with or without leave to list it, and a file that
  // cannot be read. Whoever runs as root is let into all of them, so these say nothing there.
  if (process.getuid?.() !== 0) {
    const shut = home(), listed = home(), closed = home(), sealed = home()
    for (const each of [shut, listed, closed, sealed]) writeFileSync(join(folder(each), 'policy.json'), strict)
    try {
      chmodSync(join(shut, '.config/clara-screen'), 0o000)
      chmodSync(join(listed, '.config/clara-screen'), 0o600)
      chmodSync(join(closed, '.config'), 0o000)
      chmodSync(place(sealed), 0o000)
      assert.deepEqual(stop(shut), unread(shut, `${join(shut, '.config/clara-screen')} cannot be searched (permission denied)`, 'EACCES'))
      assert.deepEqual(stop(listed), unread(listed, `${join(listed, '.config/clara-screen')} cannot be searched (permission denied)`, 'EACCES'))
      assert.deepEqual(stop(closed), unread(closed, `${join(closed, '.config')} cannot be searched (permission denied)`, 'EACCES'))
      assert.deepEqual(stop(sealed), unread(sealed, 'permission denied', 'EACCES'))
    } finally {
      for (const path of [join(shut, '.config/clara-screen'), join(listed, '.config/clara-screen'), join(closed, '.config')]) chmodSync(path, 0o700)
      chmodSync(place(sealed), 0o600)
    }
  }

  // A file that was named is the policy whatever stands at the default place. One that cannot be read stops in
  // the same sentence, with nothing to add: its name is what the person wrote.
  assert.deepEqual(policyFile(join(elsewhere, 'kept.json'), dangling), { path: join(elsewhere, 'kept.json'), text: strict })
  const named = (path: string, why: string, cause: string) => ({ message: `the policy file ${path} cannot be read: ${why}`, detail: { reason: 'policy_unreadable', file: path, cause } })
  assert.deepEqual(stop(plain, join(elsewhere, 'gone.json')), named(join(elsewhere, 'gone.json'), 'there is no such file', 'ENOENT'))
  assert.deepEqual(stop(plain, elsewhere), named(elsewhere, 'it is a folder', 'EISDIR'))
  assert.deepEqual(stop(plain, place(dangling)), named(place(dangling), 'it is a link to something that is not there', 'ENOENT'))
  assert.deepEqual(stop(plain, join(elsewhere, 'kept.json/policy.json')), named(join(elsewhere, 'kept.json/policy.json'), 'a name on its way is not a folder', 'ENOTDIR'))
  // The command line says the same of a file it was given: it used to stop in the system's words, and for a folder
  // with no word of the policy.
  const missing = await run('--socket', 'off', '--policy', join(elsewhere, 'gone.json'), 'policy', 'show', '--compact')
  assert.deepEqual([missing.code, missing.json.error], [1, { code: 'bad_config', ...named(join(elsewhere, 'gone.json'), 'there is no such file', 'ENOENT') }])
  assert.equal((await run('--socket', 'off', '--policy', elsewhere, 'policy', 'show', '--compact')).json.error.message, `the policy file ${elsewhere} cannot be read: it is a folder`)

  // Every command that makes a session stops the same way, and so does the server, started either way.
  const check = await at(dangling, CLI, ['policy', 'check', '--class', 'act.background', '--bundle', 'com.example.till', '--compact'])
  assert.deepEqual([check.code, JSON.parse(check.stdout).error?.code, JSON.parse(check.stdout).effect], [1, 'bad_config', undefined])
  const server = await at(dangling, MCP, [])
  assert.deepEqual([server.code, server.stdout, server.stderr.trim()], [1, '', `clara-screen-mcp: ${message}`])
  const viaCli = await at(dangling, CLI, ['mcp'])
  assert.deepEqual([viaCli.code, viaCli.stdout, viaCli.stderr.trim().split('\n')], [1, '', [`clara-screen: ${message}`, 'The MCP server did not start.']])
  // With nothing at the default place a command runs as it did, and with a file there it runs by the file.
  const none = JSON.parse((await at(bare, CLI, ['policy', 'show', '--compact'])).stdout)
  assert.deepEqual([none.profile.name, none.file, none.bundles], ['concurrent', undefined, []])
  const kept = JSON.parse((await at(plain, CLI, ['policy', 'show', '--compact'])).stdout)
  assert.deepEqual([kept.profile.name, kept.file, kept.bundles], ['readonly', place(plain), [{ bundle: 'com.example.till', access: 'hidden', source: 'set' }]])
  // A file that is named is the policy, and the default place is not looked at.
  const over = JSON.parse((await at(dangling, CLI, ['--policy', place(plain), 'policy', 'show', '--compact'])).stdout)
  assert.deepEqual([over.profile.name, over.file], ['readonly', place(plain)])
  // No link is read, so nothing that a link leads to is in a message.
  for (const each of [dangling, circle, pair, lost, round]) assert.doesNotMatch(JSON.stringify(stop(each)), /kept-elsewhere|gone\.json|no-such-folder|other\.json/, each)
})

test('the default policy file is read first, and its place is asked about only where that failed', async t => {
  const { createRequire, syncBuiltinESMExports } = await import('node:module')
  const { policyFile } = await import('../src/mcp.ts')
  // Homes of the test's own making, each with the folder its policy file goes in.
  let homes = 0
  const home = (): string => { const made = join(scratch, `first-${++homes}`); mkdirSync(join(made, '.config/clara-screen'), { recursive: true }); return made }
  const place = (of: string): string => join(of, '.config/clara-screen/policy.json')
  const strict = JSON.stringify({ version: 1, defaultProfile: 'readonly', bundles: { 'com.example.till': 'hidden' } })
  const kept = home(), empty = home()
  writeFileSync(place(kept), strict)
  // The system lets a file be read and will not say what the folder above it is, as a sandbox may. Asked about
  // first, that place stopped a session whose policy file could be read, and was read before the place was asked
  // about at all. The `fs` that is changed here is the one every module's own imports are kept in step with.
  const unsaid = [join(kept, '.config'), join(empty, '.config')]
  const fs = createRequire(import.meta.url)('node:fs') as { lstatSync: (...args: unknown[]) => unknown }
  const real = fs.lstatSync
  t.mock.method(fs, 'lstatSync', (path: unknown, ...rest: unknown[]) => {
    if (unsaid.includes(String(path))) throw Object.assign(new Error('EPERM: operation not permitted, lstat'), { code: 'EPERM' })
    return real(path, ...rest)
  })
  syncBuiltinESMExports()
  try {
    assert.deepEqual(policyFile(undefined, kept), { path: place(kept), text: strict })
    // With no file to read, the place is asked about, and a folder that cannot be asked about stops the session.
    assert.throws(() => policyFile(undefined, empty), (e: unknown) => refusedAs('bad_config')(e)
      && (e as ScreenRefusal).message.startsWith(`the policy file ${place(empty)} cannot be read: ${empty} cannot be searched (permission denied)`)
      && (e as ScreenRefusal).detail?.cause === 'EPERM')
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  }
  // Only the default place is asked about. A file that was named and is not there stops the session, also beside
  // a default place that holds nothing: read as no file there, it would be a session with none of its rules.
  assert.throws(() => policyFile(join(empty, 'kept.json'), empty), (e: unknown) => refusedAs('bad_config')(e) && (e as ScreenRefusal).message === `the policy file ${join(empty, 'kept.json')} cannot be read: there is no such file`)
  // Asked as the system answers again, the home with nothing at the place has no policy file.
  assert.equal(policyFile(undefined, empty), undefined)
  // An empty name is no file, as it was, and the default place is then not read either.
  assert.equal(policyFile('', kept), undefined)
})

test('a home that is no folder is no home: there is no policy file, as before, and what stands under a home still stops the session', async () => {
  const { policyFile } = await import('../src/mcp.ts')
  const place = (of: string): string => join(of, '.config/clara-screen/policy.json')
  const at = (of: string, file: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> => new Promise(resolve =>
    execFile(process.execPath, [file, ...args], { env: { ...ENV, HOME: of, CLARA_SCREEN_POLICY: '' }, timeout: 20_000 }, (error, stdout, stderr) => resolve({ code: error ? Number((error as { code?: number }).code ?? 1) : 0, stdout, stderr })))
  // A file where the home goes, a link to one, and the device that a process is given for no home.
  const flat = join(scratch, 'nohome-file'), linked = join(scratch, 'nohome-link')
  writeFileSync(flat, '')
  symlinkSync(flat, linked)
  for (const each of [flat, linked, '/dev/null']) assert.equal(policyFile(undefined, each), undefined, each)
  // A command runs as it did, under the default profile with no file, and the server starts and ends with its input.
  for (const each of [flat, '/dev/null']) {
    const shown = await at(each, CLI, ['policy', 'show', '--compact'])
    const said = JSON.parse(shown.stdout)
    assert.deepEqual([shown.code, said.profile.name, said.file, said.bundles], [0, 'concurrent', undefined, []], each)
  }
  const served = await new Promise<{ code: number | null; stdout: string; stderr: string }>(resolve => {
    const child = spawn(process.execPath, [MCP], { env: { ...ENV, HOME: '/dev/null', CLARA_SCREEN_POLICY: '' }, stdio: ['pipe', 'pipe', 'pipe'], timeout: 20_000 })
    let stdout = '', stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('close', code => resolve({ code, stdout, stderr }))
    child.stdin.end()
  })
  assert.deepEqual([served.code, served.stdout], [0, ''])
  assert.doesNotMatch(served.stderr, /policy file/)

  // A home that is a link to nothing is not that: what the link leads to may hold the rules, out of reach for now.
  const stop = (of: string): { message: string; cause: unknown } => {
    try { policyFile(undefined, of) } catch (error) { assert.ok(refusedAs('bad_config')(error), String(error)); return { message: (error as ScreenRefusal).message, cause: (error as ScreenRefusal).detail?.cause } }
    return assert.fail(`${of} was read`)
  }
  const lost = join(scratch, 'nohome-lost')
  symlinkSync(join(scratch, 'no-such-volume'), lost)
  const gone = stop(lost)
  assert.deepEqual([gone.message.startsWith(`the policy file ${place(lost)} cannot be read: ${lost} is a link to something that is not there`), gone.cause], [true, 'ENOENT'], gone.message)
  // And a file where a folder goes under a home that is a folder still stops: rules could stand there.
  const home = join(scratch, 'nohome-home')
  mkdirSync(home)
  writeFileSync(join(home, '.config'), '')
  const under = stop(home)
  assert.deepEqual([under.message.startsWith(`the policy file ${place(home)} cannot be read: ${join(home, '.config')} is not a folder`), under.cause], [true, 'ENOTDIR'], under.message)
})

test('the help names every option a command takes, and none that no command does', async () => {
  const help = (await run('help')).out
  const named = new Set([...help.matchAll(/--([a-z][a-z-]*)/g)].map(match => match[1]!))
  const everywhere = [...RUNTIME_OPTIONS, 'pretty', 'compact', 'help']
  const installer = ['harness', 'all', 'list', 'dry-run', 'force', 'home', 'json']
  for (const [command, options] of Object.entries(COMMAND_OPTIONS)) for (const option of options) assert.ok(named.has(option), `${command} --${option} is not in the help`)
  for (const option of everywhere) assert.ok(named.has(option), `--${option} is not in the help`)
  const taken = new Set([...Object.values(COMMAND_OPTIONS).flat(), ...everywhere, ...installer])
  assert.deepEqual([...named].filter(option => !taken.has(option)), [], 'the help names an option no command takes')
  // Each kind of act and each verb is shown with what it reads, as the tool holds them to it.
  for (const line of [
    'press, click --target P [--button right] [--count 2] [--mods cmd,shift]', 'action --target P --name action', 'drag --target P --to P [--button right] [--mods shift]',
    'scroll --target P [--dx n] [--dy n] [--unit line|pixel]', 'type --text s [--target P] [--confirm]', 'keys --keys cmd+s,return [--target P]', 'set_value --target P --text s [--confirm]', 'focus [--target P]',
    'click --target T [--button right] [--count 2]', 'drag --from T --to T', 'set_field --target T --text s [--submit]', 'menu --path "File>Export>PNG"',
    'scroll_until --target-text s [--container T] [--direction down|up] [--max-steps n] [--step n]',
  ]) assert.ok(help.includes(line), line)
})

test('the options a command lists are the ones it reads, and each reaches its tool under a key the tool takes', () => {
  // A value for each option that takes one. An option that is not here is a switch.
  const VALUE: Record<string, string> = {
    window: '11', app: 'Timetable', url: 'https://example.com/page', x: '40', y: '60', width: '640', height: '480', display: 'main', action: 'close', 'timeout-ms': '500', out: 'shot.jpg', edge: '640', crop: '1,2,30,40', quality: '0.5',
    query: 'Save', role: 'button', 'exact-name': 'Save', ref: 'e3', in: 'web', 'title-contains': 'Order form', 'max-bytes': '4096', 'wait-ms': '100', target: 'ref:e3', from: 'ref:e4', to: 'ref:e5', container: 'ref:e6',
    text: 'Harbour', path: 'File>Export', 'target-text': 'Sailing 9', strategy: 'ax', hint: 'in the toolbar', button: 'right', count: '2', direction: 'down', 'max-steps': '5', step: '3',
    expect: '{"window":{"titleChanged":true}}', roi: '1,2,30,40', 'no-progress-ms': '900', 'no-progress-calls': '4', method: 'event', keys: 'cmd+s', name: 'AXShowMenu', dialog: 'confirm', dx: '0', dy: '3', unit: 'line', mods: 'shift', 'settle-ms': '900',
    instruction: 'Click Save', 'end-rule': 'status', params: '{"ignoreCache":true}', steps: '[{"tool":"desktop_health"}]', args: '{"force":true}', class: 'act.background', bundle: 'com.example.timetable', for: 'agent-7', 'trust-tier': 'local', shot: 'shot_a1', languages: 'ja-JP,ko-KR',
  }
  const LINE: Record<string, string[]> = {
    health: ['health'], policy: ['policy', 'check'], windows: ['windows'], window: ['window', '11'], open: ['open'], quit: ['quit'], look: ['look'], ax: ['ax'], intent: ['intent', 'click'],
    act: ['act', 'drag'], vla: ['vla'], cdp: ['cdp'], batch: ['batch'], lease: ['lease', 'hold'], call: ['call', 'desktop_health'], clipboard: ['clipboard', 'copy'], 'read-text': ['read-text'],
  }
  assert.deepEqual(Object.keys(COMMAND_OPTIONS).filter(command => !LINE[command]), ['setup', 'launch-at-login', 'version', 'tools', 'vla-check', 'mcp'], 'the commands that are not a tool call')
  for (const [command, line] of Object.entries(LINE)) {
    const takes = COMMAND_OPTIONS[command]!
    const call = (flags: Record<string, string | boolean>) => { try { return toolCall(line, flags) } catch (error) { return String(error) } }
    const needed: Record<string, string | boolean> = command === 'batch' ? { steps: VALUE.steps! } : {}
    for (const option of takes) {
      // Listed and not read would be taken and dropped: the same fault as before, one list further out.
      const { [option]: _, ...without } = needed
      const made = call({ ...without, [option]: VALUE[option] ?? true })
      assert.notDeepEqual(made, call(without), `${command} --${option} changes nothing`)
      assert.ok(typeof made !== 'string', `${command} --${option}: ${made}`)
      const accepted = Object.keys(TOOLS.find(t => t.name === made.name)!.inputSchema.properties)
      assert.deepEqual(Object.keys(made.args).filter(key => !accepted.includes(key)), [], `${command} --${option}`)
    }
    // Read and not listed could never be given. window and expect are read before the command is known.
    const read = new Set<string>()
    call(new Proxy(Object.fromEntries(takes.map(option => [option, VALUE[option] ?? true])), { get: (flags, name) => { read.add(String(name)); return Reflect.get(flags, name) } }))
    assert.deepEqual([...read].filter(name => !takes.includes(name) && name !== 'window' && name !== 'expect'), [], command)
  }
})

test('a dialog act goes from the command line as it is written, and act names it among its kinds', async () => {
  assert.deepEqual(toolCall(['act', 'dialog'], { window: '-1', name: 'accept', text: 'Bo Reed' }), { name: 'desktop_act', args: { act: 'dialog', window: -1, name: 'accept', text: 'Bo Reed' } })
  assert.deepEqual(toolCall(['act', 'dialog'], { window: '-1', name: 'dismiss', dialog: 'confirm' }), { name: 'desktop_act', args: { act: 'dialog', window: -1, name: 'dismiss', dialog: 'confirm' } })
  const none = await run(...OFF, 'act', '--window', '-1')
  assert.deepEqual([none.code, /set_value, focus or dialog$/m.test(none.err)], [2, true])
  assert.deepEqual((TOOLS.find(t => t.name === 'desktop_act')!.inputSchema.properties.act as { enum: string[] }).enum.at(-1), 'dialog')
})

test('a single command says the dialog it raised went with it, beside a refusal too, and the one it may not answer stays; a batch that acts and answers accepts', needsChrome, async () => {
  const chrome = await headlessChrome()
  try {
    await chrome.open(`<!doctype html><title>Ferry booking</title>
      <button id="cancel" style="position: absolute; left: 20px; top: 20px; width: 200px; height: 30px">Cancel booking</button>
      <script>const said = []; window.__said = () => said; document.getElementById('cancel').onclick = () => said.push('confirm ' + confirm('Cancel the booking?'))
        // Armed, the page raises an alert the next time its button is measured, which a read of the page does.
        window.__arm = () => { const button = document.getElementById('cancel'), measure = button.getBoundingClientRect.bind(button); button.getBoundingClientRect = () => { button.getBoundingClientRect = measure; alert('Sailing 9:40 is full'); said.push('alert over'); return measure() }; return 'armed' }</script>`)
    const page = [...OFF, '--cdp-url', `http://127.0.0.1:${chrome.port}`, '--compact']
    const said = async () => (await run(...page, 'cdp', '--window', '-1', '--method', 'Runtime.evaluate', '--params', '{"expression":"window.__said().join()"}')).json.result.result.value
    const dialog = { type: 'confirm', message: 'Cancel the booking?' }

    const click = await run(...page, 'act', 'click', '--window', '-1', '--target', 'point:120,35')
    assert.deepEqual([click.code, click.json.dialog, click.json.dismissedOnExit], [0, dialog, [{ window: -1, ...dialog }]])
    // The page was told Cancel as the command ended, so the next command finds it free and has nothing to answer.
    assert.equal(await said(), 'confirm false')
    const late = await run(...page, 'act', 'dialog', '--window', '-1', '--name', 'accept')
    assert.deepEqual([late.code, late.json.error.code, /dismisses the dialog it leaves open where it may: to accept one, act and answer in one batch$/.test(late.json.error.message)], [1, 'bad_request', true])

    // A double click whose first click raises the dialog went out in part. The command is refused, says how far it
    // got, and the dialog goes with it as it does with a command that went through.
    const twice = await run(...page, 'act', 'click', '--window', '-1', '--target', 'point:120,35', '--count', '2')
    assert.deepEqual([twice.code, twice.json.error.code, twice.json.error.retryable, twice.json.error.detail, twice.json.dismissedOnExit],
      [1, 'dialog_open', false, { reason: 'delivery_unknown', dialog, pressesSent: 1, releasesSent: 1 }, [{ window: -1, ...dialog }]])
    assert.equal(await said(), 'confirm false,confirm false')

    const steps = JSON.stringify([{ tool: 'desktop_act', args: { act: 'click', window: -1, target: 'point:120,35' } }, { tool: 'desktop_act', args: { act: 'dialog', window: -1, name: 'accept' } }])
    const batch = await run(...page, 'batch', '--steps', steps)
    assert.deepEqual([batch.code, batch.json.ok, batch.json.dismissedOnExit, batch.json.results.map((r: any) => r.result.dialog?.type ?? r.result.answered?.accepted)], [0, true, undefined, ['confirm', true]])
    assert.equal(await said(), 'confirm false,confirm false,confirm true')

    // A raw call that raises one has no reply to print: it prints the dialog.
    const raw = await run(...page, 'cdp', '--window', '-1', '--method', 'Runtime.evaluate', '--params', '{"expression":"alert(\'Sailing 9:40 is full\')"}')
    assert.deepEqual([raw.code, raw.json], [0, { dialog: { type: 'alert', message: 'Sailing 9:40 is full' }, dismissedOnExit: [{ window: -1, type: 'alert', message: 'Sailing 9:40 is full' }] }])
    assert.equal(await said(), 'confirm false,confirm false,confirm true')

    // A command that ends in a refusal leaves the page as any other does, and says so beside the refusal. Here
    // the page raises an alert as it is read: the read is refused, and the alert goes with the command.
    const arm = () => run(...page, 'cdp', '--window', '-1', '--method', 'Runtime.evaluate', '--params', '{"expression":"window.__arm()"}')
    const alert = { type: 'alert', message: 'Sailing 9:40 is full' }
    await arm()
    const read = await run(...page, 'ax', '--window', '-1')
    assert.deepEqual([read.code, read.json.error.code, read.json.dismissedOnExit, read.json.leftOpenOnExit], [1, 'dialog_open', [{ window: -1, ...alert }], undefined])
    assert.equal(await said(), 'confirm false,confirm false,confirm true,alert over')
    // A caller that may only look sends no answer as it ends. The alert stays, the command says so and why, and
    // the next command finds the page held until it is reloaded.
    await arm()
    const looked = await run(...page, '--profile', 'readonly', 'ax', '--window', '-1')
    assert.deepEqual([looked.code, looked.json.error.code, looked.json.dismissedOnExit, looked.json.leftOpenOnExit], [1, 'dialog_open', undefined, [{ window: -1, ...alert, reason: 'policy_denied' }]])
    const held = await run(...page, 'ax', '--window', '-1')
    assert.deepEqual([held.code, held.json.error.detail.reason, held.json.dismissedOnExit, held.json.leftOpenOnExit], [1, 'page_not_answering', undefined, undefined])
    assert.equal((await run(...page, 'cdp', '--window', '-1', '--method', 'Page.reload')).code, 0)
  } finally { await chrome.stop() }
})

// What changed after an act

/** The windows whose tree the helper was asked for by a `changed` block: those reads alone carry a deadline. */
const blockReads = (helper: MemoryHelper): number[] => helper.of('ax_tree').filter(read => read.max_ms !== undefined).map(read => read.window)
type Block = { appeared?: string[]; gone?: string[]; updated?: string[]; sinceMs?: number; lookedMs?: number; replaced?: true; error?: { code: string } }
type Blocked = { changed: Block }
type BlockedBatch = { ok: boolean; failedAt?: number; stopped?: boolean; changed?: Block; results: { ok: boolean; result?: any; error?: any }[] }
/** A block that compared the window with an outline its caller had, and found it as it was. */
const same = (block: Block | undefined): boolean => block !== undefined && [block.appeared, block.gone, block.updated].every(list => Array.isArray(list) && list.length === 0)
  && typeof block.sinceMs === 'number' && typeof block.lookedMs === 'number' && block.replaced === undefined
/** One that had no outline to compare with, and gives the window's from its top. */
const anew = (block: Block | undefined): boolean => block?.replaced === true && block.appeared?.length === 2 && block.sinceMs === undefined && block.gone === undefined
const readOf = (window: number) => ({ tool: 'desktop_ax', args: { window } })

test('changed on an act, an intent and a batch: what changed once it is done, on its result, and for a batch once at its end', async () => {
  const { helper, rt } = await runtime()
  helper.extraWindows = [ROUTES]
  // One act with nothing read before it: the outline from its top. The next is compared with that read.
  const one = await callTool(rt, 'desktop_act', { ...pressIn(11).args, changed: true }) as Blocked
  assert.deepEqual([anew(one.changed), one.changed.appeared, blockReads(helper)], [true, ['e1 AXWindow "Inbox"', 'e3 AXButton "Save" press'], [11]])
  assert.equal(same((await callTool(rt, 'desktop_act', { ...pressIn(11).args, changed: true }) as Blocked).changed), true)
  // The caller's own read of a whole window is an outline to compare with, and a narrowed one is not.
  await callTool(rt, 'desktop_ax', { window: 13, query: 'Save' })
  assert.equal(anew((await callTool(rt, 'desktop_act', { ...pressIn(13).args, changed: true }) as Blocked).changed), true)
  // An intent has it too, and every kind of act takes the key: it is no kind's own.
  const intent = await callTool(rt, 'desktop_intent', { verb: 'click', window: 11, target: 'Save', changed: true }) as Blocked & { ok: boolean }
  assert.deepEqual([intent.ok, same(intent.changed)], [true, true])
  for (const args of [{ act: 'type', text: 'Harbour' }, { act: 'scroll', dy: 3 }, { act: 'keys', keys: 'cmd+s' }]) {
    assert.equal(same((await callTool(rt, 'desktop_act', { window: 11, ...args, changed: true, changedBytes: 512, changedMs: 250 }) as Blocked).changed), true, args.act)
  }
  // false asks for none, as leaving the key out does. A word in its place is refused, not read as true, and so is a limit out of its range.
  helper.calls = []
  assert.equal('changed' in (await callTool(rt, 'desktop_act', { ...pressIn(11).args, changed: false }) as object), false)
  for (const [extra, message] of [[{ changed: 'yes' }, 'changed is true or false, not "yes"'], [{ changed: true, changedBytes: 100 }, 'changedBytes is a whole number from 256 to 8192, not 100'], [{ changedMs: 6000 }, 'changedMs is a whole number from 50 to 5000, not 6000']] as const) {
    const refused = await refusal(callTool(rt, 'desktop_act', { ...pressIn(11).args, ...extra }))
    assert.deepEqual([refused.code, refused.message, refused.sent], ['bad_request', message, false])
    const batch = await refusal(callTool(rt, 'desktop_batch', { ...extra, steps: [pressIn(11)] }))
    assert.deepEqual([batch.code, batch.message], ['bad_request', message])
  }
  assert.deepEqual([helper.of('act').length, blockReads(helper)], [1, []])

  // A batch: one block when it ends, of the window its last act went to, whatever was read after. No step has one.
  helper.calls = []
  const batch = await callTool(rt, 'desktop_batch', { changed: true, steps: [pressIn(11), pressIn(13), readOf(11)] }) as BlockedBatch
  assert.deepEqual([batch.ok, same(batch.changed), blockReads(helper), batch.results.map(r => 'changed' in r.result)], [true, true, [13], [false, false, false]])
  // Stopped at a step that failed: the block is of the window that step was sent to, and the step after it never ran.
  helper.calls = []
  const halted = await callTool(rt, 'desktop_batch', { changed: true, steps: [pressIn(11), { tool: 'desktop_act', args: { act: 'click', window: 13, target: { ref: 'e3' }, method: 'event' } }, pressIn(11)] }) as BlockedBatch
  assert.deepEqual([halted.ok, halted.failedAt, halted.stopped, halted.results[1]!.error.code, same(halted.changed), blockReads(helper)], [false, 1, true, 'needs_foreground', true, [13]])
  // A step that asks for its own has it on its result. When it is the batch's last act, that block is the batch's too: the window is read once.
  helper.calls = []
  const shared = await callTool(rt, 'desktop_batch', { changed: true, steps: [pressIn(11, { changed: true }), pressIn(13, { changed: true })] }) as BlockedBatch
  const [first, last] = shared.results.map(r => (r.result as Blocked).changed)
  assert.deepEqual([blockReads(helper), same(first), same(last), shared.changed], [[11, 13], true, true, last])
  // Steps that ran after that act may have changed the window or read it, so then the batch makes its own when it ends.
  helper.calls = []
  const waited = await callTool(rt, 'desktop_batch', { changed: true, steps: [pressIn(11, { changed: true }), readOf(11)] }) as BlockedBatch
  assert.deepEqual([blockReads(helper), same(waited.changed), same(waited.results[0]!.result.changed)], [[11, 11], true, true])
  // A compact step keeps it: it is what the step was asked for.
  const compact = await callTool(rt, 'desktop_batch', { compact: true, steps: [pressIn(11, { changed: true })] }) as BlockedBatch
  assert.deepEqual(['changed' in compact.results[0]!.result, 'raw' in compact.results[0]!.result, 'changed' in compact], [true, false, false])
  // A batch with no act or intent has nothing to say it of, and is refused before a step runs.
  helper.calls = []
  await assert.rejects(callTool(rt, 'desktop_batch', { changed: true, steps: [readOf(11)] }), (e: unknown) => refusedAs('bad_request')(e) && (e as ScreenRefusal).message === 'A batch changed needs an act or intent')
  assert.equal(helper.of('ax_tree').length, 0)
  // One that was cancelled says none, also when its act had gone to the helper by then: nothing more is read for a caller that has gone.
  helper.calls = []
  const gone = new AbortController()
  const request = helper.request.bind(helper)
  helper.request = async (op, fields) => { if (op === 'act') gone.abort(); return request(op, fields) }
  const cancelled = await callTool(rt, 'desktop_batch', { changed: true, steps: [pressIn(11)] }, gone.signal).then(result => result as BlockedBatch, () => undefined)
  helper.request = request
  assert.deepEqual([helper.of('act').length, cancelled === undefined || !('changed' in cancelled), blockReads(helper)], [1, true, []])

  // Over MCP it is in the structured result, for an act and for a batch.
  const server = new McpServer(rt)
  type Reply = { content: { type: string }[]; structuredContent: Blocked; isError: boolean }
  const call = async (name: string, args: object) => (await server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }))!.result as Reply
  for (const [name, args] of [['desktop_act', { ...pressIn(11).args, changed: true }], ['desktop_batch', { changed: true, steps: [pressIn(11)] }]] as const) {
    const reply = await call(name, args)
    assert.deepEqual([reply.content.map(c => c.type), same(reply.structuredContent.changed), reply.isError], [['text'], true, false], name)
  }
  // The tool list says what an empty list is, where a caller reads it before its first call. It says it once, on
  // the act: the intent and the batch name that text, and the two limits are numbers with a range and no words.
  const keys = (tool: string) => TOOLS.find(t => t.name === tool)!.inputSchema.properties as Record<string, { description?: string; minimum?: number; maximum?: number }>
  assert.match(keys('desktop_act').changed!.description!, /One read after the call: an empty list says that this read found no such line, never that nothing changed\./)
  assert.match(keys('desktop_act').changed!.description!, /changedBytes \(default 1024\) and changedMs \(default 500\) are the most it takes\./)
  for (const tool of ['desktop_act', 'desktop_intent', 'desktop_batch']) {
    if (tool !== 'desktop_act') assert.match(keys(tool).changed!.description!, /changed (in|on) the result, as on desktop_act/, tool)
    assert.deepEqual([keys(tool).changedBytes, keys(tool).changedMs], [{ type: 'integer', minimum: 256, maximum: 8192 }, { type: 'integer', minimum: 50, maximum: 5000 }], tool)
  }
  await rt.session.close()
})

test('--changed on asks every act and intent for what changed and a batch once at its end, and a call that says false gets none', async () => {
  const { helper, rt } = await runtime({ changed: true })
  const without = await runtime()
  assert.deepEqual([rt.changed, without.rt.changed], [true, undefined])
  await without.rt.session.close()
  const said = await callTool(rt, 'desktop_act', pressIn(11).args) as Blocked
  const no = await callTool(rt, 'desktop_act', { ...pressIn(11).args, changed: false }) as object
  const intent = await callTool(rt, 'desktop_intent', { verb: 'click', window: 11, target: 'Save' }) as Blocked
  assert.deepEqual([anew(said.changed), 'changed' in no, same(intent.changed), blockReads(helper)], [true, false, true, [11, 11]])

  // In a batch: one block, at its end, and none a step. A step has one where its own args ask.
  helper.calls = []
  const batch = await callTool(rt, 'desktop_batch', { steps: [pressIn(11), readOf(11), pressIn(11)] }) as BlockedBatch
  assert.deepEqual([blockReads(helper), batch.results.map(r => 'changed' in r.result), same(batch.changed)], [[11], [false, false, false], true])
  helper.calls = []
  const own = await callTool(rt, 'desktop_batch', { steps: [pressIn(11, { changed: true }), pressIn(11)] }) as BlockedBatch
  assert.deepEqual([blockReads(helper), own.results.map(r => 'changed' in r.result), same(own.changed)], [[11, 11], [true, false], true])
  // A batch that says false gets none, and one with no act or intent has nothing to say it of: neither is refused.
  helper.calls = []
  const off = await callTool(rt, 'desktop_batch', { changed: false, steps: [pressIn(11)] }) as BlockedBatch
  const reads = await callTool(rt, 'desktop_batch', { steps: [readOf(11)] }) as BlockedBatch
  assert.deepEqual([off.ok, 'changed' in off, 'changed' in off.results[0]!.result, reads.ok, 'changed' in reads, blockReads(helper)], [true, false, false, true, false, []])
  await rt.session.close()

  // The option as it is written: on or off, for the server and for every command.
  assert.deepEqual([runtimeOptionsFromArgv(['--changed', 'on']), runtimeOptionsFromArgv(['act', 'press', '--changed=off'])], [{ changed: true }, { changed: false }])
  assert.deepEqual(serverOptionsFromArgv(['--changed', 'on', '--socket', 'off']), { changed: true, socket: 'off' })
  // Any other word would be read as off, and a host that asked for what changed after every call would get none, unsaid.
  for (const word of ['yes', 'true', '1']) {
    assert.throws(() => serverOptionsFromArgv(['--changed', word]), (e: unknown) => e instanceof OptionError && e.message === '--changed expects on or off', word)
    const mistyped = await runRefused('act', 'press', '--window', '11', '--target', 'e3', '--changed', word)
    assert.deepEqual([mistyped.code, mistyped.out, mistyped.err.split('\n')[0]], [2, '', 'clara-screen: --changed expects on or off'], word)
  }
  assert.throws(() => serverOptionsFromArgv(['--socket', 'off', '--changed']), (e: unknown) => e instanceof OptionError && e.message === '--changed needs a value')
  assert.throws(() => runtimeOptionsFromArgv(['act', 'press', '--changed']), (e: unknown) => e instanceof OptionError && e.message === '--changed needs a value')
  // The variable says it for a server whose command line a host does not write. The option wins, and a variable
  // that is neither on nor off is not used, which health says.
  process.env.CLARA_SCREEN_CHANGED = 'on'
  try {
    const [byVariable, byOption] = [await runtime(), await runtime({ changed: false })]
    assert.deepEqual([byVariable.rt.changed, byOption.rt.changed, byVariable.rt.warnings], [true, undefined, []])
    process.env.CLARA_SCREEN_CHANGED = 'yes'
    const unread = await runtime()
    assert.equal(unread.rt.changed, undefined)
    assert.deepEqual((await callTool(unread.rt, 'desktop_health') as { warnings: string[] }).warnings, ['changed: CLARA_SCREEN_CHANGED is "yes", not on or off, and was not used'])
    for (const made of [byVariable, byOption, unread]) await made.rt.session.close()
  } finally { delete process.env.CLARA_SCREEN_CHANGED }
  // The help names the option beside the one for pictures.
  assert.ok((await run('help')).out.includes('--changed <on|off>'))
})

// A picture after an act

/** What the helper was asked that these tests are about, in order: each act and each picture, with its window. */
const actsAndPictures = (helper: MemoryHelper): string[] => helper.calls.filter(c => c.op === 'act' || c.op === 'capture').map(c => c.op === 'act' ? `act ${c.fields.window}` : `capture ${c.fields.target.window}`)
/** What the helper in memory answers a capture with, under the id the session gave it. */
const pictureOf = (shot: unknown) => ({ shot, path: SHOT, size: { width: 1600, height: 1200 }, scale: 2 })
/** A second window that may be driven: the helper in memory has one, and Notes, which the policy file makes look-only. */
const ROUTES = { window: 13, bundle: 'com.example.timetable', app: 'Timetable', title: 'Routes', frame: { x: 0, y: 0, width: 800, height: 600 }, onscreen: true }
const pressIn = (window: number, extra: object = {}) => ({ tool: 'desktop_act', args: { act: 'press', window, target: { ref: 'e3' }, ...extra } })
type Pictured = { afterShot: { shot: string } }
type PicturedBatch = { ok: boolean; failedAt?: number; stopped?: boolean; afterShot?: { shot: string }; results: { ok: boolean; result?: any; error?: any }[] }

test('batch pictures skip steps refused before delivery', async () => {
  const { helper, rt } = await runtime()
  for (const denied of [pressIn(12), { tool: 'desktop_intent', args: { verb: 'click', target: 'Save', window: 12 } }]) {
    helper.calls = []
    const only = await callTool(rt, 'desktop_batch', { afterShot: true, steps: [denied] }) as PicturedBatch
    assert.deepEqual([only.ok, only.afterShot, actsAndPictures(helper)], [false, undefined, []])
    const later = await callTool(rt, 'desktop_batch', { afterShot: true, steps: [pressIn(11), denied] }) as PicturedBatch
    assert.deepEqual([later.ok, later.failedAt, actsAndPictures(helper)], [false, 1, ['act 11', 'capture 11']])
  }
  await rt.session.close()
})

test('afterShot on an act, an intent and a batch: a picture once it is done, as a shot and a path and never as an image', async () => {
  const { helper, rt } = await runtime()
  helper.extraWindows = [ROUTES]
  // One act: the picture is on its receipt.
  const one = await callTool(rt, 'desktop_act', { ...pressIn(11).args, afterShot: true }) as Pictured & { methodUsed: string }
  assert.deepEqual([one.methodUsed, one.afterShot, actsAndPictures(helper)], ['auto', pictureOf(one.afterShot.shot), ['act 11', 'capture 11']])
  assert.match(one.afterShot.shot, /^shot_/)
  // An intent has it too, and every kind of act takes the key: it is no kind's own.
  const intent = await callTool(rt, 'desktop_intent', { verb: 'click', window: 11, target: 'Save', afterShot: true }) as Pictured & { ok: boolean }
  assert.deepEqual([intent.ok, intent.afterShot], [true, pictureOf(intent.afterShot.shot)])
  for (const args of [{ act: 'type', text: 'Harbour' }, { act: 'scroll', dy: 3 }, { act: 'keys', keys: 'cmd+s' }]) {
    const done = await callTool(rt, 'desktop_act', { window: 11, ...args, afterShot: true }) as Pictured
    assert.deepEqual(done.afterShot, pictureOf(done.afterShot.shot), args.act)
  }
  // false asks for none, as leaving the key out does. A word in its place is refused, not read as true.
  helper.calls = []
  assert.equal('afterShot' in (await callTool(rt, 'desktop_act', { ...pressIn(11).args, afterShot: false }) as object), false)
  await assert.rejects(callTool(rt, 'desktop_act', { ...pressIn(11).args, afterShot: 'yes' }), (e: unknown) => refusedAs('bad_request')(e) && (e as ScreenRefusal).message === 'afterShot is true or false, not "yes"')
  assert.deepEqual(actsAndPictures(helper), ['act 11'])
  // The sentence for a key that a kind does not read is held to 200 bytes. afterShot is every kind's and says
  // nothing of what the act does, so the sentence does not name it: with it the longest would pass its bytes.
  const stray = await refusal(callTool(rt, 'desktop_intent', { verb: 'scroll_until', window: 11, targetText: 'Sailing 9', target: 'Save', afterShot: true }))
  assert.equal(stray.message, 'verb scroll_until does not take target (click, set_field, choose take it). It takes roi, trace, noProgress, expect, window, targetText, container, strategy, hint, direction, maxSteps, step, timeoutMs')
  assert.ok(Buffer.byteLength(stray.message) <= 200)
  // The refusal of a key that the tool does not take at all names every key of the tool, and this one among them.
  assert.match((await refusal(callTool(rt, 'desktop_act', { ...pressIn(11).args, colour: 'red' }))).message, /^desktop_act does not take colour\. It takes expect, act, window, .*, settleMs, afterShot, changed, changedBytes, changedMs$/)

  // A batch: one picture when it ends, of the window its last act went to, whatever was read after.
  helper.calls = []
  const batch = await callTool(rt, 'desktop_batch', { afterShot: true, steps: [pressIn(11), pressIn(13), { tool: 'desktop_ax', args: { window: 11 } }] }) as PicturedBatch
  assert.deepEqual([batch.ok, batch.afterShot, actsAndPictures(helper)], [true, pictureOf(batch.afterShot?.shot), ['act 11', 'act 13', 'capture 13']])
  assert.deepEqual(batch.results.map(r => 'afterShot' in r.result), [false, false, false], 'no step asked for one of its own')
  // Stopped at a step that failed: the picture is of the window that step was sent to, and the step after it never ran.
  helper.calls = []
  const halted = await callTool(rt, 'desktop_batch', { afterShot: true, steps: [pressIn(11), { tool: 'desktop_act', args: { act: 'click', window: 13, target: { ref: 'e3' }, method: 'event' } }, pressIn(11)] }) as PicturedBatch
  assert.deepEqual([halted.ok, halted.failedAt, halted.stopped, halted.results[1]!.error.code, halted.afterShot, actsAndPictures(helper)],
    [false, 1, true, 'needs_foreground', pictureOf(halted.afterShot?.shot), ['act 11', 'act 13', 'capture 13']])
  // A step that asks for its own has it on its result. When it is the batch's last act, that picture is the batch's too: it is taken once.
  helper.calls = []
  const shared = await callTool(rt, 'desktop_batch', { afterShot: true, steps: [pressIn(11, { afterShot: true }), pressIn(13, { afterShot: true })] }) as PicturedBatch
  const [first, last] = shared.results.map(r => (r.result as Pictured).afterShot)
  assert.deepEqual([actsAndPictures(helper), first, last, shared.afterShot], [['act 11', 'capture 11', 'act 13', 'capture 13'], pictureOf(first!.shot), pictureOf(last!.shot), last])
  assert.notEqual(first!.shot, last!.shot)
  // Steps that ran after that act may have waited for the window to change, so then the batch takes its own when it ends.
  helper.calls = []
  const waited = await callTool(rt, 'desktop_batch', { afterShot: true, steps: [pressIn(11, { afterShot: true }), { tool: 'desktop_ax', args: { window: 11 } }] }) as PicturedBatch
  assert.deepEqual([actsAndPictures(helper), waited.afterShot, waited.afterShot?.shot === waited.results[0]!.result.afterShot.shot], [['act 11', 'capture 11', 'capture 11'], pictureOf(waited.afterShot?.shot), false])
  // A refused step's own picture is in its error, and is the batch's in the same way.
  helper.calls = []
  const refused = await callTool(rt, 'desktop_batch', { afterShot: true, steps: [{ tool: 'desktop_act', args: { act: 'click', window: 11, target: { ref: 'e3' }, method: 'event', afterShot: true } }] }) as PicturedBatch
  assert.deepEqual([refused.ok, actsAndPictures(helper), refused.afterShot], [false, ['act 11', 'capture 11'], refused.results[0]!.error.detail.afterShot])
  assert.deepEqual(refused.afterShot, pictureOf(refused.afterShot?.shot))
  // A compact step keeps it: it is what the step was asked for.
  const compact = await callTool(rt, 'desktop_batch', { compact: true, steps: [pressIn(11, { afterShot: true })] }) as PicturedBatch
  assert.deepEqual(['afterShot' in compact.results[0]!.result, 'raw' in compact.results[0]!.result, 'afterShot' in compact], [true, false, false])
  // A batch with no act or intent has nothing to take a picture after, and is refused before a step runs.
  helper.calls = []
  await assert.rejects(callTool(rt, 'desktop_batch', { afterShot: true, steps: [{ tool: 'desktop_ax', args: { window: 11 } }] }), (e: unknown) => refusedAs('bad_request')(e) && (e as ScreenRefusal).message === 'A batch afterShot needs an act or intent')
  assert.equal(helper.of('ax_tree').length, 0)

  // Over MCP the picture is a path: no image is attached, for an act or for a batch.
  const server = new McpServer(rt)
  type Reply = { content: { type: string }[]; structuredContent: Pictured; isError: boolean }
  const call = async (name: string, args: object) => (await server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }))!.result as Reply
  for (const [name, args] of [['desktop_act', { ...pressIn(11).args, afterShot: true }], ['desktop_batch', { afterShot: true, steps: [pressIn(11)] }]] as const) {
    const reply = await call(name, args)
    assert.deepEqual([reply.content.map(c => c.type), reply.structuredContent.afterShot, reply.isError], [['text'], pictureOf(reply.structuredContent.afterShot.shot), false], name)
  }
  await rt.session.close()
})

test('--after-shot on takes a picture after every act and intent, in a batch too, and no call turns it off', async () => {
  const auditPath = join(scratch, 'after-shot-audit.jsonl')
  const { helper, rt } = await runtime({ afterShot: true, auditPath })
  const without = await runtime()
  assert.deepEqual([rt.session.afterShots, without.rt.session.afterShots], [true, false])
  // desktop_health says that the option is on, and has no word of it where it is off.
  assert.deepEqual([(await callTool(rt, 'desktop_health') as { afterShot?: boolean }).afterShot, 'afterShot' in (await callTool(without.rt, 'desktop_health') as object)], [true, false])
  await without.rt.session.close()
  const said = await callTool(rt, 'desktop_act', pressIn(11).args) as Pictured
  const no = await callTool(rt, 'desktop_act', { ...pressIn(11).args, afterShot: false }) as Pictured
  const intent = await callTool(rt, 'desktop_intent', { verb: 'click', window: 11, target: 'Save', afterShot: false }) as Pictured
  assert.deepEqual(actsAndPictures(helper), ['act 11', 'capture 11', 'act 11', 'capture 11', 'act 11', 'capture 11'])
  // Every line of an act or an intent has the shot and the file it is in.
  const lines = readFileSync(auditPath, 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(l => l.event === 'screen.act' || l.event === 'intent.result')
  assert.deepEqual(lines.map(l => [l.event, l.detail.shot, l.detail.path]), [['screen.act', said.afterShot.shot, SHOT], ['screen.act', no.afterShot.shot, SHOT], ['intent.result', intent.afterShot.shot, SHOT]])

  // In a batch: one picture for each step that acted, none for a read, and none on top for the batch.
  helper.calls = []
  const batch = await callTool(rt, 'desktop_batch', { steps: [pressIn(11), { tool: 'desktop_ax', args: { window: 11 } }, pressIn(11, { afterShot: false })] }) as PicturedBatch
  assert.deepEqual([actsAndPictures(helper), batch.results.map(r => 'afterShot' in r.result), 'afterShot' in batch], [['act 11', 'capture 11', 'act 11', 'capture 11'], [true, false, true], false])
  // A batch that asks for one as well, and ends with an act, is given that act's: none is taken on top.
  helper.calls = []
  const both = await callTool(rt, 'desktop_batch', { afterShot: true, steps: [pressIn(11), pressIn(11)] }) as PicturedBatch
  assert.deepEqual([actsAndPictures(helper), both.afterShot], [['act 11', 'capture 11', 'act 11', 'capture 11'], both.results[1]!.result.afterShot])
  // One that goes on reading after its last act asked for the window as the batch left it, and that is one picture more.
  helper.calls = []
  const read = await callTool(rt, 'desktop_batch', { afterShot: true, steps: [pressIn(11), { tool: 'desktop_ax', args: { window: 11 } }] }) as PicturedBatch
  assert.deepEqual([actsAndPictures(helper), read.afterShot?.shot === read.results[0]!.result.afterShot.shot], [['act 11', 'capture 11', 'capture 11'], false])
  await rt.session.close()

  // The option as it is written: on or off, for the server and for every command.
  assert.deepEqual([runtimeOptionsFromArgv(['--after-shot', 'on']), runtimeOptionsFromArgv(['act', 'press', '--after-shot=off'])], [{ afterShot: true }, { afterShot: false }])
  assert.deepEqual(serverOptionsFromArgv(['--after-shot', 'on', '--socket', 'off']), { afterShot: true, socket: 'off' })
  // Any other word would be read as off, and a host that keeps a picture of every act would have none, unsaid.
  for (const word of ['yes', 'true', '1']) {
    assert.throws(() => serverOptionsFromArgv(['--after-shot', word]), (e: unknown) => e instanceof OptionError && e.message === '--after-shot expects on or off', word)
    const mistyped = await runRefused('act', 'press', '--window', '11', '--target', 'e3', '--after-shot', word)
    assert.deepEqual([mistyped.code, mistyped.out, mistyped.err.split('\n')[0]], [2, '', 'clara-screen: --after-shot expects on or off'], word)
  }
  // Left without its value it would be left out, and the pictures with it.
  assert.throws(() => serverOptionsFromArgv(['--socket', 'off', '--after-shot']), (e: unknown) => e instanceof OptionError && e.message === '--after-shot needs a value')
  assert.throws(() => runtimeOptionsFromArgv(['act', 'press', '--after-shot']), (e: unknown) => e instanceof OptionError && e.message === '--after-shot needs a value')
  assert.throws(() => serverOptionsFromArgv(['--after-shot', '']), (e: unknown) => e instanceof OptionError && e.message === '--after-shot needs a value')
  // The variable says it for a server whose command line a host does not write. The option wins, and a variable
  // that is neither on nor off is not used, which health says.
  process.env.CLARA_SCREEN_AFTER_SHOT = 'on'
  try {
    const [byVariable, byOption] = [await runtime(), await runtime({ afterShot: false })]
    assert.deepEqual([byVariable.rt.session.afterShots, byOption.rt.session.afterShots, byVariable.rt.warnings], [true, false, []])
    process.env.CLARA_SCREEN_AFTER_SHOT = 'yes'
    const unread = await runtime()
    assert.equal(unread.rt.session.afterShots, false)
    assert.deepEqual((await callTool(unread.rt, 'desktop_health') as { warnings: string[] }).warnings, ['after shot: CLARA_SCREEN_AFTER_SHOT is "yes", not on or off, and was not used'])
    for (const made of [byVariable, byOption, unread]) await made.rt.session.close()
  } finally { delete process.env.CLARA_SCREEN_AFTER_SHOT }
})

test('the picture a batch asked for is on the trail by its own look line, with its file: a batch writes no line of its own', async () => {
  const auditPath = join(scratch, 'batch-shot-audit.jsonl')
  const { helper, rt } = await runtime({ auditPath })
  // The batch reads after its last act, so the picture it asked for is one more than any step's, and no act's line has it.
  const batch = await callTool(rt, 'desktop_batch', { afterShot: true, steps: [pressIn(11), { tool: 'desktop_ax', args: { window: 11 } }] }) as PicturedBatch
  assert.deepEqual([actsAndPictures(helper), batch.afterShot], [['act 11', 'capture 11'], pictureOf(batch.afterShot?.shot)])
  const lines = readFileSync(auditPath, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.deepEqual(lines.filter(l => l.event === 'screen.look').map(l => l.detail), [{ window: 11, shot: batch.afterShot?.shot, path: SHOT, after: true }])
  assert.deepEqual(lines.filter(l => l.event === 'screen.act').map(l => ['shot' in l.detail, 'path' in l.detail, 'noShot' in l.detail]), [[false, false, false]])
  await rt.session.close()
})
