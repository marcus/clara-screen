import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { Readable, Writable } from 'node:stream'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { rmSync } from 'node:fs'
import { pointerModel } from '../../core/test/pointer-model.ts'
import { refusalFromHelper, OffHelperPort, ScreenRefusal, VlaBackend, decodeVla, encodeVla } from '../../core/src/index.ts'
import type { BlockerInfo, HelperEvent, HelperPort, HelperReply, HelperState } from '../../core/src/index.ts'
import { COMMAND_OPTIONS, main, toolCall } from '../src/cli.ts'
import { installSkill } from '../src/install-skill.ts'
import { MCP_PROTOCOL_VERSIONS, McpServer, OptionError, TOOLS, callTool, createRuntime, defaultShotsPath, runtimeOptionsFromArgv, serveStdio, toolFailed } from '../src/mcp.ts'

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
  assert.equal((await callTool(rt, 'desktop_lease', { action: 'hold', window: 12 }) as { held: boolean }).held, true)
  const health = await callTool(rt, 'desktop_health') as { backends: Record<string, { available: boolean }>; leases: unknown[] }
  assert.deepEqual([health.backends.ax!.available, health.backends.vla!.available, health.leases.length], [true, false, 1])

  for (const [name, args] of [['desktop_intent', { verb: 'fly', window: 11 }], ['desktop_intent', { verb: 'click', window: 11, target: 'x', strategy: 'magic' }], ['desktop_act', { act: 'smash', window: 11 }], ['desktop_look', {}], ['desktop_cdp', { window: 11 }], ['desktop_nope', {}]] as const) {
    await assert.rejects(callTool(rt, name, args), (e: unknown) => e instanceof ScreenRefusal && e.code === 'bad_request', name)
  }
  rt.session.close()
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
  assert.deepEqual((intent.inputSchema.properties.verb as { enum: string[] }).enum, ['click', 'drag', 'set_field', 'menu', 'scroll_until'])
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
    const child = spawn(process.execPath, [file, ...args], { env: { ...ENV, ...env }, stdio: ['pipe', 'pipe', 'pipe'] })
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

test('with --structured-content off a batch\'s pictures have the room a second copy of its result would have taken', async t => {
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
  if (once.attached === 0) { t.skip('this server attaches no pictures to a batch'); return }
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
  const look = await callTool(rt, 'desktop_look', { window: 11 }) as { shot: string }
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
  const unmet = { ax: { exactName: 'Archive', exists: true }, waitMs: 0 }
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

test('batch accepts the CLI menu path and refuses ambiguous intent names before acting', async () => {
  const helper = new ScriptedHelper()
  const rt = await createRuntime({ helper, policyPath: POLICY })
  const menu = { tool: 'desktop_intent', args: { window: 11, verb: 'menu', path: 'File > Delete', strategy: 'ax' } }
  await assert.rejects(callTool(rt, 'desktop_batch', { steps: [menu, { ...menu, args: { ...menu.args, intent: 'click' } }] }), /conflicting verb/)
  assert.equal(helper.of('act').length, 0)
  helper.tree = () => ({ text: 'e1 AXMenuBarItem "File"\n  e2 AXMenuItem "Delete"', refs: 2 })
  const result = await callTool(rt, 'desktop_batch', { steps: [menu] }) as { ok: boolean }
  assert.equal(result.ok, true)
  assert.deepEqual(helper.of('act').map(f => f.target.ref), ['e1', 'e2'])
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
  assert.match(help.replace(/\s+/g, ' '), /what applies of front, minimized, offscreen, system, display N \(only when the list spans several displays\), panel for "App" and held by "caller"/)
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
  assert.equal(helper.of('windows').filter(w => !w.on_screen_only).length, 2, 'the frame cache was invalidated')
  assert.equal(helper.of('windows').filter(w => w.on_screen_only).length, 1, 'the frame that came back adjusted looked once for what is in the way')
  const [lease] = helper.of('lease_set')
  assert.equal(helper.of('lease_set').length, 1)
  assert.equal(lease!.window, 11)
  assert.equal(helper.of('window_frame')[0]!.lease, lease!.lease)
  assert.equal(helper.of('act').length, 0)
  await rt.session.close()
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
    fallback: 'paste', menu_item: 'Edit > Paste', confirmed: 'return', focus_click: true, raised: true, picked: 'textfield "Departs"',
  }
  const receipt = {
    restoration: 'restored', clipboardChanged: true, methodUsed: 'ax_menu', generation: 4, tookFocus: false, effect: 'changed',
    raised: true, confirmed: 'return', fallback: 'paste', focusClick: true, menuItem: 'Edit > Paste', picked: 'textfield "Departs"',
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
    methodUsed: 'ax', effect: 'unknown', windowTitle: 'Timetable (edited)', incidentalChange: true, raw: { effect: 'changed', settle_passes: 2, repaired: 'twice' },
  })

  // Keys through the menu bar: the items pressed, and the one item a single combination matched.
  said = { method_used: 'ax_menu', menu_item: 'Edit > Undo', matched_menu: 'Edit > Undo' }
  assert.deepEqual(await callTool(rt, 'desktop_act', { window: 11, act: 'keys', keys: ['cmd+z'] }), { methodUsed: 'ax_menu', menuItem: 'Edit > Undo', matchedMenu: 'Edit > Undo' })
  said = { method_used: 'event', menu_item: 'Edit > Copy', menu_items: ['Edit > Copy', null] }
  assert.deepEqual(await callTool(rt, 'desktop_act', { window: 11, act: 'keys', keys: ['cmd+c', 'tab'] }), { methodUsed: 'event', menuItem: 'Edit > Copy', menuItems: ['Edit > Copy', null] })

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
    const whole = { methodUsed: 'ax', effect: 'changed', acted, picked }
    assert.deepEqual(await callTool(rt, 'desktop_act', click), whole, picked)
    assert.deepEqual((await callTool(rt, 'desktop_batch', { steps: [{ tool: 'desktop_act', args: click }] }) as any).results[0].result, whole, picked)
    assert.deepEqual(await brief(click), { methodUsed: 'ax', effect: 'changed', acted, ...(again ? {} : { picked }) }, picked)
  }
  // One key combination names its menu item as menuItem and as matchedMenu: matchedMenu stays. Several do not.
  said = { method_used: 'ax_menu', menu_item: 'Edit > Undo', matched_menu: 'Edit > Undo' }
  assert.deepEqual(await brief({ window: 11, act: 'keys', keys: ['cmd+z'] }), { methodUsed: 'ax_menu', matchedMenu: 'Edit > Undo' })
  said = { method_used: 'ax_menu', menu_item: 'Edit > Undo; Edit > Redo', matched_menu: 'Edit > Undo' }
  assert.deepEqual(await brief({ window: 11, act: 'keys', keys: ['cmd+z'] }), { methodUsed: 'ax_menu', menuItem: 'Edit > Undo; Edit > Redo', matchedMenu: 'Edit > Undo' })
  said = { method_used: 'event', menu_item: 'Edit > Undo', menu_items: ['Edit > Undo', null] }
  assert.deepEqual(await brief({ window: 11, act: 'keys', keys: ['cmd+z', 'tab'] }), { methodUsed: 'event', menuItem: 'Edit > Undo', menuItems: ['Edit > Undo', null] })

  // An element asked to scroll itself into view: whether it is in the window now, also when it is not.
  const scrollTo = { window: 11, act: 'action', name: 'scroll_to', target: 'ref:e3' }
  for (const visible of [true, false]) {
    said = { method_used: 'ax', effect: 'changed', visible }
    assert.deepEqual(await callTool(rt, 'desktop_act', scrollTo), { methodUsed: 'ax', effect: 'changed', visible })
    const batch = await callTool(rt, 'desktop_batch', { compact: true, steps: [{ tool: 'desktop_act', args: scrollTo }] }) as any
    assert.equal(batch.results[0].result.visible, visible)
  }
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
  assert.match((await said(type('Harbour'), { tool: 'desktop_windows', args: { apps: 'Timetable' } })).message, /^steps\[1\]: desktop_windows does not take apps \(did you mean app\?\)\. It takes app, onScreenOnly, lines, systemChrome$/)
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
  assert.equal(await stray('windows', '--apps', 'Timetable'), 'clara-screen: windows does not take --apps (did you mean --app?). It takes --app, --on-screen-only, --lines, --no-system-chrome and the options every command does\nRun clara-screen help for the commands.')
  assert.match(await stray('ax', '--window', '11', '--exact_name', 'Save'), /ax does not take --exact_name \(did you mean --exact-name\?\)\. It takes --window, --query, /)
  assert.match(await stray('ax', '--window', '11', '--exactName', 'Save', '--refresh', '1'), /--exactName \(did you mean --exact-name\?\), --refresh \(did you mean --fresh\?\)/)
  // An aim spelt as its own option is the target.
  assert.match(await stray('act', 'type', '--window', '11', '--text', 'Harbour', '--ref', 'e5'), /act does not take --ref \(did you mean --target\?\)\. It takes --window, --target, --from, --to, /)
  assert.match(await stray('intent', 'click', '--window', '11', '--name', 'Save', '--role', 'button'), /intent does not take --name \(did you mean --target\?\), --role \(did you mean --target\?\)\. It takes /)
  assert.match(await stray('look', '--window', '11', '--ref', 'e5'), /look does not take --ref\. It takes --window, --out, /)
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
