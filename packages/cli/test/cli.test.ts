import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createServer as createSocketServer } from 'node:net'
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
import { CdpBackend, refusalFromHelper, OffHelperPort, ScreenRefusal, VlaBackend, decodeVla, encodeVla } from '../../core/src/index.ts'
import type { HelperEvent, HelperPort, HelperReply, HelperState } from '../../core/src/index.ts'
import { COMMAND_OPTIONS, main, toolCall } from '../src/cli.ts'
import { installSkill } from '../src/install-skill.ts'
import { MCP_PROTOCOL_VERSIONS, McpServer, TOOLS, callTool, createRuntime, defaultShotsPath, runtimeOptionsFromArgv, serveStdio, toolFailed } from '../src/mcp.ts'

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
// Nothing here may reach a real screen: the helper is off for every process we start.
const ENV = { ...process.env, HOME: scratch, CLARA_SCREEN_SOCKET: 'off', CLARA_SCREEN_SHOTS_FILE: 'off', CLARA_SCREEN_POLICY: POLICY, CLARA_SCREEN_VLA_URLS: '', CLARA_SCREEN_CDP_URL: '', CLARA_SCREEN_CALLER: '', CLARA_SCREEN_AUDIT: '' }
const refusedAs = (code: string) => (e: unknown) => e instanceof ScreenRefusal && e.code === code
const OFF = ['--socket', 'off', '--policy', POLICY]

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
  async request(op: string, fields: Record<string, unknown> = {}): Promise<HelperReply> {
    this.calls.push({ op, fields })
    const f = fields as Record<string, any>
    if (op === 'hello') return { helper_version: '1.0.0', build_version: 'a123def', grants: { ax: true, screen: true }, armed: true, locked: false }
    if (op === 'windows') return { windows: [...this.extraWindows, { window: 11, bundle: 'com.apple.Mail', app: 'Mail', title: 'Inbox', frame: { x: 0, y: 0, width: 800, height: 600 }, onscreen: true }, { window: 12, bundle: 'com.apple.Notes', app: 'Notes', title: 'Notes', frame: { x: 0, y: 0, width: 600, height: 400 }, onscreen: true }] }
    if (op === 'ax_tree') return { text: 'e1 AXWindow "Inbox"\n  e3 AXButton "Save" press', refs: 2, truncated: false, window: f.window, generation: 1 }
    if (op === 'capture') return { path: SHOT, size: { width: 1600, height: 1200 }, scale: 2, frame: { x: 0, y: 0, width: 800, height: 600 }, window: f.target.window, generation: 1 }
    if (op === 'stream_start') return { stream: 'S', window: f.window, roi: f.roi, frame: { x: 0, y: 0, width: 800, height: 600 }, width: 800, height: 600 }
    if (op === 'stream_frame') return { seq: 1, jpeg_base64: '/9j/2Q==' }
    if (op === 'act') { if (f.method === 'event' && !this.allowEvents) throw new ScreenRefusal('needs_foreground', 'the window is covered', { retryable: true }); return { method_used: f.method ?? 'auto' } }
    return {}
  }
  state(): HelperState { return { connected: true, socket: 'memory' } }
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
  assert.deepEqual(show.json.bundles.find((b: { bundle: string }) => b.bundle === 'com.apple.Notes'), { bundle: 'com.apple.Notes', access: 'look', source: 'set' })
  assert.ok(show.json.bundles.some((b: { bundle: string; access: string }) => b.bundle === 'com.1password.1password' && b.access === 'hidden'))
  assert.equal((await run(...OFF, '--profile', 'readonly', 'policy', 'show')).json.profile.name, 'readonly')

  const idle = await run(...OFF, 'policy', 'check', '--class', 'act.foreground', '--bundle', 'com.apple.Mail', '--user-idle', '--compact')
  assert.deepEqual(idle.json, { effect: 'allow', reason: 'the default profile (concurrent) allows act.foreground', profile: 'concurrent', matchedRule: 'profile:concurrent:act.foreground', requireApproval: false })
  assert.equal(idle.out.includes('\n'), false, '--compact is one line')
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
  const steps = [{ tool: 'desktop_act', args: { act: 'press', window: 11, target: { ref: 'e3' } } }, { tool: 'desktop_act', args: { act: 'click', window: 11, target: { ref: 'e3' }, method: 'event' } }, { tool: 'desktop_act', args: { act: 'type', window: 11, text: 'after' } }]
  const halted = await callTool(rt, 'desktop_batch', { steps }) as { ok: boolean; completed: number; failedAt: number; stopped: boolean; results: { ok: boolean; error?: { code: string; retryable?: boolean } }[] }
  assert.deepEqual([halted.ok, halted.completed, halted.failedAt, halted.stopped, halted.results.length], [false, 1, 1, true, 2])
  assert.deepEqual([halted.results[1]!.error!.code, halted.results[1]!.error!.retryable], ['needs_foreground', true])
  assert.equal(toolFailed('desktop_batch', halted), true)
  assert.deepEqual(helper.of('act').map(a => a.act), ['press', 'click'])
  // Told to go on, it runs the rest and still reports the batch as failed, naming the first failure.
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
async function lossyHelper(): Promise<{ path: string; took: string[]; close(): Promise<void> }> {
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
        if (m.op === 'act' || m.op === 'clipboard') { took.push(`${m.op} ${m.text ?? m.act}`); socket.destroy(); return }
        const reply = m.op === 'hello' ? { helper_version: '1.0.0', grants: { ax: true, screen: true }, armed: true, locked: false }
          : m.op === 'windows' ? { windows: [window] } : m.op === 'window_info' ? { window }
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
  const lost = { code: 'unavailable', message: 'Clara Screen went away: closed. The act may have taken effect: read the window again before sending it again', retryable: false, detail: { reason: 'delivery_unknown', op: 'act' } }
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
      const onward = await callTool(rt, 'desktop_batch', { steps: [{ tool: 'desktop_look', args: {} }, { tool: 'desktop_windows' }], continueOnError: true }) as Batch
      assert.deepEqual([onward.ok, onward.failedAt, onward.stopped, onward.results.map(r => r.ok), onward.results[0]!.error.code], [false, 0, undefined, [false, true], 'bad_request'])
    } finally { await rt.session.close() }
  } finally { await helper.close() }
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
  const refused = { code: 'unavailable', message: 'there is no app named Calculater on this Mac. Did you mean Calculator?', detail: { reason: 'no_such_app', closest: ['Calculator'] } }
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
  assert.deepEqual([failed.ok, failed.result.effect, failed.error!.code, failed.error!.retryable, failed.error!.detail], [false, 'no_effect', 'no_effect', true, { step: 0, effect: 'no_effect', required: 'not_no_effect', methodUsed: 'auto' }])
  assert.match(failed.error!.message, /steps\[0\] was delivered by auto and changed nothing.*method foreground/)
  assert.equal(toolFailed('desktop_batch', guarded), true)
  // expectChanged is the same flag, and continueOnError still runs the rest.
  const onward = await callTool(rt, 'desktop_batch', { steps: [{ ...cell, expectChanged: true }, type], continueOnError: true }) as Batch
  assert.deepEqual([onward.ok, onward.failedAt, onward.results.map(r => r.ok), typed()], [false, 0, [false, true], 2])

  // A canvas with nothing to watch is unknown: true lets it pass, "changed" does not.
  click = 'unknown'
  assert.equal((await callTool(rt, 'desktop_batch', { steps: [{ ...cell, requireEffect: true }, type] }) as Batch).ok, true)
  const strict = await callTool(rt, 'desktop_batch', { steps: [{ ...cell, requireEffect: 'changed' }, type] }) as Batch
  assert.deepEqual([strict.ok, strict.results[0]!.error!.code, strict.results[0]!.error!.detail.effect, strict.results[0]!.error!.detail.required, typed()], [false, 'no_effect', 'unknown', 'changed', 3])
  click = 'changed'
  const fine = await callTool(rt, 'desktop_batch', { steps: [{ ...cell, requireEffect: 'changed' }, { ...type, requireEffect: true }] }) as Batch
  assert.deepEqual([fine.ok, fine.completed, typed()], [true, 2, 4])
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

test('an audit file gets a line per decision', async () => {
  const auditPath = join(scratch, 'audit.jsonl')
  const { rt } = await runtime({ auditPath })
  await callTool(rt, 'desktop_intent', { verb: 'click', window: 11, target: 'Save' })
  const lines = readFileSync(auditPath, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.deepEqual(lines.map(l => l.event), ['policy.decision', 'policy.decision', 'intent.result'])
  assert.ok(lines.every(l => l.caller.id === 'tester'))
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
  const server = createServer((_req, res) => { res.statusCode = 404; res.end() })
  server.on('upgrade', (req, socket) => {
    const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    socket.on('error', () => {})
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
  return { url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws`, close: () => new Promise(r => { server.closeAllConnections(); server.close(() => r()) }) }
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

test('CLI health exits naturally after probing VLA and CDP sockets', async t => {
  const server = await pointerServer()
  t.after(() => server.close())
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

test('initialize negotiates a version and names the server; notifications get no reply', async () => {
  const { rt } = await runtime()
  const server = new McpServer(rt)
  const init = await server.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test-client', version: '1' } } })
  assert.deepEqual([init!.jsonrpc, init!.id], ['2.0', 1])
  const result = init!.result as { protocolVersion: string; capabilities: unknown; serverInfo: unknown; instructions: string }
  assert.equal(result.protocolVersion, '2024-11-05')
  assert.deepEqual(result.capabilities, { tools: { listChanged: false } })
  assert.deepEqual(result.serverInfo, { name: 'clara-screen', version: '0.1.6' })
  assert.match(result.instructions, /desktop_windows/)
  assert.match(result.instructions, /menubar: true.*left-side.*Window Server.*Menubar.*desktop_ax.*query/)
  const newer = await server.handle({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '2099-01-01' } })
  assert.equal((newer!.result as { protocolVersion: string }).protocolVersion, MCP_PROTOCOL_VERSIONS[0])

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
  for (const tool of tools) {
    assert.equal(tool.inputSchema.type, 'object', tool.name)
    assert.ok(tool.description.length > 20, tool.name)
    for (const key of tool.inputSchema.required ?? []) assert.ok(key in tool.inputSchema.properties, `${tool.name}.${key}`)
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
  for (const [name, args] of [
    ['desktop_act', type], ['desktop_lease', { action: 'hold', window: 11 }], ['desktop_window', { window: 11, x: 5 }],
    ['desktop_clipboard', { action: 'write', text: 'x' }], ['desktop_clipboard', { action: 'read' }], ['desktop_clipboard', { action: 'copy', window: 11 }],
    ['desktop_open', ledger], ['desktop_open', { ...ledger, activate: true }], ['desktop_quit', ledger],
  ] as const) {
    const reply = await server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
    assert.deepEqual(reply!.result, { content: [{ type: 'text', text: JSON.stringify({ error: stopped }) }], structuredContent: { error: stopped }, isError: true }, `${name} ${JSON.stringify(args)}`)
  }
  const intent = await callTool(rt, 'desktop_intent', { verb: 'click', window: 11, target: 'Save' }) as { ok: boolean; error: unknown }
  assert.deepEqual([intent.ok, intent.error, toolFailed('desktop_intent', intent)], [false, stopped, true])
  const batch = await callTool(rt, 'desktop_batch', { steps: [{ tool: 'desktop_act', args: type }, { tool: 'desktop_act', args: type }] }) as { failedAt: number; results: { ok: boolean; error: unknown }[] }
  assert.deepEqual([batch.failedAt, batch.results.map(r => [r.ok, r.error]), toolFailed('desktop_batch', batch)], [0, [[false, stopped]], true])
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
  assert.deepEqual([cut.failedAt, cut.results.map(r => r.ok ? 'ok' : r.error)], [1, ['ok', stopped, 'ok', stopped, stopped, stopped, stopped]])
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
  const child = spawn(process.execPath, [MCP], { env: ENV, stdio: ['pipe', 'pipe', 'pipe'] })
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
  assert.deepEqual(toolCall(['act', 'drag'], { window: '11', target: '10,20', from: 'e9', to: '300,40', method: 'foreground' }).args, want, '--target wins when both are given')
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

test('a batch takes the string targets an agent writes: point:900,260 is a point, not a crash', async () => {
  const { helper, rt } = await runtime()
  const batch = await callTool(rt, 'desktop_batch', { steps: [
    { tool: 'desktop_act', args: { act: 'click', window: 11, target: 'point:900,260', method: 'foreground' } },
    { tool: 'desktop_act', args: { act: 'drag', window: 11, target: 'point:900,260', to: 'point:400,260', method: 'foreground' } },
    { tool: 'desktop_act', args: { act: 'press', window: 11, target: 'ref:e3' } },
    { tool: 'desktop_intent', args: { verb: 'click', window: 11, target: 'point:120,40' } },
    { tool: 'desktop_act', args: { act: 'click', window: 11, target: 'point:oops' } },
    { tool: 'desktop_act', args: { act: 'click', window: 11, target: 'point:1,1' } },
  ] }) as { ok: boolean; completed: number; failedAt: number; stopped: boolean; results: { ok: boolean; error?: { code: string; message: string }; result?: { backendUsed?: string } }[] }
  assert.deepEqual([batch.ok, batch.completed, batch.failedAt, batch.stopped], [false, 4, 4, true])
  assert.deepEqual(batch.results.map(r => r.ok), [true, true, true, true, false])
  assert.equal(batch.results[4]!.error!.code, 'bad_request')
  assert.doesNotMatch(batch.results[4]!.error!.message, /in' operator/)
  assert.equal(batch.results[3]!.result!.backendUsed, 'foreground', 'the intent took the string as a point too: nothing is named "point:120,40"')
  assert.deepEqual(helper.of('act').map(a => [a.act, a.method, a.target, a.to]), [
    ['click', 'foreground', { point: { x: 900, y: 260 } }, undefined],
    ['drag', 'foreground', { point: { x: 900, y: 260 } }, { point: { x: 400, y: 260 } }],
    ['press', undefined, { ref: 'e3' }, undefined],
    ['click', 'event', { point: { x: 120, y: 40 } }, undefined],
    ['click', 'foreground', { point: { x: 120, y: 40 } }, undefined],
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

test('batch goes on past a press that had nothing to do, and stops honestly at a check it could not make', async () => {
  const helper = new ScriptedHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY, caller: 'tester' })
  const call = async (...steps: object[]) => (await new McpServer(rt).handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'desktop_batch', arguments: { steps } } }))!.result as { isError: boolean; structuredContent: any }
  // The tab is the one already showing: pressing it changes nothing, and that is right.
  let tab: Record<string, unknown> = { role: 'AXRadioButton', value: '1' }
  let listed: Record<string, unknown> = {}
  helper.tree = f => f.ref && f.max_depth === 1
    ? { text: '', refs: 1, truncated: false, window: f.window, generation: 1, element: { ref: f.ref, ...tab } }
    : { text: 'e3 AXRadioButton "Timetable" press', refs: 1, truncated: false, window: f.window, generation: 1, ...listed }
  helper.act = f => ({ method_used: f.act === 'press' ? 'ax' : 'event', effect: f.act === 'press' ? 'no_effect' : 'unknown' })
  const press = { tool: 'desktop_act', args: { window: 11, act: 'press', target: 'ref:e3', method: 'ax' } }
  const keys = { tool: 'desktop_act', args: { window: 11, act: 'keys', keys: ['cmd+comma'] } }
  const selected = await call(press, keys)
  assert.deepEqual([selected.isError, selected.structuredContent.ok, selected.structuredContent.completed], [false, true, 2])
  assert.deepEqual([selected.structuredContent.results[0].result.effect, selected.structuredContent.results[0].result.already, selected.structuredContent.results[0].result.selected], ['no_effect', true, true])
  // The same through an intent.
  const routed = await call({ tool: 'desktop_intent', args: { window: 11, verb: 'click', target: 'ref:e3', strategy: 'ax' } }, keys)
  assert.deepEqual([routed.isError, routed.structuredContent.completed, routed.structuredContent.results[0].result.detail.already], [false, 2, true])
  // A tab that is not showing after the press did not take it: the keys would go somewhere else.
  tab = { role: 'AXRadioButton', value: '0' }
  const missed = await call(press, keys)
  assert.deepEqual([missed.isError, missed.structuredContent.failedAt, missed.structuredContent.results.length, missed.structuredContent.results[0].error.code], [true, 0, 1, 'no_effect'])

  // A check that could not be made stops the batch, and the step says what is known: delivered, not checked, why.
  listed = { refs: 0, text: '', omitted: 9 }
  helper.act = () => ({ method_used: 'ax', effect: 'changed' })
  const unchecked = await call({ ...press, expect: { ax: { exactName: 'Draft', exists: false }, waitMs: 0 } }, keys)
  const step = unchecked.structuredContent.results[0]
  assert.deepEqual([unchecked.isError, unchecked.structuredContent.failedAt, unchecked.structuredContent.stopped, step.ok, step.result.error.code, step.result.verification.reason, step.result.effect],
    [true, 0, true, false, 'inconclusive', 'omitted', 'changed'])
  assert.equal(helper.of('act').filter(a => a.act === 'keys').length, 2, 'the keys after the unchecked step were not sent')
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
      const empty = await callTool(rt, 'desktop_intent', args) as Refused
      assert.deepEqual([empty.ok, empty.error.code, empty.error.message], [false, 'bad_request', 'menu needs a path of item names'], typed)
    }
  }
  assert.equal(helper.of('act').length, 2, 'a name that is not there, or is empty, presses nothing')
  await callTool(rt, 'desktop_intent', { ...menu.args, path: 'Edit › Delete' })
  assert.equal(helper.of('act').at(-1)!.target.ref, 'e4')
  const help = (await run('help')).out
  for (const term of ['desktop_intent', 'desktop_ax', 'native drag needs --method foreground', 'Drink\\tPrice', 'unverified']) assert.ok(help.includes(term), term)
  rt.session.close()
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
  const blank = await callTool(rt, 'desktop_intent', { verb: 'choose', window: 11, target: 'Deck' }) as any
  assert.deepEqual([blank.ok, blank.error.code, blank.error.message], [false, 'bad_request', 'choose needs a target and text: the option to choose'])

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
        assert.deepEqual([result.failedAt, result.results.length, result.results[0].error.detail.incidentalChange], [0, 1, true])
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
  const retitled = await run({ window_title: '* Budget', basis: ['focus'] })
  assert.deepEqual([retitled.ok, retitled.completed], [true, 2])
  // A verdict that rests on a window above the app alone still stops them.
  const elsewhere = await run({ chrome_opened: [92], basis: ['chrome'] })
  assert.deepEqual([elsewhere.failedAt, elsewhere.results[0].error.code, elsewhere.results[0].error.detail.incidentalChange], [0, 'no_effect', true])
  assert.equal(helper.of('act').filter(f => f.act === 'keys').length, 2)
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
    assert.deepEqual(batch.results[0].result, { methodUsed: 'ax', effect: 'no_effect', already: true, checked: true })
  }
  assert.equal(typed(), 3)

  // Sent and not taken is still a miss: a press that changed nothing, a state that belongs to another verb, an
  // older helper's plain no_effect, and anything but a plain true.
  for (said of [{ checked: false }, { visible: true }, {}, { already: 'yes' }]) {
    const guarded = await callTool(rt, 'desktop_batch', { steps: [{ ...check, requireEffect: true }, type] }) as any
    assert.deepEqual([guarded.ok, guarded.failedAt, guarded.results[0].error.code, guarded.results.length], [false, 0, 'no_effect', 1], JSON.stringify(said))
    const unguarded = await callTool(rt, 'desktop_batch', { steps: [check, type] }) as any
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
    assert.deepEqual(batch.results[0].result, { methodUsed: 'ax', effect: 'no_effect', visible: true })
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
      assert.deepEqual(got, await seen('AXPress', requireEffect), `${effect} ${requireEffect}`)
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
      // With no gate the batch goes on and lists the step, also when something changed.
      const unguarded = await callTool(rt, 'desktop_batch', { steps: [verb(name), type] }) as any
      assert.deepEqual([unguarded.ok, unguarded.completed, unguarded.unverified], [true, 2, [0]], `${name} ${effect}`)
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
    assert.deepEqual(props.roi.anyOf.map((v: { type: string }) => v.type), ['object', 'string'])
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
  assert.equal(helper.of('windows').length, 2, 'the frame cache was invalidated')
  const [lease] = helper.of('lease_set')
  assert.equal(helper.of('lease_set').length, 1)
  assert.equal(lease!.window, 11)
  assert.equal(helper.of('window_frame')[0]!.lease, lease!.lease)
  assert.equal(helper.of('act').length, 0)
  await rt.session.close()
})

test('a window another client holds is busy over MCP, in a batch and from the command line, naming the holder and when its hold lapses', async () => {
  // What the helper answers on its socket while another client (a second MCP server, another command line) holds window 11.
  const taken = { ok: false, error: 'not_leased', detail: 'window 11 is held by Agent Z through another client. The hold lapses in 42 s unless it is renewed', retryable: true, held_by: 'agent-z', held_by_name: 'Agent Z', expires_in_ms: 42_000 }
  const busy = { code: 'busy', message: taken.detail, retryable: true, detail: { reason: 'other_client', holder: 'Agent Z', holderId: 'agent-z', expiresInMs: 42_000 } }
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
    assert.deepEqual(reply!.result, { content: [{ type: 'text', text: JSON.stringify({ error: busy }) }], structuredContent: { error: busy }, isError: true }, name)
  }
  const intent = await callTool(rt, 'desktop_intent', { verb: 'click', window: 11, target: 'Save' }) as { ok: boolean; error: unknown }
  assert.deepEqual([intent.ok, intent.error, toolFailed('desktop_intent', intent)], [false, busy, true])
  // A batch stops at the step that met the other client, and says why.
  const batch = await callTool(rt, 'desktop_batch', { steps: [{ tool: 'desktop_act', args: type }, { tool: 'desktop_act', args: type }] }) as { failedAt: number; results: { ok: boolean; error: unknown }[] }
  assert.deepEqual([batch.failedAt, batch.results.map(r => [r.ok, r.error]), toolFailed('desktop_batch', batch)], [0, [[false, busy]], true])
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
    assert.deepEqual([oneShot.code, oneShot.json], [1, { error: busy }])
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

test('a menu bar command refused for the key window is pressed in one batch that holds the foreground', async () => {
  // The helper is scripted as it behaves with two documents of an app in front: a press on a command of the menu bar
  // is refused until this window was brought forward, and the document that had the keyboard gets it back when the
  // foreground lease ends. The helper's own tests are AuditActionTests and ForegroundHandoffTests.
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
  const { rt } = await runtime()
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
  desktop_clipboard: { action: 'read' },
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
  assert.deepEqual(refused.toJSON(), { code: 'bad_request', message: `${tool.name} does not take colour. It takes ${accepted.join(', ')}`, detail: { unknown: ['colour'], suggestions: {} } })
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
  const point = 'It takes ref, point, shot, x, y, shotPoint', takes = `${point}, exactName, role`
  assert.equal(await act({ target: { exactName: 'Save', rol: 'button' } }), `target does not take rol (did you mean role?). ${takes}`)
  assert.equal(await act({ target: { name: 'Save' } }), `target does not take name (did you mean exactName?). ${takes}`)
  assert.equal(await act({ target: 'e3', path: ['point:1,2', { pont: { x: 1, y: 2 } }] }), `path[1] does not take pont (did you mean point?). ${point}`)
  // A suggestion is made only where taking it gives a target. Beside a ref or a point nothing else belongs, and
  // only the target can be a name.
  assert.equal(await act({ target: { ref: 'e3', rol: 'button' } }), `target does not take rol. ${takes}`)
  assert.equal(await act({ target: { ref: 'e2', role: 'AXTextArea', name: '' } }), `target does not take name. ${takes}`)
  assert.equal(await act({ target: 'e3', to: { point: { x: 1, y: 2 }, shot_point: 'shot_ab12:1,2' } }), `to does not take shot_point. ${point}`)
  assert.equal(await act({ target: 'e3', to: { name: 'Done' } }), `to does not take name. ${point}`)
  assert.equal(await act({ target: 'e3', to: { exactName: 'Done' } }), `to does not take exactName. ${point}`)
  assert.equal(await act({ target: { point: { x: 1, y: 2, screen: true } } }), 'target.point does not take screen. It takes x, y')
  assert.equal(await act({ target: { shotPoint: { shot: 'shot_ab12', x: 1, y: 2, scale: 2 } } }), 'target.shotPoint does not take scale. It takes shot, x, y')
  const intent = (args: Record<string, unknown>) => said('desktop_intent', { verb: 'drag', window: 11, ...args })
  const spec = 'It takes ref, role, name, text, selector, point, shotPoint, description, shot, x, y'
  assert.equal(await intent({ from: { name: 'Card', rle: 'row' }, to: 'Done' }), `from does not take rle (did you mean role?). ${spec}`)
  // An intent's name also matches a label that only holds the words, so it is not offered for an exact name.
  assert.equal(await intent({ from: 'Card', to: { exactName: 'Done', role: 'button' } }), `to does not take exactName. ${spec}`)
  assert.equal(await intent({ verb: 'scroll_until', targetText: 'Sailing 9', container: { ref: 'e7', point: { x: 1, y: 2, z: 3 } } }), 'container.point does not take z. It takes x, y')
  const region = 'It takes x, y, width, height, w, h'
  assert.equal(await said('desktop_look', { window: 11, crop: { x: 0, y: 0, widht: 100, height: 50 } }), `crop does not take widht (did you mean width?). ${region}`)
  assert.equal(await said('desktop_look', { window: 11, crop: { x: 0, y: 0, width: 100, height: 50, scale: 2 } }), `crop does not take scale. ${region}`)
  for (const tool of ['desktop_vla', 'desktop_intent']) {
    assert.equal(await said(tool, { ...PLAIN[tool], roi: { x: 0, y: 0, width: 100, hight: 50 } }), `roi does not take hight (did you mean height?). ${region}`)
  }
  assert.deepEqual(helper.calls, [])
  assert.deepEqual(rt.session.leases.all(), [])
  await rt.session.close()

  // The command line reads the same objects: the stray key is named after its option, and the exit is 2.
  for (const [argv, said] of [
    [['act', 'press', '--window', '11', '--target', '{"exactName":"Save","rol":"button"}'], /--target does not take rol \(did you mean role\?\)/],
    [['act', 'press', '--window', '11', '--target', '{"ref":"e3","name":""}'], /--target does not take name\. It takes ref, /],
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
  assert.match((await said(type('Harbour'), { tool: 'desktop_windows', args: { apps: 'Timetable' } })).message, /^steps\[1\]: desktop_windows does not take apps \(did you mean app\?\)\. It takes app, onScreenOnly$/)
  // Keys inside a target or a region, and the step's own.
  assert.match((await said(type('Harbour'), { tool: 'desktop_act', args: { act: 'press', window: 11, target: { exactName: 'Save', rol: 'button' } } })).message, /^steps\[1\]: target does not take rol \(did you mean role\?\)/)
  assert.match((await said(type('Harbour'), { tool: 'desktop_act', args: { act: 'drag', window: 11, target: 'e3', path: [{ point: { x: 1, y: 2, z: 3 } }] } })).message, /^steps\[1\]: path\[0\]\.point does not take z\. It takes x, y$/)
  assert.match((await said(type('Harbour'), { tool: 'desktop_intent', args: { verb: 'click', window: 11, target: { name: 'Save', rle: 'button' } } })).message, /^steps\[1\]: target does not take rle \(did you mean role\?\)/)
  assert.match((await said(type('Harbour'), { tool: 'desktop_look', args: { window: 11, crop: { x: 0, y: 0, width: 9, height: 9, scale: 2 } } })).message, /^steps\[1\]: crop does not take scale\./)
  assert.match((await said(type('Harbour'), { tool: 'desktop_vla', args: { window: 11, instruction: 'Click Save', noProgress: { windowMS: 900 } } })).message, /^steps\[1\]: noProgress does not take windowMS \(did you mean windowMs\?\)\. It takes windowMs, minCalls$/)
  const step = await said(type('Harbour'), { name: 'desktop_act', arguments: { act: 'type', window: 11, text: 'Island' } })
  assert.equal(step.message, 'steps[1] does not take name (did you mean tool?), arguments (did you mean args?). It takes tool, args, waitMs, expect, requireEffect, expectChanged')
  assert.match((await said(type('Harbour'), { ...type('Island'), wait_ms: 50, require_effect: true })).message, /^steps\[1\] does not take wait_ms \(did you mean waitMs\?\), require_effect \(did you mean requireEffect\?\)/)
  // What is the step's is said to be: the tool's list of keys would not tell where it goes.
  const press = (extra: object) => said(type('Harbour'), { tool: 'desktop_act', args: { act: 'press', window: 11, target: 'e3', ...extra } })
  assert.equal((await press({ requireEffect: true })).message, 'steps[1]: requireEffect goes on the step, beside tool and args, not in args')
  assert.equal((await press({ expectChanged: 'changed', requireEffect: false })).message, 'steps[1]: requireEffect, expectChanged go on the step, beside tool and args, not in args')
  assert.deepEqual((await press({ requireEffect: true, colour: 'red' })).detail, { unknown: ['requireEffect'], suggestions: {} })
  // A new window's wait may ride in the arguments of the step that waits for it, and nowhere else.
  assert.equal((await press({ waitMs: 50 })).message, 'steps[1]: waitMs is the wait for window "$new", or for a desktop_ax match: this step has neither')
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

test('a command refuses an option it does not take, with the nearest it does, and exits 2', async () => {
  const stray = async (...argv: string[]) => { const result = await runRefused(...argv); assert.deepEqual([result.code, result.out], [2, ''], argv.join(' ')); return result.err }
  assert.equal(await stray('windows', '--apps', 'Timetable'), 'clara-screen: windows does not take --apps (did you mean --app?). It takes --app, --on-screen-only and the options every command does\nRun clara-screen help for the commands.')
  assert.match(await stray('ax', '--window', '11', '--exact_name', 'Save'), /ax does not take --exact_name \(did you mean --exact-name\?\)\. It takes --window, --query, /)
  assert.match(await stray('ax', '--window', '11', '--exactName', 'Save', '--refresh', '1'), /--exactName \(did you mean --exact-name\?\), --refresh \(did you mean --fresh\?\)/)
  // An aim spelt as its own option is the target.
  assert.match(await stray('act', 'type', '--window', '11', '--text', 'Harbour', '--ref', 'e5'), /act does not take --ref \(did you mean --target\?\)\. It takes --window, --target, --from, --to, /)
  assert.match(await stray('intent', 'click', '--window', '11', '--name', 'Save', '--role', 'button'), /intent does not take --name \(did you mean --target\?\), --role \(did you mean --target\?\)\. It takes /)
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
  const everywhere = ['--caller', 'tester', '--profile', 'readonly', '--audit', join(scratch, 'strict-audit.jsonl'), '--shots-file', 'off', '--vla-url', 'ws://127.0.0.1:9/ws', '--cdp-window', '11', '--surface', 'local-macos', '--compact']
  for (const command of [['policy', 'show'], ['health'], ['lease', 'list'], ['version'], ['tools']]) {
    assert.equal((await run(...OFF, ...everywhere, ...command)).code, 0, command.join(' '))
  }
  assert.equal((await run(...OFF, 'policy', 'check', '--class', 'act.background', '--bundle', 'com.apple.Mail', '--for', 'agent-7', '--trust-tier', 'local', '--user-idle')).code, 0)
  assert.equal((await run(...OFF, 'version', '--cdp-url', 'http://127.0.0.1:9/json')).code, 0)
})

test('the options a command lists are the ones it reads, and each reaches its tool under a key the tool takes', () => {
  // A value for each option that takes one. An option that is not here is a switch.
  const VALUE: Record<string, string> = {
    window: '11', app: 'Timetable', x: '40', y: '60', width: '640', height: '480', display: 'main', 'timeout-ms': '500', out: 'shot.jpg', edge: '640', crop: '1,2,30,40', quality: '0.5',
    query: 'Save', role: 'button', 'exact-name': 'Save', ref: 'e3', 'max-bytes': '4096', 'wait-ms': '100', target: 'ref:e3', from: 'ref:e4', to: 'ref:e5', container: 'ref:e6',
    text: 'Harbour', path: 'File>Export', 'target-text': 'Sailing 9', strategy: 'ax', hint: 'in the toolbar', button: 'right', count: '2', direction: 'down', 'max-steps': '5', step: '3',
    expect: '{"window":{"titleChanged":true}}', roi: '1,2,30,40', 'no-progress-ms': '900', 'no-progress-calls': '4', method: 'event', keys: 'cmd+s', name: 'AXShowMenu', dx: '0', dy: '3', unit: 'line', mods: 'shift',
    instruction: 'Click Save', 'end-rule': 'status', params: '{"ignoreCache":true}', steps: '[{"tool":"desktop_health"}]', args: '{"force":true}', class: 'act.background', bundle: 'com.example.timetable', for: 'agent-7', 'trust-tier': 'local',
  }
  const LINE: Record<string, string[]> = {
    health: ['health'], policy: ['policy', 'check'], windows: ['windows'], window: ['window', '11'], open: ['open'], quit: ['quit'], look: ['look'], ax: ['ax'], intent: ['intent', 'click'],
    act: ['act', 'press'], vla: ['vla'], cdp: ['cdp'], batch: ['batch'], lease: ['lease', 'hold'], call: ['call', 'desktop_health'], clipboard: ['clipboard', 'copy'],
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
  const none = await run(...OFF, 'act', '--window', '-1')
  assert.deepEqual([none.code, /set_value, focus or dialog$/m.test(none.err)], [2, true])
  assert.deepEqual((TOOLS.find(t => t.name === 'desktop_act')!.inputSchema.properties.act as { enum: string[] }).enum.at(-1), 'dialog')
})

test('a single command says the dialog it raised went with it; a batch that acts and answers accepts', needsChrome, async () => {
  const chrome = await headlessChrome()
  try {
    await chrome.open(`<!doctype html><title>Ferry booking</title>
      <button id="cancel" style="position: absolute; left: 20px; top: 20px; width: 200px; height: 30px">Cancel booking</button>
      <script>const said = []; window.__said = () => said; document.getElementById('cancel').onclick = () => said.push('confirm ' + confirm('Cancel the booking?'))</script>`)
    const page = [...OFF, '--cdp-url', `http://127.0.0.1:${chrome.port}`, '--compact']
    const said = async () => (await run(...page, 'cdp', '--window', '-1', '--method', 'Runtime.evaluate', '--params', '{"expression":"window.__said().join()"}')).json.result.result.value
    const dialog = { type: 'confirm', message: 'Cancel the booking?' }

    const click = await run(...page, 'act', 'click', '--window', '-1', '--target', 'point:120,35')
    assert.deepEqual([click.code, click.json.dialog, click.json.dismissedOnExit], [0, dialog, [{ window: -1, ...dialog }]])
    // The page was told Cancel as the command ended, so the next command finds it free and has nothing to answer.
    assert.equal(await said(), 'confirm false')
    const late = await run(...page, 'act', 'dialog', '--window', '-1', '--name', 'accept')
    assert.deepEqual([late.code, late.json.error.code, /one left open when a connection closes is dismissed$/.test(late.json.error.message)], [1, 'bad_request', true])

    const steps = JSON.stringify([{ tool: 'desktop_act', args: { act: 'click', window: -1, target: 'point:120,35' } }, { tool: 'desktop_act', args: { act: 'dialog', window: -1, name: 'accept' } }])
    const batch = await run(...page, 'batch', '--steps', steps)
    assert.deepEqual([batch.code, batch.json.ok, batch.json.dismissedOnExit, batch.json.results.map((r: any) => r.result.dialog?.type ?? r.result.answered?.accepted)], [0, true, undefined, ['confirm', true]])
    assert.equal(await said(), 'confirm false,confirm true')

    // A raw call that raises one has no reply to print: it prints the dialog.
    const raw = await run(...page, 'cdp', '--window', '-1', '--method', 'Runtime.evaluate', '--params', '{"expression":"alert(\'Sailing 9:40 is full\')"}')
    assert.deepEqual([raw.code, raw.json], [0, { dialog: { type: 'alert', message: 'Sailing 9:40 is full' }, dismissedOnExit: [{ window: -1, type: 'alert', message: 'Sailing 9:40 is full' }] }])
    assert.equal(await said(), 'confirm false,confirm true')
  } finally { await chrome.stop() }
})
