import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createServer } from 'node:net'
import type { AddressInfo, Server, Socket } from 'node:net'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  AxBackend, CapabilityRegistry, CdpBackend, CdpVlaSurface, EventBackend, HelperClient, HelperVlaSurface, OffHelperPort, SocketHelperPort, VlaBackend,
  axBounds, blockerFromError, blockerFromPageText, blockerFromWindow, blockerFromWindows, choiceTarget, countCutTexts, countingSent, listCdpTargets, matchAxNodes, noteSent, pagePoint, parseAxText, refusalFromHelper,
} from '../src/capabilities/index.ts'
import type { CaptureRect, VlaObs, HelperEvent, HelperPort, HelperReply, HelperState, VlaConnector, VlaMessage, VlaRow, WebSocketLike } from '../src/capabilities/index.ts'
import { decodeVla, encodeVla } from '../src/capabilities/index.ts'
import { identifyBrowser, localProbe, machineProbe, nameLookups } from '../src/capabilities/cdp-browser.ts'
import { CONNECTION_LOST, FRONT_RENEW_MS, neverWritten } from '../src/capabilities/helper-port.ts'
import type { BrowserIdentity, BrowserProbe } from '../src/capabilities/cdp-browser.ts'
import { DesktopSession, IntentRouter } from '../src/router/index.ts'
import { AX_CANDIDATES, AX_CHOICE_ROLES, bestAxNodes, exactAxTarget } from '../src/capabilities/ax-backend.ts'
import type { AxUnresolved } from '../src/capabilities/ax-backend.ts'
import { ScreenRefusal, isExpectedRefusal } from '../src/types.ts'
import type { WindowInfo } from '../src/types.ts'
import { matchMenuItems } from '../src/capabilities/ax-backend.ts'
import { readMenuBar } from './menu-bar.ts'
import { browserAnswers, headlessChrome, installedChrome } from './headless-chrome.ts'

const refusal = (code: string) => (error: unknown) => error instanceof ScreenRefusal && error.code === code

// An in-memory helper: answers ops from a handler and remembers what it was asked.
class MemoryHelper implements HelperPort {
  calls: { op: string; fields: Record<string, any> }[] = []
  hello: Record<string, unknown> = { helper_version: '1.0.0', grants: { ax: true, screen: true }, armed: true, locked: false, capabilities: { skylight_post: true } }
  private listeners = new Set<(e: HelperEvent) => void>()
  private handler: (op: string, fields: Record<string, any>) => HelperReply | Promise<HelperReply>
  constructor(handler: (op: string, fields: Record<string, any>) => HelperReply | Promise<HelperReply> = () => ({})) { this.handler = handler }
  async request(op: string, fields: Record<string, unknown> = {}): Promise<HelperReply> {
    this.calls.push({ op, fields })
    return op === 'hello' ? this.hello : this.handler(op, fields)
  }
  state(): HelperState { return { connected: true, socket: 'memory', hello: this.hello } }
  onEvent(listener: (e: HelperEvent) => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  of(op: string): Record<string, any>[] { return this.calls.filter(c => c.op === op).map(c => c.fields) }
}

const mail: WindowInfo = { window: 11, frame: { x: 0, y: 0, width: 800, height: 600 }, bundle: 'com.apple.Mail', app: 'Mail', title: 'Inbox', onScreen: true }

// Blockers

test('known system prompts are blockers by bundle id, and ordinary windows are not', () => {
  assert.equal(blockerFromWindow(mail), undefined)
  const auth = blockerFromWindow({ window: 3, bundle: 'com.apple.SecurityAgent', app: 'SecurityAgent', title: 'Installer wants to make changes' })
  assert.deepEqual(auth, { kind: 'auth_sheet', message: 'an authentication prompt is waiting for a password or Touch ID (SecurityAgent)', surface: 'local-macos', detectedBy: 'window_list', window: 3, app: 'SecurityAgent', bundle: 'com.apple.SecurityAgent', title: 'Installer wants to make changes' })
  assert.equal(blockerFromWindow({ bundle: 'com.apple.UserNotificationCenter' })?.kind, 'tcc_modal')
  // Gatekeeper's prompts are CoreServicesUIAgent's, under the id its Info.plist reports. Ids nothing reports match nothing.
  assert.equal(blockerFromWindow({ bundle: 'com.apple.coreservices.uiagent' })?.kind, 'verification_gate')
  for (const unused of ['com.apple.CoreServicesUIAgent', 'com.apple.gatekeeper', 'com.apple.coreautha', 'com.apple.tccd']) assert.equal(blockerFromWindow({ bundle: unused }), undefined, unused)
  assert.equal(blockerFromWindow({ bundle: 'com.apple.loginwindow' }, 'tart-vm')?.surface, 'tart-vm')
  // A title that merely sounds like a prompt decides nothing.
  assert.equal(blockerFromWindow({ bundle: 'com.apple.Notes', title: 'Enter your password' }), undefined)
})

test('the lock screen wins, and off-screen windows are ignored', () => {
  const windows: WindowInfo[] = [
    mail,
    { window: 2, frame: mail.frame, bundle: 'com.apple.SecurityAgent', app: 'SecurityAgent', onScreen: true },
    { window: 3, frame: mail.frame, bundle: 'com.apple.loginwindow', app: 'loginwindow', onScreen: true },
  ]
  assert.equal(blockerFromWindows(windows)?.kind, 'locked')
  assert.equal(blockerFromWindows(windows.slice(0, 2))?.kind, 'auth_sheet')
  assert.equal(blockerFromWindows([mail, { ...windows[1]!, onScreen: false }]), undefined)
  assert.equal(blockerFromWindows([]), undefined)
})

test('a refusal and a page can carry a blocker', () => {
  assert.equal(blockerFromError(new ScreenRefusal('locked', 'the screen is locked or asleep'))?.kind, 'locked')
  assert.equal(blockerFromError(new ScreenRefusal('unavailable', 'no effect', { detail: { blockedBy: { window: 9, bundle: 'com.apple.SecurityAgent', app: 'SecurityAgent' } } }))?.kind, 'auth_sheet')
  assert.equal(blockerFromError(new ScreenRefusal('unavailable', 'no effect', { detail: { blockedBy: { window: 9, bundle: 'com.apple.Mail', title: 'Save' } } })), undefined)
  assert.equal(blockerFromError(new Error('boom')), undefined)
  assert.equal(blockerFromPageText('Just a moment...', 'Verify you are human by completing the action below.')?.kind, 'verification_gate')
  assert.equal(blockerFromPageText('Inbox', 'Three new messages'), undefined)
})

// Helper socket

async function socketHelper(handle: (message: any, socket: Socket) => unknown | Promise<unknown>): Promise<{ path: string; server: Server; sockets: Set<Socket>; close(): Promise<void> }> {
  const path = join(tmpdir(), `cs-test-${process.pid}-${Math.random().toString(36).slice(2, 8)}.sock`)
  const sockets = new Set<Socket>()
  const server = createServer(socket => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => {})
    let buffer = ''
    socket.setEncoding('utf8')
    socket.on('data', chunk => {
      buffer += chunk
      for (let nl = buffer.indexOf('\n'); nl >= 0; nl = buffer.indexOf('\n')) {
        const message = JSON.parse(buffer.slice(0, nl)); buffer = buffer.slice(nl + 1)
        void Promise.resolve(handle(message, socket)).then(reply => { if (reply !== undefined) socket.write(JSON.stringify({ id: message.id, ...(reply as object) }) + '\n') })
      }
    })
  })
  await new Promise<void>(r => server.listen(path, r))
  return { path, server, sockets, close: () => new Promise(r => { for (const s of sockets) s.destroy(); server.close(() => r()) }) }
}

test('the socket port says hello, answers out of order by id, and turns refusals into ScreenRefusal', async () => {
  const seen: any[] = []
  const helper = await socketHelper(async message => {
    seen.push(message)
    if (message.op === 'hello') return { ok: true, helper_version: '1.0.0', build_version: '170f84a', protocol: 1, grants: { ax: true, screen: false }, locked: false }
    if (message.op === 'slow') { await new Promise(r => setTimeout(r, 40)); return { ok: true, which: 'slow' } }
    if (message.op === 'fast') return { ok: true, which: 'fast' }
    if (message.op === 'act') return { ok: false, error: 'needs_foreground', detail: 'the window is covered', retryable: true, blocked_by: { window: 7, title: 'Save', app: 'Mail' } }
    if (message.op === 'weird') return { ok: false, error: 'failed', detail: 'no effect', reason: 'secure_field' }
    return { ok: false, error: 'bad_request', detail: `unknown op "${message.op}"` }
  })
  const port = new SocketHelperPort({ path: helper.path })
  try {
    assert.equal(port.state().connected, false)
    const order: string[] = []
    const [slow, fast] = await Promise.all([port.request('slow').then(r => { order.push('slow'); return r }), port.request('fast').then(r => { order.push('fast'); return r })])
    assert.deepEqual(order, ['fast', 'slow'])
    assert.equal(slow.which, 'slow')
    assert.equal(fast.which, 'fast')
    assert.deepEqual(seen[0], { version: 1, id: 1, op: 'hello' })
    assert.equal(port.state().hello?.helper_version, '1.0.0')
    assert.equal(port.state().buildVersion, '170f84a')
    assert.equal((await new HelperClient(port).hello()).buildVersion, '170f84a')

    await assert.rejects(port.request('act', { act: 'drag' }), (e: unknown) => {
      const r = e as ScreenRefusal
      return refusal('needs_foreground')(e) && r.message === 'the window is covered' && r.retryable === true && (r.detail?.blockedBy as { window: number }).window === 7
    })
    // The helper's own `failed` has no core code: it arrives as unavailable, keeps its name and says its reason first.
    await assert.rejects(port.request('weird'), (e: unknown) => refusal('unavailable')(e) && (e as ScreenRefusal).detail?.helperCode === 'failed' && (e as ScreenRefusal).detail?.reason === 'secure_field'
      && (e as ScreenRefusal).message === 'secure_field: no effect')
    await assert.rejects(port.request('nope'), refusal('bad_request'))
  } finally { port.close(); await helper.close() }
})

test('pushed events reach listeners and keep the hello current', async () => {
  const helper = await socketHelper(message => message.op === 'hello' ? { ok: true, grants: { ax: true, screen: true }, locked: false } : { ok: true })
  const port = new SocketHelperPort({ path: helper.path })
  try {
    const events: HelperEvent[] = []
    const off = port.onEvent(e => events.push(e))
    assert.equal(await port.connect(), true)
    const [socket] = helper.sockets
    socket!.write(JSON.stringify({ event: 'user_input', kind: 'key' }) + '\n' + JSON.stringify({ event: 'locked' }) + '\n' + JSON.stringify({ event: 'grants', ax: false, screen: true }) + '\n')
    await port.request('ping')
    assert.deepEqual(events.map(e => e.event), ['user_input', 'locked', 'grants'])
    assert.equal(port.state().hello?.locked, true)
    assert.deepEqual(port.state().hello?.grants, { ax: false, screen: true })
    off()
    socket!.write(JSON.stringify({ event: 'unlocked' }) + '\n')
    await port.request('ping')
    assert.equal(events.length, 3)
    assert.equal(port.state().hello?.locked, false)
    // A stop and a re-arm after the hello: the event backends ask the hello whether input can go at all.
    const backend = new EventBackend(new HelperClient(port))
    socket!.write(JSON.stringify({ event: 'grants', ax: true, screen: true }) + '\n' + JSON.stringify({ event: 'stop_key', reason: 'key' }) + '\n')
    await port.request('ping')
    assert.equal(port.state().hello?.armed, false)
    assert.deepEqual([(await backend.health()).available, (await backend.health()).reason], [false, 'stopped'])
    socket!.write(JSON.stringify({ event: 'armed', armed: true }) + '\n')
    await port.request('ping')
    assert.equal(port.state().hello?.armed, true)
    assert.equal((await backend.health()).available, true)
  } finally { port.close(); await helper.close() }
})

test('a port tells its listeners when the connection it had to the helper is lost: not when there never was one, and not when it was closed', async () => {
  const none = new SocketHelperPort({ path: join(tmpdir(), `cs-none-${process.pid}.sock`), connectTimeoutMs: 300 })
  const never: string[] = []
  none.onEvent(e => never.push(e.event))
  assert.equal(await none.connect(), false)
  assert.deepEqual(never, [], 'nothing was held on a connection that never was')

  const helper = await socketHelper((message, socket) => {
    if (message.op === 'hello') return { ok: true }
    if (message.op === 'drop') { socket.destroy(); return undefined }
    return { ok: true }
  })
  const port = new SocketHelperPort({ path: helper.path })
  const events: string[] = []
  port.onEvent(e => events.push(e.event))
  try {
    assert.equal(await port.connect(), true)
    assert.deepEqual(events, [])
    // The helper ends the connection (it was quit, or started again). What it held for this client went with it.
    await assert.rejects(port.request('drop'), refusal('unavailable'))
    assert.deepEqual(events, [CONNECTION_LOST])
    // The next request connects again, which is no news, and a second loss is.
    await port.request('ping')
    assert.deepEqual(events, [CONNECTION_LOST])
    await assert.rejects(port.request('drop'), refusal('unavailable'))
    assert.deepEqual(events, [CONNECTION_LOST, CONNECTION_LOST])
    // A port its owner closes has lost nothing.
    await port.request('ping')
    port.close()
    await new Promise(r => setTimeout(r, 30))
    assert.deepEqual(events, [CONNECTION_LOST, CONNECTION_LOST])
  } finally { port.close(); await helper.close() }
})

test('a missing helper is unavailable at once, a silent one times out, and a dropped one fails what was in flight', async () => {
  const none = new SocketHelperPort({ path: join(tmpdir(), `cs-none-${process.pid}.sock`), connectTimeoutMs: 300 })
  await assert.rejects(none.request('windows'), (e: unknown) => refusal('unavailable')(e) && (e as ScreenRefusal).retryable === true)
  assert.equal(none.state().connected, false)
  assert.ok(none.state().error)

  const helper = await socketHelper((message, socket) => {
    if (message.op === 'hello') return { ok: true }
    if (message.op === 'drop') { socket.destroy(); return undefined }
    return undefined
  })
  const port = new SocketHelperPort({ path: helper.path })
  try {
    await assert.rejects(port.request('silent', {}, 40), refusal('timeout'))
    await assert.rejects(port.request('drop'), refusal('unavailable'))
    assert.equal(port.state().connected, false)
    // The next call reconnects on its own.
    await assert.rejects(port.request('silent', {}, 40), refusal('timeout'))
    assert.equal(port.state().connected, true)
  } finally { port.close(); await helper.close() }

  const off = new OffHelperPort()
  await assert.rejects(off.request(), refusal('unavailable'))
  assert.equal(off.state().connected, false)
  assert.equal(refusalFromHelper({ error: 'locked', detail: 'the screen is locked or asleep' }).code, 'locked')
  // `unavailable` alone reads as an outage, so the reason of a helper `failed` leads its sentence and its detail.
  const stuck = refusalFromHelper({ error: 'failed', detail: 'the checkBox refused the value and has no press; nothing was done. Click it instead', retryable: false, reason: 'unsupported_action' })
  assert.deepEqual([stuck.code, stuck.message, stuck.retryable, Object.keys(stuck.detail!)[0], stuck.detail?.helperCode],
    ['unavailable', 'unsupported_action: the checkBox refused the value and has no press; nothing was done. Click it instead', false, 'reason', 'failed'])
  assert.match(JSON.stringify({ error: stuck.toJSON() }), /^\{"error":\{"code":"unavailable","message":"unsupported_action: .*"retryable":false,"detail":\{"reason":"unsupported_action","helper":true/)
  // A sentence that already has the reason's words says them once, and the reason still leads the detail. The words
  // of a reason are its own with spaces: `not_settable` is said by "is not settable".
  const said = 'the element refused the value (AXValue is not settable); nothing was written. Where it takes typing, send the value with method event, which selects what the field holds and types over it; a type would add to it'
  const readOnly = refusalFromHelper({ error: 'failed', detail: said, retryable: false, reason: 'not_settable' })
  assert.deepEqual([readOnly.code, readOnly.message, readOnly.retryable, Object.keys(readOnly.detail!)[0], readOnly.detail?.reason], ['unavailable', said, false, 'reason', 'not_settable'])
  const greyed = refusalFromHelper({ error: 'failed', detail: 'e3 (button "OK") is disabled; nothing was done', retryable: false, reason: 'disabled' })
  assert.deepEqual([greyed.code, greyed.message, Object.keys(greyed.detail!)[0], greyed.detail?.reason], ['unavailable', 'e3 (button "OK") is disabled; nothing was done', 'reason', 'disabled'])
  // A code that says what happened keeps the helper's sentence, and so does a failure that gave no reason.
  const dimmed = refusalFromHelper({ error: 'needs_foreground', detail: 'Menu item File > Print is disabled.', reason: 'disabled' })
  assert.deepEqual([dimmed.code, dimmed.message, Object.keys(dimmed.detail!)[0]], ['needs_foreground', 'Menu item File > Print is disabled.', 'reason'])
  const plain = refusalFromHelper({ error: 'failed', detail: 'the field did not accept the text; nothing was submitted' })
  assert.deepEqual([plain.code, plain.message, Object.keys(plain.detail!)], ['unavailable', 'the field did not accept the text; nothing was submitted', ['helper', 'helperCode']])
  // A reason whose words the sentence has in another order still leads it.
  const unfocused = refusalFromHelper({ error: 'failed', detail: 'the element refused focus; nothing was pressed or typed. Click it instead', retryable: false, reason: 'focus_refused' })
  assert.deepEqual([unfocused.message, unfocused.retryable, unfocused.detail?.reason],
    ['focus_refused: the element refused focus; nothing was pressed or typed. Click it instead', false, 'focus_refused'])
  const noWin = refusalFromHelper({ error: 'no_window', detail: 'no ax', window: 42, frame: { x: 10, y: 20, width: 300, height: 200 }, app: 'Audacity', title: 'Export', fallback: 'look', system_chrome: false })
  assert.deepEqual([noWin.code, noWin.detail?.window, noWin.detail?.frame, noWin.detail?.app, noWin.detail?.title, noWin.detail?.fallback, noWin.detail?.systemChrome],
    ['no_window', 42, { x: 10, y: 20, width: 300, height: 200 }, 'Audacity', 'Export', 'look', false])
  // A window lease another client holds: who, and when its hold lapses unless it is renewed.
  const held = refusalFromHelper({ error: 'not_leased', detail: 'window 42 is held by "Ana" through another client. The hold lapses in 42 s unless it is renewed', retryable: true, held_by: 'ana', held_by_name: 'Ana', expires_in_ms: 42_000 })
  assert.deepEqual([held.code, held.retryable, held.detail?.holderId, held.detail?.holder, held.detail?.expiresInMs], ['not_leased', true, 'ana', 'Ana', 42_000])
  const partial = refusalFromHelper({ error: 'failed', retryable: false, reason: 'focus_changed', combos_sent: 2 })
  assert.deepEqual([partial.retryable, partial.detail?.reason, partial.detail?.combosSent], [false, 'focus_changed', 2])
  // How much of a typed text arrived reaches the caller as lengths, and so does a click that went out to focus the field.
  const short = refusalFromHelper({ error: 'failed', retryable: false, reason: 'value_mismatch', detail: 'the field changed', expected_length: 15, actual_length: 9, typed_length: 12, typed_chars: 12 })
  assert.deepEqual([short.detail?.reason, short.detail?.expectedLength, short.detail?.actualLength, short.detail?.typedLength, short.detail?.typedChars], ['value_mismatch', 15, 9, 12, 12])
  // A click is input: once it went, the refusal is not retryable and says so. With nothing sent it is.
  const notHere = refusalFromHelper({ error: 'needs_foreground', retryable: false, reason: 'focus_elsewhere', focus_click: true })
  assert.deepEqual([notHere.code, notHere.retryable, notHere.detail?.reason, notHere.detail?.focusClick], ['needs_foreground', false, 'focus_elsewhere', true])
  const untouched = refusalFromHelper({ error: 'needs_foreground', retryable: true, reason: 'focus_elsewhere' })
  assert.deepEqual([untouched.retryable, untouched.detail?.reason, 'focusClick' in untouched.detail!], [true, 'focus_elsewhere', false])
  // An app that did not answer where its keyboard focus is: before any key, and midway with the count that had gone.
  const silent = refusalFromHelper({ error: 'failed', retryable: true, reason: 'focus_unknown' })
  assert.deepEqual([silent.code, silent.retryable, silent.detail?.helperCode, silent.detail?.reason], ['unavailable', true, 'failed', 'focus_unknown'])
  const midway = refusalFromHelper({ error: 'failed', retryable: false, reason: 'focus_unknown', typed_chars: 16 })
  assert.deepEqual([midway.retryable, midway.detail?.reason, midway.detail?.typedChars], [false, 'focus_unknown', 16])
  // A click went and the app then did not answer: input whose effect is not known, with the click named.
  const afterClick = refusalFromHelper({ error: 'failed', retryable: false, reason: 'delivery_unknown', focus_click: true })
  assert.deepEqual([afterClick.code, afterClick.retryable, afterClick.detail?.reason, afterClick.detail?.focusClick, 'typedChars' in afterClick.detail!], ['unavailable', false, 'delivery_unknown', true, false])
  // A field's own selection that was written before the refusal has no count, so it has a mark of its own.
  const selected = refusalFromHelper({ error: 'failed', retryable: false, reason: 'selection_unconfirmed', input_sent: true, selection_written: true })
  assert.deepEqual([selected.sent, selected.detail?.reason, selected.detail?.selectionWritten, 'combosSent' in selected.detail!], [true, 'selection_unconfirmed', true, false])
  assert.equal('selectionWritten' in refusalFromHelper({ error: 'failed', reason: 'selection_unconfirmed', selection_written: 'yes' }).detail!, false, 'only true is the mark')
  // A field that would not take the keyboard: nothing was sent, and the reason says the same call will not work.
  const refusedFocus = refusalFromHelper({ error: 'failed', retryable: false, reason: 'focus_refused' })
  assert.deepEqual([refusedFocus.code, refusedFocus.retryable, refusedFocus.detail?.reason, 'focusClick' in refusedFocus.detail!], ['unavailable', false, 'focus_refused', false])
  const wrongKind = refusalFromHelper({ error: 'failed', expected_length: 'Window seat', actual_length: null, focus_click: 'yes' })
  assert.deepEqual([wrongKind.detail?.expectedLength, wrongKind.detail?.actualLength, wrongKind.detail?.focusClick], [undefined, undefined, undefined], 'only a number is a length, so text cannot ride in its place')
  const badKey = refusalFromHelper({ error: 'bad_request', detail: 'unknown key', reason: 'unknown_key', index: 1, count: 2, sent: 0, grammar: 'cmd+a' })
  assert.deepEqual([badKey.code, badKey.detail?.reason, badKey.detail?.index, badKey.detail?.count, badKey.detail?.sent, badKey.detail?.grammar],
    ['bad_request', 'unknown_key', 1, 2, 0, 'cmd+a'])
  // A choose that found no such option: what is on offer, what was opened, and whether the keyboard is back.
  const miss = refusalFromHelper({ error: 'failed', retryable: false, detail: 'no option matches "Lower"', reason: 'option_not_found', options: ['Main deck', 'Upper deck', 7],
    opened: 'ax_press', closed: false, took_focus: true, focus_restored: false, value_after: 'Car deck' })
  assert.deepEqual([miss.code, miss.detail?.reason, miss.detail?.options, miss.detail?.opened, miss.detail?.closed, miss.detail?.tookFocus, miss.detail?.focusRestored, miss.detail?.valueAfter],
    ['unavailable', 'option_not_found', ['Main deck', 'Upper deck'], 'ax_press', false, true, false, 'Car deck'])
  assert.equal('options' in refusalFromHelper({ error: 'failed', options: 'Main deck' }).detail!, false, 'a list or nothing')
  // A text that fits several options, or part of one: the candidates, how many there are, where they are when
  // they read the same, and how many entries of the list could be read.
  const several = refusalFromHelper({ error: 'failed', retryable: false, detail: '2 options read "Main deck"', reason: 'option_ambiguous', matches: 2, candidates: ['Main deck', 'Main deck', 7], positions: [1, 3, 'x'] })
  assert.deepEqual([several.detail?.reason, several.detail?.matches, several.detail?.candidates, several.detail?.positions], ['option_ambiguous', 2, ['Main deck', 'Main deck'], [1, 3]])
  const partly = refusalFromHelper({ error: 'failed', retryable: false, detail: 'the list was not read in full', reason: 'options_unread', options: ['Main deck'], read: 1000 })
  assert.deepEqual([partly.code, partly.retryable, partly.detail?.reason, partly.detail?.read, partly.detail?.options], ['unavailable', false, 'options_unread', 1000, ['Main deck']])
  assert.deepEqual(['candidates' in refusalFromHelper({ error: 'failed', candidates: 'Main deck' }).detail!, 'read' in refusalFromHelper({ error: 'failed', read: 'all' }).detail!], [false, false])
  // A choose aimed at what holds no options: the role that was found.
  const notOne = refusalFromHelper({ error: 'bad_request', retryable: false, detail: 'e3 is a button "Save"; nothing was sent', reason: 'not_a_dropdown', role: 'AXButton' })
  assert.deepEqual([notOne.code, notOne.retryable, notOne.detail?.reason, notOne.detail?.role], ['bad_request', false, 'not_a_dropdown', 'AXButton'])
})

test('an act that left its app in front says why beside the false, and a front that was handed back has no reason to give', async () => {
  const why = 'the user clicked or pressed Return or Enter just before the app came forward, so it was left in front'
  let reply: Record<string, unknown> = { method_used: 'ax', effect: 'changed', took_focus: true, focus_restored: false, focus_note: why }
  const client = new HelperClient(new MemoryHelper(op => op === 'act' ? reply : {}))
  const press = () => client.act({ act: 'press', window: 11, target: { ref: 'e5' } })
  const left = await press()
  assert.deepEqual([left.tookFocus, left.focusRestored, left.focusNote], [true, false, why])
  reply = { method_used: 'ax', effect: 'changed', took_focus: true, focus_restored: true, focus_note: 'not passed on' }
  assert.equal('focusNote' in await press(), false)
})

test('an act that failed with its app in front says so on its refusal, with the reason beside a false', () => {
  const why = 'the user clicked elsewhere, pressed a shortcut or swiped since the act began, so the app in front was left there'
  const left = refusalFromHelper({ error: 'timeout', detail: 'press did not return within 2 s', retryable: false, reason: 'delivery_unknown', took_focus: true, focus_restored: false, focus_note: why })
  assert.deepEqual([left.code, left.detail?.tookFocus, left.detail?.focusRestored, left.detail?.focusNote], ['timeout', true, false, why])
  const back = refusalFromHelper({ error: 'timeout', retryable: false, reason: 'delivery_unknown', took_focus: true, focus_restored: true, focus_note: 'not passed on' }).detail!
  assert.deepEqual([back.tookFocus, back.focusRestored, 'focusNote' in back], [true, true, false])
  assert.equal('focusNote' in refusalFromHelper({ error: 'failed', took_focus: true, focus_restored: false, focus_note: 7 }).detail!, false, 'only the helper\'s words')
})

test('what a type did to get the keyboard onto its field is on the result itself, not only in raw', async () => {
  let reply: Record<string, unknown> = { method_used: 'event', effect: 'changed', focus_click: true, focus_confirmed: false, caret_at_end: true }
  const client = new HelperClient(new MemoryHelper(op => op === 'act' ? reply : {}))
  const type = () => client.act({ act: 'type', window: 11, text: 'Hello', target: { ref: 'e5' } })
  const clicked = await type()
  assert.deepEqual([clicked.focusClick, clicked.focusConfirmed, clicked.caretAtEnd], [true, false, true])
  reply = { method_used: 'event', effect: 'changed', focus_click: true, caret_at_end: false }
  const midText = await type()
  assert.deepEqual([midText.focusClick, 'focusConfirmed' in midText, midText.caretAtEnd], [true, false, false], 'a caret that could not be moved is said, not left out')
  // A field the app named and nothing was done to: none of the three is there, so a plain type costs no bytes.
  reply = { method_used: 'event', effect: 'changed' }
  const plain = await type()
  assert.deepEqual(['focusClick' in plain, 'focusConfirmed' in plain, 'caretAtEnd' in plain], [false, false, false])
  // Only the helper's own booleans are taken.
  reply = { method_used: 'event', focus_click: 'yes', focus_confirmed: true, caret_at_end: 'end' }
  const odd = await type()
  assert.deepEqual(['focusClick' in odd, 'focusConfirmed' in odd, 'caretAtEnd' in odd], [false, false, false])
})

test('a lost reply to an op that puts input on the desktop is not retryable and says to read the window again; a read still is', async () => {
  // Each op by the words a caller knows it by, not its name on the wire, and what to read to see what it did.
  const input: Record<string, string> = {
    act: 'Clara Screen did not answer the act within 0 s. The act may still be running (releasing its lease stops it) or may have taken effect: read the window again before sending it again',
    pointer_step: 'Clara Screen did not answer the pointer action within 0 s. The pointer action may still be running (releasing its lease stops it) or may have taken effect: read the window again before sending it again',
    window_frame: 'Clara Screen did not answer the window move or resize within 0 s. The window move or resize may still be running (releasing its lease stops it) or may have taken effect: list the windows again before sending it again',
    window_manage: 'Clara Screen did not answer the window action within 0 s. The window action may still be running (releasing its lease stops it) or may have taken effect: list the windows again before sending it again',
  }
  const reads = ['windows', 'window_info', 'ax_tree', 'describe', 'capture', 'stream_frame', 'lease_set', 'lease_clear', 'pointer_release', 'watch_launch']
  const shape = (e: unknown) => { const r = e as ScreenRefusal; return [r.code, r.retryable, r.detail?.reason, r.detail?.op] }
  const seen: string[] = []
  const helper = await socketHelper((message, socket) => {
    seen.push(message.op)
    if (message.op === 'hello') return { ok: true }
    if (message.drop) socket.destroy()
    return undefined
  })
  const port = new SocketHelperPort({ path: helper.path })
  try {
    // No answer in time. The helper may have typed the text before it went quiet, so sending it again could type it twice.
    // It is still there, so it may also be typing yet: the message says so, and what stops it.
    for (const [op, message] of Object.entries(input)) {
      const lost = await port.request(op, { window: 7 }, 40).then(() => undefined, e => e as ScreenRefusal)
      assert.deepEqual(shape(lost), ['timeout', false, 'delivery_unknown', op])
      assert.equal(lost!.message, message)
    }
    for (const op of reads) assert.deepEqual(shape(await port.request(op, { window: 7 }, 40).catch(e => e)), ['timeout', true, undefined, undefined], op)
    assert.equal((await port.request('ax_tree', { window: 7 }, 40).catch(e => e) as ScreenRefusal).message, 'Clara Screen did not answer ax_tree within 0 s')
    // A clipboard copy sends Command+C to a window and a write replaces what was copied, so neither is asked twice. A read changes nothing.
    for (const action of ['copy', 'write']) {
      const lost = await port.request('clipboard', { action, window: 7 }, 40).then(() => undefined, e => e as ScreenRefusal)
      assert.deepEqual(shape(lost), ['timeout', false, 'delivery_unknown', 'clipboard'], action)
      assert.equal(lost!.message, 'Clara Screen did not answer the clipboard request within 0 s. The clipboard request may still be running or may have taken effect: read the clipboard before sending it again')
    }
    assert.deepEqual(shape(await port.request('clipboard', { action: 'read' }, 40).catch(e => e)), ['timeout', true, undefined, undefined])
    // A page may be open in a browser window nobody has recorded: asked twice, two windows open. No lease stops it.
    // Asking what a browser is sends the browser nothing.
    const page = await port.request('open_url', { bundle: 'com.example.browser', url: 'https://example.com/' }, 40).then(() => undefined, e => e as ScreenRefusal)
    assert.deepEqual(shape(page), ['timeout', false, 'delivery_unknown', 'open_url'])
    assert.equal(page!.message, 'Clara Screen did not answer the request for a page within 0 s. The request for a page may still be running or may have taken effect: list the windows again before sending it again')
    assert.deepEqual(shape(await port.request('browser_info', { bundle: 'com.example.browser' }, 40).catch(e => e)), ['timeout', true, undefined, undefined])

    // The connection dropped with both in flight: each is told its own truth.
    const [act, tree, dropped] = await Promise.all([port.request('act', { act: 'type', text: 'Harbour' }), port.request('ax_tree', { window: 7 }), port.request('window_frame', { drop: true })].map(p => p.catch(e => e)))
    assert.deepEqual([shape(act), shape(tree), shape(dropped)], [['unavailable', false, 'delivery_unknown', 'act'], ['unavailable', true, undefined, undefined], ['unavailable', false, 'delivery_unknown', 'window_frame']])
    // A helper that went cannot still be running the act, so that part is left out.
    assert.equal((act as ScreenRefusal).message, 'Clara Screen went away: closed. The act may have taken effect: read the window again before sending it again')
    assert.equal((dropped as ScreenRefusal).message, 'Clara Screen went away: closed. The window move or resize may have taken effect: list the windows again before sending it again')
    assert.equal(seen.filter(op => op === 'act').length, 2, 'the port sent neither act a second time')
    // Each of the three was written, the read too: a reply that was lost is not a request the port never wrote.
    assert.deepEqual([act, tree, dropped].map(e => neverWritten(e)), [false, false, false])

    // Closing the port with an act in flight says the same.
    const pending = port.request('act', { act: 'press' }).catch(e => e)
    await new Promise(r => setTimeout(r, 20))
    port.close()
    assert.deepEqual(shape(await pending), ['unavailable', false, 'delivery_unknown', 'act'])
  } finally { port.close(); await helper.close() }

  // A helper that was never reached was never sent the act: that is still safe to try again.
  const none = new SocketHelperPort({ path: join(tmpdir(), `cs-none-${process.pid}.sock`), connectTimeoutMs: 300 })
  const unreached = await none.request('act', { act: 'type', text: 'Harbour' }).catch(e => e) as ScreenRefusal
  assert.deepEqual(shape(unreached), ['unavailable', true, 'not_sent', undefined])
  assert.match(unreached.message, /^Clara Screen is not running \(/)
  assert.equal(neverWritten(unreached), true)
  // And so is a refusal the helper itself sent: it says what happened. That is an answer, not a request left unwritten.
  assert.equal(refusalFromHelper({ error: 'needs_foreground', detail: 'the window is covered', retryable: true }).retryable, true)
  assert.equal(neverWritten(refusalFromHelper({ error: 'failed', detail: 'the window is still covered; nothing was sent', retryable: true })), false)
})

test('an act the socket refused to write was never sent, so it stays retryable', async () => {
  const shape = (e: unknown) => { const r = e as ScreenRefusal; return [r.code, r.retryable, r.detail] }
  const seen: string[] = []
  const helper = await socketHelper((message, socket) => {
    seen.push(message.op)
    if (message.op === 'hello') return { ok: true }
    // The helper answers one request and exits: a crash, a quit, an update. The client has not seen the connection close.
    if (message.op === 'windows') { socket.write(JSON.stringify({ id: message.id, ok: true, windows: [] }) + '\n', () => socket.destroy()); return undefined }
    return { ok: true }
  })
  const port = new SocketHelperPort({ path: helper.path })
  try {
    await port.request('windows')
    // The next request is written into the dead connection. The write fails under the client, so nothing was sent.
    const never = await port.request('act', { act: 'type', window: 11, text: 'Harbour Island' }).catch(e => e)
    assert.deepEqual(shape(never), ['unavailable', true, { reason: 'not_sent' }])
    assert.match((never as ScreenRefusal).message, /^Clara Screen went away before the act was sent \(E[A-Z]+\)$/)
    assert.deepEqual(seen, ['hello', 'windows'], 'no helper was sent the act')
    // A read says the same under its own name, and the port connects again for the next call.
    assert.equal(await port.connect(), true)
    await port.request('windows')
    const read = await port.request('ax_tree', { window: 11 }).catch(e => e)
    assert.deepEqual(shape(read), ['unavailable', true, { reason: 'not_sent' }])
    assert.match((read as ScreenRefusal).message, /^Clara Screen went away before ax_tree was sent \(E[A-Z]+\)$/)

    // A port that was closed refuses the write before it starts: that act was not sent either.
    assert.equal(await port.connect(), true)
    port.close()
    const closed = await port.request('act', { act: 'press', window: 11 }).catch(e => e)
    assert.deepEqual(shape(closed), ['unavailable', true, { reason: 'not_sent' }])
    assert.match((closed as ScreenRefusal).message, /^Clara Screen went away before the act was sent \(ERR_STREAM_DESTROYED\)$/)
    assert.deepEqual(seen.filter(op => op === 'act'), [])
    // The port says which of its refusals these are: the router asks before it reads a postcondition.
    assert.deepEqual([never, read, closed].map(e => neverWritten(e)), [true, true, true])
    // The third place it says so is a request made with no socket at all. Nothing in the port's own flow gets there,
    // so its private send is called as it is.
    const bare = new SocketHelperPort({ path: helper.path }) as unknown as { send(op: string, fields: Record<string, unknown>, timeoutMs: number): Promise<unknown> }
    const unconnected = await bare.send('act', { act: 'press', window: 11 }, 50).catch(e => e) as ScreenRefusal
    assert.deepEqual([shape(unconnected), unconnected.message, neverWritten(unconnected)], [['unavailable', true, { reason: 'not_sent' }], 'Clara Screen is not connected', true])
    // The reason says it, not the words: one of the sentences without it is not taken for a request left unwritten,
    // and a refusal the helper sent is an answer whatever reason it names.
    assert.equal(neverWritten(new ScreenRefusal('unavailable', 'Clara Screen is not connected', { retryable: true })), false)
    assert.equal(neverWritten(refusalFromHelper({ error: 'failed', detail: 'nothing was sent', retryable: true, reason: 'not_sent' })), false)
  } finally { port.close(); await helper.close() }
})

test('an act queued behind another write is not called unsent: the helper may have taken it whole', async () => {
  const seen: string[] = []
  const helper = await socketHelper((message, socket) => {
    seen.push(message.op)
    // The helper takes the act and goes before it has read what was written after it.
    if (message.op === 'act') { socket.destroy(); return undefined }
    return { ok: true }
  })
  const port = new SocketHelperPort({ path: helper.path })
  try {
    await port.request('windows')
    // The helper stalls, so the next line waits in the socket and the two after it wait behind that one.
    for (const socket of helper.sockets) socket.pause()
    const first = port.request('windows', { pad: 'x'.repeat(1024 * 1024) }).catch(e => e)
    const act = port.request('act', { act: 'type', window: 11, text: 'Harbour Island' }).catch(e => e)
    const last = port.request('windows', { pad: 'x'.repeat(8 * 1024 * 1024) }).catch(e => e)
    setTimeout(() => { for (const socket of helper.sockets) socket.resume() }, 30)
    // The act and the line after it went out in one write, which failed on the second line. The error reached the
    // act's callback too, and the helper had the act: calling it unsent would have it typed twice.
    const lost = await act as ScreenRefusal
    assert.deepEqual([lost.code, lost.retryable, lost.detail], ['unavailable', false, { reason: 'delivery_unknown', op: 'act' }])
    assert.match(lost.message, /^Clara Screen went away: E[A-Z]+\. The act may have taken effect: read the window again before sending it again$/)
    assert.equal(seen.filter(op => op === 'act').length, 1, 'the helper took the act')
    await Promise.all([first, last])
  } finally { port.close(); await helper.close() }
})

test('an act whose reply is lost ends an intent: no other route sends the input again', async () => {
  const seen: { op: string; method?: string }[] = []
  const window = { window: 11, pid: 1, bundle: 'com.example.timetable', app: 'Timetable', title: 'Sailings', frame: { x: 0, y: 0, width: 800, height: 600 }, onscreen: true }
  const helper = await socketHelper((message, socket) => {
    seen.push({ op: message.op, ...(message.method ? { method: message.method } : {}) })
    switch (message.op) {
      case 'hello': return { ok: true, grants: { ax: true, screen: true }, armed: true, locked: false, capabilities: { skylight_post: true } }
      case 'windows': return { ok: true, windows: [window] }
      case 'ax_tree': return { ok: true, text: 'e1 AXWindow "Sailings"\n  e3 AXButton "Book" press 10,20 80x24', refs: 2, truncated: false, window: 11, generation: 1 }
      // The press is taken and the connection is lost before the reply.
      case 'act': socket.destroy(); return undefined
      default: return { ok: true }
    }
  })
  const port = new SocketHelperPort({ path: helper.path })
  const session = new DesktopSession({ registry: new CapabilityRegistry({ helper: port }), userActive: () => false })
  try {
    const caller = { id: 'agent-a', name: 'Agent A' }
    const click = await session.intent(caller, { verb: 'click', window: 11, target: 'Book' })
    assert.deepEqual([click.ok, click.triedBackends, click.error?.code, click.error?.retryable, click.error?.detail?.reason], [false, ['ax'], 'unavailable', false, 'delivery_unknown'])
    assert.deepEqual(seen.filter(m => m.op === 'act'), [{ op: 'act', method: 'ax' }], 'the press went out once')

    // The plumbing says the same, as a refusal.
    await assert.rejects(session.act(caller, { act: 'type', window: 11, text: 'Harbour Island' }), (e: unknown) => {
      const r = e as ScreenRefusal
      return refusal('unavailable')(e) && r.retryable === false && r.detail?.reason === 'delivery_unknown' && /read the window again/.test(r.message)
    })
    assert.equal(seen.filter(m => m.op === 'act').length, 2)
  } finally { await session.close(); port.close(); await helper.close() }
})

test('a scroll whose connection went names no reason, so scroll_until goes on; one not answered in time may still run, and ends it', async () => {
  const shape = (e: unknown) => { const r = e as ScreenRefusal; return [r.code, r.retryable, r.detail] }
  const window = { window: 11, pid: 1, bundle: 'com.example.timetable', app: 'Timetable', title: 'Sailings', frame: { x: 0, y: 0, width: 800, height: 600 }, onscreen: true }
  const head = 'e1 AXWindow "Sailings"\n  e3 AXButton "Book" press 10,20 80x24'
  // What the fake helper took, and which of the acts it takes are lost: the connection drops before the reply.
  // `tree` is what a read lists, of the part in view or past it, and `outside` how many elements a read in view left out.
  // `quiet` says which acts it takes and never answers, with the connection left as it is.
  let acts: string[] = [], lose: (n: number) => boolean = () => true, tree: (past: boolean) => string = () => head, outside = 0, quiet: (n: number) => boolean = () => false
  const helper = await socketHelper((message, socket) => {
    switch (message.op) {
      case 'hello': return { ok: true, grants: { ax: true, screen: true }, armed: true, locked: false, capabilities: { skylight_post: true, ax_offscreen: true } }
      case 'windows': return { ok: true, windows: [window] }
      case 'ax_tree': return { ok: true, text: tree(message.offscreen === true), refs: 3, truncated: false, window: 11, generation: 1, ...(outside ? { offscreen: outside } : {}) }
      case 'act':
        acts.push(`${message.act}${message.name ? ':' + message.name : ''}/${message.method ?? 'auto'}`)
        if (quiet(acts.length)) return undefined
        if (lose(acts.length)) { socket.destroy(); return undefined }
        return { ok: true, method_used: message.method ?? 'event', effect: 'changed' }
      default: return { ok: true }
    }
  })
  const port = new SocketHelperPort({ path: helper.path })
  // The port as the session has it. `brief` cuts the 30 s it gives an act to 300 ms, for an act that gets no answer.
  let brief = false
  const hurried: HelperPort = { request: (op, fields, timeoutMs) => port.request(op, fields, brief && op === 'act' ? 300 : timeoutMs), state: () => port.state(), onEvent: listener => port.onEvent(listener), connect: () => port.connect() }
  const session = new DesktopSession({ registry: new CapabilityRegistry({ helper: hurried }), userActive: () => false })
  const caller = { id: 'agent-a', name: 'Agent A' }
  try {
    // The plumbing: a wheel scroll and scroll_to are still not the same call to send again without a look, in the
    // words of any act, but with the connection gone they name no delivery_unknown. Shown twice is shown once. The
    // name is read as the helper reads it, and the element's own action that shows it is the same scroll.
    const gone = 'Clara Screen went away: closed. The act may have taken effect: read the window again before sending it again'
    for (const scroll of [{ act: 'scroll', dy: 5 }, { act: 'action', name: 'scroll_to' }, { act: 'action', name: 'Scroll-To' }, { act: 'action', name: 'AXScrollToVisible' }, { act: 'action', name: 'ScrollToVisible' }]) {
      const lost = await port.request('act', { window: 11, ...scroll }).catch(e => e) as ScreenRefusal
      assert.deepEqual([shape(lost), lost.message], [['unavailable', false, { op: 'act' }], gone], JSON.stringify(scroll))
    }
    // One that was not answered in time is another matter. The helper is still there and may run it yet, so it names
    // delivery_unknown as any input does: a scroll that lands after the next read moves what that read found.
    quiet = () => true
    for (const scroll of [{ act: 'scroll', dy: 5 }, { act: 'action', name: 'scroll_to' }]) {
      const slow = await port.request('act', { window: 11, ...scroll }, 40).catch(e => e) as ScreenRefusal
      assert.deepEqual(shape(slow), ['timeout', false, { reason: 'delivery_unknown', op: 'act' }], JSON.stringify(scroll))
      assert.equal(slow.message, 'Clara Screen did not answer the act within 0 s. The act may still be running (releasing its lease stops it) or may have taken effect: read the window again before sending it again')
    }
    quiet = () => false
    // Every other act names it: an action that is not a scroll, and one that pages a scroll area, which twice is two pages.
    for (const other of [{ act: 'action', name: 'check' }, { act: 'action', name: 'AXScrollDownByPage' }, { act: 'action' }, { act: 'press' }, { act: 'drag' }, { act: 'type', text: 'Harbour' }]) {
      assert.deepEqual(shape(await port.request('act', { window: 11, ...other }).catch(e => e)), ['unavailable', false, { reason: 'delivery_unknown', op: 'act' }], JSON.stringify(other))
    }

    // The text is in the tree and out of view: the first route asks its scroll area to show it, and that reply is lost.
    // The next route reads the window, which is what a scroll is followed by anyway, and finds it.
    acts = []; lose = n => n === 1
    tree = () => `${head}\n  e9 AXStaticText "Sailing 40" 10,900 200x20`
    const shown = await session.intent(caller, { verb: 'scroll_until', window: 11, targetText: 'Sailing 40' })
    assert.deepEqual([shown.ok, shown.triedBackends, shown.error, acts], [true, ['ax', 'window_event'], undefined, ['action:scroll_to/ax']])

    // The text comes into the tree with the third scroll, and the reply to the second wheel step is lost: the next
    // route scrolls on from wherever the view is.
    acts = []; lose = n => n === 2
    tree = () => `${head}\n  e9 AXStaticText "Sailing ${acts.length >= 3 ? 40 : acts.length}" 10,300 200x20`
    const found = await session.intent(caller, { verb: 'scroll_until', window: 11, targetText: 'Sailing 40' })
    assert.deepEqual([found.ok, found.triedBackends, found.error, acts], [true, ['ax', 'window_event', 'foreground'], undefined, ['scroll/event', 'scroll/event', 'scroll/foreground']])

    // A click on a button that is out of view scrolls it into view first, and that is the same scroll: its reply is
    // lost, the next route reads again, finds the button in view and clicks it once.
    acts = []; lose = n => n === 1; outside = 5
    tree = past => acts.length ? `${head}\n  e9 AXButton "Send order" press @20,300 120×24` : past ? `${head}\n  e9 AXButton "Send order" press offscreen @20,860 120×24` : head
    const sent = await session.intent(caller, { verb: 'click', window: 11, target: { name: 'Send order', role: 'button' } })
    assert.deepEqual([sent.ok, sent.triedBackends, sent.error, acts], [true, ['ax', 'window_event'], undefined, ['action:scroll_to/ax', 'click/event']])

    // A press whose reply is lost still ends its intent, as in the test above.
    acts = []; lose = () => true; outside = 0; tree = () => head
    const click = await session.intent(caller, { verb: 'click', window: 11, target: 'Book' })
    assert.deepEqual([click.ok, click.triedBackends, click.error?.detail?.reason, acts], [false, ['ax'], 'delivery_unknown', ['press/ax']])

    // With an expect an intent checks at the lost scroll and ends there, as it does at any input that may have
    // landed. Its answer says what the check found, though the scroll names no reason.
    acts = []; lose = n => n === 1
    tree = () => `${head}\n  e9 AXStaticText "Sailing 40" 10,900 200x20`
    const checked = await session.intent(caller, { verb: 'scroll_until', window: 11, targetText: 'Sailing 40', expect: { ax: { exactName: 'Sailing 40', exists: true }, waitMs: 100 } })
    assert.deepEqual([checked.ok, checked.triedBackends, checked.error?.detail, checked.verification?.outcome, acts], [false, ['ax'], { op: 'act' }, 'verified', ['action:scroll_to/ax']])
    assert.equal(checked.error?.message, `${gone}. The check that was asked for passed.`)

    // The second wheel step is taken and not answered in time. The helper may run it after the next route has read
    // the window, so the intent ends there: no route scrolls on, and the text is not called found by a read that the
    // late step then moves away from.
    brief = true
    acts = []; lose = () => false; quiet = n => n === 2
    tree = () => `${head}\n  e9 AXStaticText "Sailing ${acts.length >= 3 ? 40 : acts.length}" 10,300 200x20`
    const held = await session.intent(caller, { verb: 'scroll_until', window: 11, targetText: 'Sailing 40' })
    assert.deepEqual([held.ok, held.triedBackends, held.error?.code, held.error?.retryable, held.error?.detail?.reason, acts], [false, ['ax', 'window_event'], 'timeout', false, 'delivery_unknown', ['scroll/event', 'scroll/event']])
    // So does a click whose scroll into view was not answered in time: a point read before that scroll lands is
    // another place once it has.
    acts = []; quiet = n => n === 1; outside = 5
    tree = past => acts.length ? `${head}\n  e9 AXButton "Send order" press @20,300 120×24` : past ? `${head}\n  e9 AXButton "Send order" press offscreen @20,860 120×24` : head
    const unshown = await session.intent(caller, { verb: 'click', window: 11, target: { name: 'Send order', role: 'button' } })
    assert.deepEqual([unshown.ok, unshown.triedBackends, unshown.error?.detail?.reason, acts], [false, ['ax'], 'delivery_unknown', ['action:scroll_to/ax']])
  } finally { await session.close(); port.close(); await helper.close() }
})

test('an act that was never written stays retryable with an expect: nothing is checked, and an intent goes on', async () => {
  const window = { window: 11, pid: 1, bundle: 'com.example.timetable', app: 'Timetable', title: 'Sailings', frame: { x: 0, y: 0, width: 800, height: 600 }, onscreen: true }
  const tree = 'e1 AXWindow "Sailings"\n  e3 AXButton "Book" press 10,20 80x24\n  e4 AXTextField "Passenger" 10,60 200x24'
  let acts: string[] = []
  const helper = await socketHelper(message => {
    switch (message.op) {
      case 'hello': return { ok: true, grants: { ax: true, screen: true }, armed: true, locked: false, capabilities: { skylight_post: true } }
      case 'windows': return { ok: true, windows: [window] }
      case 'ax_tree': return { ok: true, text: tree, refs: 3, truncated: false, window: 11, generation: 1 }
      case 'act': acts.push(`${message.act}/${message.method ?? 'auto'}`); return { ok: true, method_used: message.method ?? 'event', effect: 'changed' }
      default: return { ok: true }
    }
  })
  // The real port, and a helper that goes away just before the next act is written: a crash, a quit, an update. The
  // client has not seen the connection close, so the write fails under it. The helper is back for the call after,
  // unless `back` says that it stays away.
  const real = new SocketHelperPort({ path: helper.path })
  let leave = false, back = true
  const listen = () => new Promise<void>(r => helper.server.listen(helper.path, r))
  const port: HelperPort = {
    request: (op, fields, timeoutMs) => {
      if (leave && op === 'act') { leave = false; for (const socket of helper.sockets) socket.destroy(); if (!back) helper.server.close() }
      return real.request(op, fields, timeoutMs)
    },
    state: () => real.state(), onEvent: listener => real.onEvent(listener), connect: () => real.connect(), close: () => real.close(),
  }
  const session = new DesktopSession({ registry: new CapabilityRegistry({ helper: port }), userActive: () => false })
  const caller = { id: 'agent-a', name: 'Agent A' }
  const unsent = /^Clara Screen went away before the act was sent \(E[A-Z]+\)/
  try {
    // An act with an expect. The check is for input that may have landed, and none was written: the refusal is the
    // port's own, and the same call is safe to send again.
    leave = true
    const typed = await session.act(caller, { act: 'type', window: 11, text: 'Harbour Island', expect: { ax: { exactName: 'Passenger', valueChanged: true }, waitMs: 100 } }).catch(e => e) as ScreenRefusal
    assert.deepEqual([typed.code, typed.retryable, typed.detail?.reason, acts], ['unavailable', true, 'not_sent', []])
    assert.match(typed.message, unsent)

    // An intent without an expect goes on to its next route, which finds the helper back and clicks once.
    leave = true
    const plain = await session.intent(caller, { verb: 'click', window: 11, target: 'Book' })
    assert.deepEqual([plain.ok, plain.triedBackends, acts], [true, ['ax', 'window_event'], ['click/event']])
    assert.match(plain.attempts[0]!.message ?? '', unsent)

    // With an expect it does the same: the press that was never written is not what the check is for, and it does
    // not end the intent as input that may have landed does. The check comes after the click that went out, and passes.
    acts = []; leave = true
    const checked = await session.intent(caller, { verb: 'click', window: 11, target: 'Book', expect: { ax: { exactName: 'Book', exists: true }, waitMs: 100 } })
    assert.deepEqual([checked.ok, checked.triedBackends, checked.error, acts], [true, ['ax', 'window_event'], undefined, ['click/event']])
    assert.match(checked.attempts[0]!.message ?? '', unsent)
    assert.equal(checked.verification?.outcome, 'verified')

    // The helper stays away: the next route is refused before it writes, in the port's other words for it. The
    // intent's error is that refusal as it is, retryable, with or without an expect. The route that takes the front
    // is not asked for: the port tries the helper once more for it, and it is still away.
    for (const expect of [undefined, { ax: { exactName: 'Book', exists: true }, waitMs: 100 }]) {
      acts = []; leave = true; back = false
      const away = await session.intent(caller, { verb: 'click', window: 11, target: 'Book', ...(expect ? { expect } : {}) })
      assert.deepEqual([away.ok, away.error?.code, away.error?.retryable, away.error?.detail?.reason, away.verification, acts], [false, 'unavailable', true, 'not_sent', undefined, []], JSON.stringify(expect) ?? 'no expect')
      assert.match(away.error?.message ?? '', /^Clara Screen is not running \(/)
      assert.match(away.attempts[0]!.message ?? '', unsent)
      assert.deepEqual([away.triedBackends, away.skipped.find(s => s.backend === 'foreground')?.reason], [['ax', 'window_event'], 'Clara Screen is still not running, so the front was not asked for'], JSON.stringify(expect) ?? 'no expect')
      await listen()
    }
  } finally { await session.close(); real.close(); await helper.close() }
})

test('the client names the ops, maps the replies and carries hidden bundles on every request', async () => {
  const port = new MemoryHelper((op, fields) => {
    // A password field, as the helper replies for one: the role, a mark and no name.
    if (op === 'act' && fields.act === 'focus') return { method_used: 'ax', acted: { role: 'textField', label: '', secure: true } }
    if (op === 'windows') return { windows: [{ window: 11, pid: 90, bundle: 'com.apple.Mail', app: 'Mail', title: 'Inbox', frame: { x: 1, y: 2, width: 800, height: 600 }, display: 1, front: true, minimized: false, onscreen: true, held_by: 'agent-1' }, { window: 12, bundle: '', app: 'Helper', title: '', frame: { x: 0, y: 0, width: 10, height: 10 }, onscreen: false }] }
    if (op === 'capture') return { path: '/tmp/x.jpg', size: { width: 1600, height: 1200 }, scale: 2, frame: { x: 1, y: 2, width: 800, height: 600 }, window: 11, generation: 4, bytes: 9 }
    if (op === 'ax_tree') return { text: 'e1 AXButton "Save"\n', refs: 1, generation: 4, truncated: false, window: 11, unique_ref: 'e1' }
    if (op === 'read_text') return { window: 11, rect: { x: 10, y: 20, width: 300, height: 40 }, scale: 2, generation: 4, ms: 31, lines: [['Harbour', 20, 30, 64, 16, 1], ['07:40', 120, 30, 40, 16, 0.5, 'more'], ['Pier 2', 20, 50], [7, 1, 2, 3, 4, 1], ['Quay', 20, '70', 30, 16, 1], ['Mole', 20, 90, 40, 16]] }
    if (op === 'act') return { method_used: 'ax', generation: 5, took_focus: false, effect: 'changed', chrome_opened: [61477], acted: { role: 'button', label: 'Save' }, blocked_by: { window: 3, title: 'Replace?', app: 'Mail' }, open_dialog: { ref: 'e9', role: 'group', label: 'Allow downloads?' } }
    return {}
  })
  const client = new HelperClient(port)
  client.hiddenBundles = ['com.1password.1password']
  const windows = await client.windows()
  assert.deepEqual(windows[0], { window: 11, frame: { x: 1, y: 2, width: 800, height: 600 }, pid: 90, bundle: 'com.apple.Mail', app: 'Mail', title: 'Inbox', display: 1, minimized: false, onScreen: true, front: true, heldBy: 'agent-1' })
  assert.equal(windows[1]!.bundle, undefined, 'an empty bundle id is no bundle id')

  const shot = await client.capture({ window: 11, annotate: true, edge: 1600 })
  assert.deepEqual([shot.path, shot.size, shot.scale, shot.generation], ['/tmp/x.jpg', { width: 1600, height: 1200 }, 2, 4])
  assert.deepEqual(port.of('capture')[0], { target: { window: 11 }, edge: 1600, annotate: true, hidden_bundles: ['com.1password.1password'] })

  const tree = await client.axTree({ window: 11, exactName: 'Save', role: 'button', maxBytes: 4096 })
  assert.equal(tree.uniqueRef, 'e1')
  assert.deepEqual(port.of('ax_tree')[0], { window: 11, role: 'button', exact_name: 'Save', max_bytes: 4096, hidden_bundles: ['com.1password.1password'] })

  const read = await client.readText({ window: 11, rect: { x: 10, y: 20, width: 300, height: 40 }, agent: { id: 'a1', name: 'Agent One' } })
  assert.deepEqual([read.window, read.rect, read.scale, read.generation], [11, { x: 10, y: 20, width: 300, height: 40 }, 2, 4])
  assert.deepEqual(read.lines, [['Harbour', 20, 30, 64, 16], ['07:40', 120, 30, 40, 16], ['Mole', 20, 90, 40, 16]], 'a row is a text and its box: what the helper sends after them is not passed on, and a row that is not that is dropped, not guessed at')
  assert.equal(read.dropped, 3, 'and counted')
  assert.deepEqual(port.of('read_text')[0], { window: 11, rect: { x: 10, y: 20, width: 300, height: 40 }, agent: { id: 'a1', name: 'Agent One', colour: '' }, hidden_bundles: ['com.1password.1password'] })
  await client.readText({ window: 11, languages: ['ja-JP', 'ko-KR'] })
  assert.deepEqual(port.of('read_text')[1], { window: 11, languages: ['ja-JP', 'ko-KR'], hidden_bundles: ['com.1password.1password'] })

  const acted = await client.act({ act: 'click', window: 11, lease: 'L1', target: { ref: 'e1' }, method: 'event', settleMs: 50 })
  assert.deepEqual([acted.methodUsed, acted.generation, acted.tookFocus, acted.effect, acted.chromeOpened, acted.acted, acted.blockedBy], ['ax', 5, false, 'changed', [61477], { role: 'button', label: 'Save' }, { window: 3, title: 'Replace?', app: 'Mail' }])
  assert.deepEqual(acted.openDialog, { ref: 'e9', role: 'group', label: 'Allow downloads?' })
  assert.deepEqual(port.of('act')[0], { act: 'click', window: 11, lease: 'L1', target: { ref: 'e1' }, method: 'event', settle_ms: 50, hidden_bundles: ['com.1password.1password'] })
  assert.deepEqual((await client.act({ act: 'focus', window: 11, lease: 'L1', target: { ref: 'e2' } })).acted, { role: 'textField', label: '', secure: true }, 'the mark of a password field reaches the caller')

  await client.leaseSet({ lease: 'L1', agent: { id: 'a1', name: 'Agent One', colour: '#f80' }, window: 11, expires: 99 })
  await client.leaseSet({ lease: 'L2', agent: { id: 'a1', name: 'Agent One' }, foreground: true })
  await client.leaseClear('L1')
  assert.deepEqual(port.of('lease_set').map(({ hidden_bundles: _h, ...rest }) => rest), [
    { lease: 'L1', agent: { id: 'a1', name: 'Agent One', colour: '#f80' }, window: 11, expires: 99 },
    { lease: 'L2', agent: { id: 'a1', name: 'Agent One', colour: '' }, foreground: true },
  ])
  assert.equal(port.of('lease_clear')[0]!.lease, 'L1')
})

test('a click says which ways it tried before the one that answered, on a reply and on a refusal', async () => {
  const replies: HelperReply[] = [
    { method_used: 'ax' },
    { method_used: 'event', fallback: 'event', effect: 'changed', tried: [{ method: 'ax', result: 'no_change', delivered: true }, { method: 'ax_focus_key', result: 'not_in_front', delivered: false }, { method: 7 }, 'ax'] },
    { method_used: 'ax', tried: 'ax' },
    { method_used: 'ax', tried: [{ method: 'ax', result: 'uncertain', delivered: 'yes' }] },
  ]
  const client = new HelperClient(new MemoryHelper(() => replies.shift()!))
  const click = () => client.act({ act: 'click', window: 11, lease: 'L1', target: { ref: 'e4' } })
  assert.equal('tried' in await click(), false, 'the first way answered, so there is nothing to list')
  const third = await click()
  assert.deepEqual([third.methodUsed, third.tried], ['event', [{ method: 'ax', result: 'no_change', delivered: true }, { method: 'ax_focus_key', result: 'not_in_front', delivered: false }]], 'an entry without both words is dropped')
  assert.equal('tried' in await click(), false, 'a list that is not one is left out')
  assert.deepEqual((await click()).tried, [{ method: 'ax', result: 'uncertain' }], 'delivered is said only as yes or no')

  // A click that ran out of ways: the refusal names each one with whether it was delivered, and what the click took.
  const closed = refusalFromHelper({
    error: 'needs_foreground', detail: 'a press and a pointer event were delivered to comboBox "Port" and nothing in the window changed', retryable: false, reason: 'still_closed',
    tried: [{ method: 'ax', result: 'no_change', delivered: true }, { method: 'event', result: 'no_change', delivered: true }], took_focus: true, focus_restored: true,
  })
  assert.deepEqual([closed.code, closed.retryable, closed.detail?.reason, closed.detail?.tried, closed.detail?.tookFocus, closed.detail?.focusRestored],
    ['needs_foreground', false, 'still_closed', [{ method: 'ax', result: 'no_change', delivered: true }, { method: 'event', result: 'no_change', delivered: true }], true, true])
  const plain = refusalFromHelper({ error: 'failed', detail: 'press may have happened' }).detail!
  assert.deepEqual(['tried' in plain, 'tookFocus' in plain, 'focusRestored' in plain, 'cover' in plain], [false, false, false, false])
})

test('a click whose control still reads closed says so, with what else was seen to change', async () => {
  const replies: HelperReply[] = [
    { method_used: 'ax', effect: 'changed', still_closed: true, basis: ['focus', 'pixels'] },
    { method_used: 'ax', effect: 'unknown', still_closed: true },
    { method_used: 'ax', effect: 'changed', still_closed: 'yes', basis: ['focus', 3] },
    { method_used: 'ax', effect: 'changed', basis: [] },
  ]
  const client = new HelperClient(new MemoryHelper(() => replies.shift()!))
  const click = () => client.act({ act: 'click', window: 11, lease: 'L1', target: { ref: 'e4' } })
  const seen = await click()
  assert.deepEqual([seen.effect, seen.stillClosed, seen.basis], ['changed', true, ['focus', 'pixels']])
  const unread = await click()
  assert.deepEqual([unread.effect, unread.stillClosed, 'basis' in unread], ['unknown', true, false], 'nothing could be compared')
  const odd = await click()
  assert.deepEqual(['stillClosed' in odd, 'basis' in odd], [false, false], 'only true, and only a list of words')
  assert.equal('basis' in await click(), false)
})

test('where the app says its keyboard is after a click, and whether a context click opened a menu, are on the result itself', async () => {
  let reply: HelperReply = {}
  const client = new HelperClient(new MemoryHelper(op => op === 'act' ? reply : {}))
  const click = () => client.act({ act: 'click', window: 11, lease: 'L1', target: { ref: 'e4' } })
  for (const keyboard of ['target', 'elsewhere', 'none']) {
    reply = { method_used: 'event', effect: 'changed', basis: ['focus'], keyboard }
    assert.equal((await click()).keyboard, keyboard)
  }
  for (const context_menu of [true, false]) {
    reply = { method_used: 'event', effect: 'changed', basis: ['chrome'], chrome_opened: [92], context_menu }
    assert.equal((await click()).contextMenu, context_menu)
  }
  // That a read of the keyboard focus failed on one side of the click: only the helper's own true.
  reply = { method_used: 'event', effect: 'unknown', basis: ['focus'], focus_unread: true }
  assert.equal((await click()).focusUnread, true)
  for (const focus_unread of [false, 'yes', 1]) {
    reply = { method_used: 'event', effect: 'unknown', basis: ['focus'], focus_unread }
    assert.equal('focusUnread' in await click(), false, String(focus_unread))
  }
  // A helper that says neither: nothing is made up for it, so its reply is read as it was.
  reply = { method_used: 'event', effect: 'changed', basis: ['focus'] }
  const silent = await click()
  assert.deepEqual(['keyboard' in silent, 'contextMenu' in silent], [false, false])
  // Only a word of the closed set is taken, and only the helper's own boolean. What else it said stays in raw.
  reply = { method_used: 'event', effect: 'changed', keyboard: 'nearby', context_menu: 'yes' }
  const odd = await click()
  assert.deepEqual(['keyboard' in odd, 'contextMenu' in odd, odd.raw.keyboard, odd.raw.context_menu], [false, false, 'nearby', 'yes'])
})

test('a refused click names what is over its target, with a ref to click it on purpose', () => {
  const covered = refusalFromHelper({
    error: 'failed', detail: 'link "Island route" (e9) is over the middle of staticText "Two sailings a day"', retryable: false, reason: 'covered',
    cover: { ref: 'e9', role: 'link', label: 'Island route', frame: 4 }, took_focus: false,
  })
  assert.deepEqual([covered.code, covered.retryable, covered.detail?.reason, covered.detail?.cover, covered.detail?.tookFocus],
    ['unavailable', false, 'covered', { ref: 'e9', role: 'link', label: 'Island route' }, false])
  assert.deepEqual(refusalFromHelper({ error: 'failed', reason: 'covered', cover: { role: 'group' } }).detail?.cover, { role: 'group' }, 'an element of another window has no ref here')
  assert.equal('cover' in refusalFromHelper({ error: 'failed', reason: 'covered', cover: 'e9' }).detail!, false)
  // The name is the label of an element on the screen, of any length, and the helper sends it whole. The refusal
  // holds it to 512 bytes and says how many bytes that left out, as an act's answer holds the label of what it
  // acted on. A megabyte of label is not a megabyte of refusal.
  const cover = (label: string): unknown => refusalFromHelper({ error: 'failed', reason: 'covered', cover: { ref: 'e9', role: 'staticText', label } }).detail?.cover
  assert.deepEqual(cover('Harbour '.repeat(131_072)), { ref: 'e9', role: 'staticText', label: 'Harbour '.repeat(64), labelLeft: 1_048_576 - 512 })
  // One that fits is as it came, with no new key, the empty one included, and one byte over is said as one.
  assert.deepEqual([cover('x'.repeat(512)), cover(''), cover('x'.repeat(513))],
    [{ ref: 'e9', role: 'staticText', label: 'x'.repeat(512) }, { ref: 'e9', role: 'staticText', label: '' }, { ref: 'e9', role: 'staticText', label: 'x'.repeat(512), labelLeft: 1 }])
  // The cut is between characters: one of two bytes that would straddle the limit is left out whole.
  assert.deepEqual(cover(`x${'\u00e9'.repeat(300)}`), { ref: 'e9', role: 'staticText', label: `x${'\u00e9'.repeat(255)}`, labelLeft: 601 - 511 })
})

test('a refusal holds a role to 40 bytes wherever the helper names one, and a role that fits is as it came', () => {
  // A role is the app's word for what an element is, and the helper sends it whole. An app may say anything
  // there, at any length. A megabyte of role is not a megabyte of refusal.
  const long = 'staticText'.repeat(104_858), held = 'staticText'.repeat(4)
  assert.deepEqual([Buffer.byteLength(long) > 1_048_576, Buffer.byteLength(held)], [true, 40])
  // What is over the target of a refused click, the field a value landed in, and what a choose was aimed at.
  const covered = refusalFromHelper({ error: 'failed', reason: 'covered', cover: { ref: 'e9', role: long, label: 'Island route' } })
  const landed = refusalFromHelper({ error: 'failed', reason: 'wrong_field', landed_in: { role: long, label: 'Port' } })
  const aimed = refusalFromHelper({ error: 'bad_request', reason: 'not_a_dropdown', role: long })
  assert.deepEqual([covered.detail?.cover, landed.detail?.landedIn, aimed.detail?.role], [{ ref: 'e9', role: held, label: 'Island route' }, { role: held, label: 'Port' }, held])
  for (const refusal of [covered, landed, aimed]) assert.ok(JSON.stringify(refusal.detail).length < 512, `${JSON.stringify(refusal.detail).length} bytes`)
  // No role is that long, so what is left of one is no role's name and nothing counts what was cut.
  assert.deepEqual(Object.keys(covered.detail?.cover as object), ['ref', 'role', 'label'])
  // The cut is between characters: one of two bytes that would straddle the limit is left out whole.
  const role = (said: string): unknown => refusalFromHelper({ error: 'bad_request', reason: 'not_a_dropdown', role: said }).detail?.role
  assert.equal(role(`x${'\u00e9'.repeat(30)}`), `x${'\u00e9'.repeat(19)}`)
  // One that fits is as it came: the helper's own words, one of exactly 40 bytes, and the empty one.
  for (const said of ['button', 'AXStaticText', 'disclosureTriangle', 'r'.repeat(40), '']) assert.equal(role(said), said, said)
  assert.equal(role('r'.repeat(41)), 'r'.repeat(40))
})

test('an act says what its effect verdict rests on, when the helper names it', async () => {
  const replies: HelperReply[] = [
    { method_used: 'event', effect: 'changed', basis: ['pixels', 'focus'] },
    { method_used: 'ax', effect: 'unknown' },
    { method_used: 'ax', effect: 'unknown', basis: [] },
    { method_used: 'ax', effect: 'changed', basis: 'state' },
    { method_used: 'ax', effect: 'changed', basis: ['state', 3] },
  ]
  const client = new HelperClient(new MemoryHelper(() => replies.shift()!))
  const click = () => client.act({ act: 'click', window: 11, lease: 'L1', target: { point: { x: 4, y: 9 } } })
  assert.deepEqual((await click()).basis, ['pixels', 'focus'])
  assert.equal('basis' in await click(), false, 'an older helper names nothing')
  assert.equal('basis' in await click(), false, 'nothing was compared')
  assert.equal('basis' in await click(), false, 'a list that is not one is left out')
  assert.equal('basis' in await click(), false, 'and so is one that holds anything but names')
})

test('a state verb\'s reply keeps what it read back: already, and checked, expanded, selected or visible', async () => {
  let reply: HelperReply = {}
  const client = new HelperClient(new MemoryHelper(op => op === 'act' ? reply : {}))
  const verb = async (name: string, said: HelperReply) => {
    reply = { method_used: 'ax', effect: 'no_effect', ...said }
    const { raw, ...result } = await client.act({ act: 'action', window: 11, lease: 'L1', target: { ref: 'e1' }, name })
    assert.equal(raw, reply)
    return result
  }
  assert.deepEqual(await verb('check', { already: true, checked: true }), { methodUsed: 'ax', effect: 'no_effect', already: true, checked: true })
  assert.deepEqual(await verb('collapse', { already: true, expanded: false }), { methodUsed: 'ax', effect: 'no_effect', already: true, expanded: false })
  assert.deepEqual(await verb('select', { effect: 'changed', selected: true }), { methodUsed: 'ax', effect: 'changed', selected: true })
  // scroll_to always asks the app, so it says where the element is and never already.
  assert.deepEqual(await verb('scroll_to', { visible: true }), { methodUsed: 'ax', effect: 'no_effect', visible: true })
  // Sent and not taken is no_effect with the state as it still is, and without already.
  assert.deepEqual(await verb('check', { checked: false }), { methodUsed: 'ax', effect: 'no_effect', checked: false })
  // Only a plain true is already, and only a plain true or false is a state.
  assert.deepEqual(await verb('check', { already: 'yes', checked: 1, expanded: null, selected: 'true', visible: 0 }), { methodUsed: 'ax', effect: 'no_effect' })
  assert.deepEqual(await verb('check', { already: false }), { methodUsed: 'ax', effect: 'no_effect' })
  // Where the state did not read, a verb sends one thing and says why nothing was read back.
  assert.deepEqual(await verb('check', { effect: 'unknown', reason: 'state_unknown' }), { methodUsed: 'ax', effect: 'unknown', reason: 'state_unknown' })
  assert.deepEqual(await verb('check', { effect: 'unknown', reason: 7 }), { methodUsed: 'ax', effect: 'unknown' })
  // An older helper says none of it.
  assert.deepEqual(await verb('check', {}), { methodUsed: 'ax', effect: 'no_effect' })
})

test('the rules that keep an app visible ride with the hidden ones, each list only when it has entries', async () => {
  const port = new MemoryHelper()
  const client = new HelperClient(port)
  await client.request('windows')
  client.visibleBundles = ['com.apple.Passwords']
  await client.request('windows')
  client.hiddenBundles = ['com.example.*']
  await client.request('windows')
  assert.deepEqual(port.of('windows'), [{}, { visible_bundles: ['com.apple.Passwords'] }, { hidden_bundles: ['com.example.*'], visible_bundles: ['com.apple.Passwords'] }])
})

test('what the helper says of how an act went has a field of its own, and a value of the wrong kind has none', async () => {
  const said = {
    method_used: 'ax_menu', raised: true, window_title: 'Timetable (edited)', column_header: true, sort_direction: 'ascending', confirmed: 'return',
    title_at_confirm: 'Timetable', fallback: 'paste', focus_click: true, menu_item: 'Edit > Copy; Edit > Paste', menu_items: ['Edit > Copy', null, 'Edit > Paste'],
    matched_menu: 'Edit > Paste', picked: 'button "Save"', repaired: true, visible: false, paste_withheld: true,
    focused_at_confirm: true, option_at_confirm: true, confirm_option: { role: 'row', label: 'Harbour Street' },
  }
  const act = (reply: HelperReply) => new HelperClient(new MemoryHelper(op => op === 'act' ? reply : {})).act({ act: 'type', window: 11, lease: 'L1', text: 'Harbour 07:40' })
  const { raw, ...fields } = await act(said)
  assert.deepEqual(fields, {
    methodUsed: 'ax_menu', raised: true, windowTitle: 'Timetable (edited)', columnHeader: true, sortDirection: 'ascending', confirmed: 'return',
    titleAtConfirm: 'Timetable', fallback: 'paste', focusClick: true, menuItem: 'Edit > Copy; Edit > Paste', menuItems: ['Edit > Copy', null, 'Edit > Paste'],
    matchedMenu: 'Edit > Paste', picked: 'button "Save"', repaired: true, visible: false, pasteWithheld: true,
    focusedAtConfirm: true, optionAtConfirm: true, confirmOption: { role: 'row', label: 'Harbour Street' },
  })
  assert.deepEqual(raw, said, 'raw is still the whole reply')
  // Only raw carries these: a field never holds a value its type does not allow.
  const odd = await act({ method_used: 'ax', raised: 'yes', window_title: 7, title_at_confirm: 7, fallback: null, menu_items: ['Edit > Copy', 3], repaired: false, visible: 'no', paste_withheld: 'yes',
    focused_at_confirm: 'yes', option_at_confirm: 1, confirm_option: 'row "Harbour Street"' })
  assert.deepEqual(Object.keys(odd), ['methodUsed', 'raw'])
  assert.equal(odd.raw.raised, 'yes')
})

test('where an act\'s time went is passed on whole or not at all, and a helper from before it changes nothing', async () => {
  const act = (reply: HelperReply) => new HelperClient(new MemoryHelper(op => op === 'act' ? reply : {})).act({ act: 'type', window: 11, lease: 'L1', text: 'Harbour 07:40' })
  // The six stages in the order they happen, and their sum: 3 + 87 + 2 + 12 + 200 + 5.
  const timing = { checks: 3, glide: 87, baselines: 2, input: 12, settle: 200, evidence: 5, total: 309 }
  const said = await act({ method_used: 'ax', effect: 'changed', timing })
  assert.deepEqual(said.timing, timing)
  assert.deepEqual(Object.keys(said.timing!), ['checks', 'glide', 'baselines', 'input', 'settle', 'evidence', 'total'])
  assert.deepEqual(said.raw.timing, timing, 'raw is still the whole reply')
  // A key this library does not know is not passed on as if it were one of the stages. raw has it.
  const newer = await act({ method_used: 'ax', timing: { ...timing, passes: 2 } })
  assert.deepEqual([newer.timing, newer.raw.timing], [timing, { ...timing, passes: 2 }])

  // The front handed back for an earlier act has a number of its own, after the cursor's travel, where it
  // happened. It is in the total: 3 + 87 + 150 + 2 + 12 + 200 + 5.
  const handed = await act({ method_used: 'ax', timing: { ...timing, handback: 150, total: 459 } })
  assert.deepEqual(handed.timing, { ...timing, handback: 150, total: 459 })
  assert.deepEqual(Object.keys(handed.timing!), ['checks', 'glide', 'handback', 'baselines', 'input', 'settle', 'evidence', 'total'])
  // One of 0 says nothing, so it is not passed on. The stages are, since they still add up.
  assert.deepEqual((await act({ method_used: 'ax', timing: { ...timing, handback: 0 } })).timing, timing)

  // A helper from before timing: the result is what it was, key for key.
  assert.deepEqual(await act({ method_used: 'ax', effect: 'changed' }), { methodUsed: 'ax', effect: 'changed', raw: { method_used: 'ax', effect: 'changed' } })

  // Anything but the six stages and their sum, in whole milliseconds, is left out whole: a part of it would say
  // less than it seems to. Stages that do not add up to the total are not the helper's account of the act either.
  const { evidence, ...five } = timing
  const nothing = { checks: 0, glide: 0, baselines: 0, input: 0, settle: 0, evidence: 0, total: 0 }
  for (const odd of [
    five, { ...timing, input: '12' }, { ...timing, total: 310 }, { ...timing, total: null }, [3, 87, 2, 12, 200, 5, 309], 'fast', 309, null,
    // These add up, and still are not whole milliseconds that happened: a half, a time below nothing, a number too large to be exact.
    { ...timing, settle: 199.5, evidence: 5.5 }, { ...timing, checks: 91, glide: -1 }, { ...nothing, checks: 2 ** 53, total: 2 ** 53 },
    // A hand-back that the total does not hold, one that is in the total and not said, and one that is no whole number.
    { ...timing, handback: 150 }, { ...timing, total: 459 }, { ...timing, handback: '150', total: 459 }, { ...timing, handback: 150.5, total: 459.5 }, { ...timing, handback: null },
  ]) {
    const result = await act({ method_used: 'ax', timing: odd })
    assert.equal('timing' in result, false, JSON.stringify(odd))
    assert.deepEqual(result.raw.timing, odd, 'and raw says what came')
  }

  // A refusal has no timing, whatever came with it: the helper sends none, and none would be passed on.
  const refused = refusalFromHelper({ error: 'failed', detail: 'the press was not answered', retryable: false, reason: 'delivery_unknown', timing })
  assert.equal(JSON.stringify(refused.toJSON()).includes('timing'), false)
})

test('lease_clear says whether the front is as it was, and the helper\'s reason for leaving it is kept beside the answer', async () => {
  // A helper that left the key window where the app put it says why (focus_note). The answer stays a boolean, as
  // callers know it. The reason is kept by lease and read once by whoever reports the hand-back.
  const note = 'window 17 has the keyboard now (the app opened it, or the user chose it), so it was left there'
  const replies: Record<string, HelperReply> = {
    left: { focus_restored: false, focus_note: note }, failed: { focus_restored: false }, back: { focus_restored: true }, untouched: {},
    odd: { focus_restored: false, focus_note: 17 } as HelperReply, empty: { focus_restored: false, focus_note: '' },
  }
  const client = new HelperClient(new MemoryHelper((op, fields) => op === 'lease_clear' ? replies[fields.lease as string]! : {}))
  const ended: Record<string, [boolean | undefined, string | undefined]> = {}
  for (const lease of Object.keys(replies)) ended[lease] = [await client.leaseClear(lease), client.handbackNote(lease)]
  assert.deepEqual(ended, {
    left: [false, note], failed: [false, undefined], back: [true, undefined], untouched: [undefined, undefined], odd: [false, undefined], empty: [false, undefined],
  })
  assert.equal(client.handbackNote('left'), undefined, 'read once')
})

test('an act that may not paste goes as asked to a helper that reads paste false, and to one from before it by a method that cannot paste, or not at all', async () => {
  // What the helper was sent for a request, and what the caller got: the result, or the refusal.
  const send = async (capabilities: Record<string, unknown>, request: Parameters<HelperClient['act']>[0]) => {
    const port = new MemoryHelper(op => op === 'act' ? {} : {})
    port.hello = { ...port.hello, helper_version: '0.2.0', capabilities: { skylight_post: true, ...capabilities } }
    const outcome = await new HelperClient(port).act(request).then(result => ({ result, refused: undefined }), (refused: ScreenRefusal) => ({ refused, result: undefined }))
    return { sent: port.of('act'), ...outcome }
  }
  const field = { window: 11, target: { ref: 'e5' }, lease: 'L1' }
  const address = 'ada@harbour.example', plain = 'Ada Harbour'

  // A helper that reads the field gets every act as it was asked, whatever the method: it types where it would paste.
  for (const method of [undefined, 'auto', 'ax', 'event', 'foreground'] as const) {
    for (const act of ['type', 'set_value'] as const) {
      const request = { ...field, act, text: address, paste: false as const, ...(method ? { method } : {}) }
      const reads = await send({ act_no_paste: true, set_value_keys: true }, request)
      assert.deepEqual([reads.sent, reads.result?.pasteWithheld], [[request], undefined], `${act} ${method}`)
    }
  }
  // It says so itself where it typed text it would have pasted.
  const told = new MemoryHelper(op => op === 'act' ? { method_used: 'event', paste_withheld: true } : {})
  told.hello = { ...told.hello, capabilities: { act_no_paste: true } }
  assert.equal((await new HelperClient(told).act({ ...field, act: 'type', text: address, paste: false })).pasteWithheld, true)

  // A helper from before the field would paste under auto. A type goes as event and a set_value as the plain write,
  // under which no released helper pastes, and the result says that the pasteboard was kept out and how it went.
  for (const method of [undefined, 'auto'] as const) {
    const typed = await send({}, { ...field, act: 'type', text: plain, paste: false, ...(method ? { method } : {}) })
    assert.deepEqual([typed.sent, typed.result?.methodUsed, typed.result?.pasteWithheld], [[{ ...field, act: 'type', text: plain, paste: false, method: 'event' }], 'event', true])
    const written = await send({ set_value_keys: true }, { ...field, act: 'set_value', text: plain, paste: false, ...(method ? { method } : {}) })
    assert.deepEqual([written.sent, written.result?.methodUsed, written.result?.pasteWithheld], [[{ ...field, act: 'set_value', text: plain, paste: false, method: 'ax' }], 'ax', true])
  }
  // What such a helper refuses is about the method that went, and can name auto as the way on. The refusal says
  // which method went and why, and is marked. Its code, reason and flag are the helper's.
  const refusing = (thrown: () => ScreenRefusal, capabilities: Record<string, unknown> = { set_value_keys: true }) => {
    const port = new MemoryHelper(op => { if (op === 'act') throw thrown(); return {} })
    port.hello = { ...port.hello, helper_version: '0.2.0', capabilities: { skylight_post: true, ...capabilities } }
    return (request: Parameters<HelperClient['act']>[0]) => new HelperClient(port).act(request).then(() => undefined, (refused: ScreenRefusal) => refused)
  }
  const ignores = refusing(() => refusalFromHelper({ error: 'failed', detail: 'textField "Subject" did not take the value: it reads as it did before, and nothing else was sent; send it with method auto or event, which can type it', retryable: true, reason: 'write_ignored' }))
  const unrepaired = await ignores({ ...field, act: 'set_value', text: address, paste: false })
  assert.deepEqual([unrepaired?.code, unrepaired?.retryable, unrepaired?.detail?.reason, unrepaired?.detail?.helper, unrepaired?.detail?.pasteWithheld], ['unavailable', true, 'write_ignored', true, true])
  assert.match(unrepaired!.message, /which can type it\. It was sent with method ax in place of auto: under auto the running helper can paste, and this caller's policy does not allow the clipboard\. Method event types the value over what the field holds$/)
  const untyped = await ignores({ ...field, act: 'type', text: address, paste: false })
  assert.match(untyped!.message, /\. It was sent with method event in place of auto: .* does not allow the clipboard$/)
  // A helper from before set_value_keys answers a set_value under event with the plain write again, so that is not
  // named as a way on.
  const readOnly = refusing(() => refusalFromHelper({ error: 'failed', detail: 'the value of textField "Subject" cannot be set', retryable: false, reason: 'not_settable' }), {})
  const plainAgain = await readOnly({ ...field, act: 'set_value', text: address, paste: false })
  assert.deepEqual([plainAgain?.detail?.reason, plainAgain?.detail?.pasteWithheld], ['not_settable', true])
  assert.match(plainAgain!.message, /cannot be set\. It was sent with method ax in place of auto: .* does not allow the clipboard$/)
  // The same refusal of an act that went as it was asked is as the helper said it.
  for (const request of [{ ...field, act: 'set_value', text: address } as const, { ...field, act: 'set_value', text: address, paste: false, method: 'ax' } as const]) {
    const asSaid = await ignores(request)
    assert.deepEqual([asSaid?.detail?.pasteWithheld, asSaid?.message.includes('in place of auto')], [undefined, false])
  }
  // A request that was never written keeps the reason it is known by, and its words.
  const unwritten = await refusing(() => new ScreenRefusal('unavailable', 'Clara Screen is not connected', { retryable: true, detail: { reason: 'not_sent' } }))({ ...field, act: 'type', text: address, paste: false })
  assert.deepEqual([unwritten?.message, neverWritten(unwritten!), unwritten?.detail], ['Clara Screen is not connected', true, { reason: 'not_sent' }])

  // ax and event never paste, so they go as asked and nothing is marked.
  for (const method of ['ax', 'event'] as const) {
    for (const act of ['type', 'set_value'] as const) {
      const request = { ...field, act, text: address, paste: false as const, method }
      const asIs = await send({ set_value_keys: true }, request)
      assert.deepEqual([asIs.sent, asIs.result?.pasteWithheld], [[request], undefined], `${act} ${method}`)
    }
  }
  // In front such a helper pastes an address or a letter outside ASCII, and there is no method to send in place of
  // the one the caller named. Nothing is sent: the refusal says why, is not retryable, and names the ways that work.
  for (const text of [address, 'Zo\u00eb Harbour', 'caf\u00e9', '\u{1F6F3} 07:40']) {
    const front = await send({ set_value_keys: true }, { ...field, act: 'type', text, paste: false, method: 'foreground' })
    assert.deepEqual([front.sent, front.refused?.code, front.refused?.retryable, front.refused?.detail], [[], 'unavailable', false, { reason: 'needs_clipboard', helperVersion: '0.2.0' }], text)
    assert.match(front.refused!.message, /^the running Clara Screen helper \(0\.2\.0\) may paste this text when it is sent in front .* nothing was sent\. Send it with method event \(strategy event for an intent\), which types it in the background, or in front in pieces with each @ and each letter outside ASCII as a piece of its own, which is typed, or allow the clipboard class for this caller, or update the app$/)
    assert.ok(!front.refused!.message.includes(text), 'the text is never in a refusal')
    const value = await send({ set_value_keys: true }, { ...field, act: 'set_value', text, paste: false, method: 'foreground' })
    assert.deepEqual([value.sent, value.refused?.detail?.reason], [[], 'needs_clipboard'], text)
  }
  // Text it types there goes as asked: plain ASCII, one character, and text with a Tab or a Return in it. One
  // character is what the helper counts as one: a code point, also one of two units, and one with accents, a
  // variation selector or a skin tone on it. Two letters are two, and so is an accent after something it does not
  // join (a character that takes no width is a control to the helper), or with a second character after it.
  for (const text of ['\u00e9\u00e9', 'e\u0301@', '\u200b\u0301']) {
    const front = await send({ set_value_keys: true }, { ...field, act: 'type', text, paste: false, method: 'foreground' })
    assert.deepEqual([front.sent, front.refused?.detail?.reason], [[], 'needs_clipboard'], JSON.stringify(text))
  }
  for (const text of [plain, '@', '\u00e9', '\u{1F6F3}', 'e\u0301', 'e\u0301\u0302', '@\u0301', '\u2764\ufe0f', '\u{1F44D}\u{1F3FD}', `${address}\n`, `${address}\tAda`, '']) {
    const front = await send({ set_value_keys: true }, { ...field, act: 'type', text, paste: false, method: 'foreground' })
    assert.deepEqual([front.sent.length, front.refused, front.result?.pasteWithheld], [1, undefined, undefined], JSON.stringify(text))
  }
  // A helper from before set_value_keys answers a set_value in front with the plain write: it goes as asked.
  const plainWrite = await send({}, { ...field, act: 'set_value', text: address, paste: false, method: 'foreground' })
  assert.deepEqual([plainWrite.sent.length, plainWrite.refused], [1, undefined])

  // None of this is for a request that does not keep the pasteboard out, or for an act that carries no text to paste.
  const allowed = await send({}, { ...field, act: 'type', text: address, method: 'foreground' })
  assert.deepEqual(allowed.sent, [{ ...field, act: 'type', text: address, method: 'foreground' }])
  const auto = await send({}, { ...field, act: 'set_value', text: address })
  assert.deepEqual([auto.sent, auto.result?.pasteWithheld], [[{ ...field, act: 'set_value', text: address }], undefined])
})

test('a text that goes by keys is waited for as long as its keys may take: at 5 ms a character, 6,000 characters were the fewest that outlasted the 30 s every act had', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  // A helper that types as the app does by its source, 5 ms a character, and takes a millisecond more to answer.
  // One text it never answers.
  let taken = 0
  const helper = await socketHelper(async message => {
    if (message.op === 'hello') return { ok: true, capabilities: { act_no_paste: true, set_value_keys: true } }
    if (message.op !== 'act') return { ok: true }
    taken += 1
    if (String(message.text).startsWith('quiet')) return undefined
    await new Promise(r => setTimeout(r, String(message.text).length * 5 + 1))
    return { ok: true, method_used: 'event', effect: 'changed' }
  })
  const port = new SocketHelperPort({ path: helper.path })
  const client = new HelperClient(port)
  const turns = async (until: () => boolean) => { for (let i = 0; i < 2_000 && !until(); i += 1) await new Promise<void>(r => setImmediate(r)) }
  // A call, once the scripted helper has it, and what it had said after the clock moved on by so much.
  const begin = async (call: Promise<unknown>) => {
    const state: { said?: string } = {}
    const before = taken
    void call.then(() => { state.said = 'answered' }, (e: ScreenRefusal) => { state.said = `${e.code} ${String(e.detail?.reason)}: ${e.message}` })
    await turns(() => taken > before)
    assert.equal(taken, before + 1, 'the act reached the helper')
    return state
  }
  const after = async (state: { said?: string }, ms: number) => { t.mock.timers.tick(ms); await turns(() => state.said !== undefined); return state.said }
  const lost = (seconds: number) => `timeout delivery_unknown: Clara Screen did not answer the act within ${seconds} s. The act may still be running (releasing its lease stops it) or may have taken effect: read the window again before sending it again`
  const typed = (length: number, start = '') => ({ act: 'type' as const, window: 7, text: start.padEnd(length, 'x') })
  try {
    // The wait every request has, which was the wait of every act: 5,999 characters are typed and answered before
    // it ends, and 6,000 are not. The helper has sent the last key by then, and the caller is told that nobody knows.
    assert.equal(await after(await begin(port.request('act', typed(5_999))), 29_996), 'answered')
    assert.equal(await after(await begin(port.request('act', typed(6_000))), 30_000), lost(30))
    // The same text through the client: the wait is 30 s and 15 ms a character, so the answer is the helper's.
    assert.equal(await after(await begin(client.act(typed(6_000))), 30_001), 'answered')
    // 10,000 characters are the most the helper takes in one act.
    assert.equal(await after(await begin(client.act(typed(10_000))), 50_001), 'answered')
    // A value that policy keeps from being pasted, in a field that ignores what accessibility writes: the repair
    // types it, at the same pace.
    assert.equal(await after(await begin(client.act({ act: 'set_value', window: 7, target: { ref: 'e5' }, text: 'x'.repeat(10_000), paste: false })), 50_001), 'answered')
    // A helper that does not answer is given up on once the keys have had their time, and not a millisecond before.
    const silent = await begin(client.act(typed(6_000, 'quiet')))
    assert.equal(await after(silent, 119_999), undefined)
    assert.equal(await after(silent, 1), lost(120))
  } finally { port.close(); await helper.close() }
})

test('the wait and the lease of an act cover its keys: 15 ms a character and 60 ms more for a Tab or a Return, for an act that can type', async () => {
  // A port that remembers how long each act was to be waited for. None: the wait every request has.
  class Timed extends MemoryHelper {
    waits: (number | undefined)[] = []
    override async request(op: string, fields: Record<string, unknown> = {}, timeoutMs?: number): Promise<HelperReply> {
      if (op === 'act') this.waits.push(timeoutMs)
      return super.request(op, fields)
    }
  }
  const port = new Timed()
  port.hello = { ...port.hello, capabilities: { skylight_post: true, act_no_paste: true, set_value_keys: true } }
  const client = new HelperClient(port)
  const kept: unknown[][] = []
  client.keepLease = async (...asked) => { kept.push([...asked, port.of('act').length]) }
  const field = { window: 11, target: { ref: 'e5' }, lease: 'L1' }
  const wait = async (request: Parameters<HelperClient['act']>[0], timeoutMs?: number) => { await client.act(request, timeoutMs); return port.waits.at(-1) }

  // An act that types nothing has the wait it had, and nobody is asked about its lease.
  assert.deepEqual([await wait({ ...field, act: 'press' }), await wait({ ...field, act: 'keys', keys: ['cmd+a'] }), await wait({ ...field, act: 'type', text: '' }), kept], [undefined, undefined, undefined, []])
  // A text: by its length, whatever is in it, and by the Tabs and Returns in it. A line ending of two characters is one Return.
  assert.equal(await wait({ ...field, act: 'type', text: 'Hello' }), 30_075)
  assert.equal(await wait({ ...field, act: 'type', text: 'x'.repeat(6_000), method: 'event' }), 120_000)
  assert.equal(await wait({ ...field, act: 'type', text: 'a\tb\r\nc\n' }), 30_000 + 7 * 15 + 3 * 60)
  // The lease is asked about before the act goes, with the time of the keys, and whether the act goes in front.
  assert.deepEqual(kept, [['L1', 75, false, 3], ['L1', 90_000, false, 4], ['L1', 285, false, 5]])
  kept.length = 0
  assert.equal(await wait({ ...field, act: 'type', text: 'Hello', method: 'foreground' }), 30_075)
  assert.deepEqual(kept, [['L1', 75, true, 6]])
  // A value can go by keys under every method but ax, the plain write, which sends none.
  for (const method of [undefined, 'auto', 'event', 'foreground'] as const) {
    assert.equal(await wait({ ...field, act: 'set_value', text: 'x'.repeat(6_000), ...(method ? { method } : {}) }), 120_000, String(method))
  }
  assert.equal(await wait({ ...field, act: 'set_value', text: 'x'.repeat(6_000), method: 'ax' }), undefined)
  // So does a text under it: accessibility puts it in at once.
  assert.equal(await wait({ ...field, act: 'type', text: 'x'.repeat(6_000), method: 'ax' }), undefined)
  // Ten minutes of keys at most. Within the 10,000 characters the helper takes in one act, only a text of Tabs and Returns comes to that.
  assert.equal(await wait({ ...field, act: 'type', text: 'x'.repeat(10_000) }), 30_000 + 150_000)
  assert.equal(await wait({ ...field, act: 'type', text: '\n'.repeat(10_000) }), 30_000 + 600_000)
  // A helper from before `paste: false` gets a value as the plain write: no key, and the wait it had.
  port.hello = { ...port.hello, capabilities: { skylight_post: true, set_value_keys: true } }
  assert.equal(await wait({ ...field, act: 'set_value', text: 'x'.repeat(6_000), paste: false }), undefined)
  assert.equal(await wait({ ...field, act: 'type', text: 'x'.repeat(6_000), paste: false }), 120_000)
  // A wait the caller of the client names is the wait, and an act that names no lease asks nobody.
  kept.length = 0
  assert.equal(await wait({ ...field, act: 'type', text: 'Hello' }, 1_234), 1_234)
  assert.equal(await wait({ window: 11, act: 'type', text: 'Hello' }), 30_075)
  assert.deepEqual(kept.map(k => k.slice(0, 3)), [['L1', 75, false]])
  // A lease that cannot be made to last ends the act before it is sent.
  client.keepLease = async () => { throw new ScreenRefusal('not_held', 'the lease ended before the helper could grant it') }
  const acts = port.of('act').length
  await assert.rejects(client.act({ ...field, act: 'type', text: 'Hello' }), refusal('not_held'))
  assert.equal(port.of('act').length, acts)
})

test('stream_start, stream_frame and stream_stop carry frames for a pointer model', async () => {
  let seq = 0
  const port = new MemoryHelper((op, fields) => {
    if (op === 'stream_start') return { stream: 'S1', window: fields.window, frame: { x: 10, y: 20, width: 640, height: 400 }, width: 1280, height: 800, fps: fields.fps }
    if (op === 'stream_frame') return { stream: 'S1', seq: ++seq, ts_ms: 1000 + seq, width: 1280, height: 800, jpeg_base64: Buffer.from([0xff, 0xd8, seq]).toString('base64') }
    return { stopped: true }
  })
  const client = new HelperClient(port)
  const info = await client.streamStart({ window: 11, fps: 20, edge: 1280, quality: 0.7, idleMs: 5000 })
  assert.deepEqual(info, { stream: 'S1', window: 11, frame: { x: 10, y: 20, width: 640, height: 400 }, width: 1280, height: 800, fps: 20 })
  assert.deepEqual(port.of('stream_start')[0], { window: 11, fps: 20, edge: 1280, quality: 0.7, idle_ms: 5000 })
  const frame = await client.streamFrame('S1', { afterSeq: 0, timeoutMs: 250, cursor: { x: 5, y: 6 } })
  assert.deepEqual([frame.seq, frame.tsMs, [...frame.jpeg]], [1, 1001, [0xff, 0xd8, 1]])
  assert.deepEqual(port.of('stream_frame')[0], { stream: 'S1', after_seq: 0, timeout_ms: 250, cursor: { x: 5, y: 6 } })
  // A crop goes on the wire as the frame-pixel rect it is, beside the cursor in window points.
  await client.streamFrame('S1', { cursor: { x: 5, y: 6 }, crop: { x: 0, y: 0, w: 1250, h: 753 } })
  assert.deepEqual(port.of('stream_frame')[1], { stream: 'S1', timeout_ms: 1000, cursor: { x: 5, y: 6 }, crop: { x: 0, y: 0, w: 1250, h: 753 } })
  await client.streamStop('S1')
  assert.deepEqual(port.of('stream_stop')[0], { stream: 'S1' })
})

test('a window stream is a VlaSurface: frames carry the cursor, a press and release is a click, a moved one a drag', async () => {
  let seq = 0
  const port = new MemoryHelper((op, fields) => {
    if (op === 'stream_start') return { stream: 'S1', window: fields.window, frame: { x: 0, y: 0, width: 640, height: 400 }, width: 1280, height: 800, fps: 15 }
    if (op === 'stream_frame') return { stream: 'S1', seq: ++seq, ts_ms: seq, width: 1280, height: 800, jpeg_base64: Buffer.from([seq]).toString('base64') }
    if (op === 'act') return { method_used: fields.method }
    return {}
  })
  const surface = await HelperVlaSurface.open(new HelperClient(port), { window: 11, lease: 'L1', method: 'event' })
  assert.equal(port.of('stream_start')[0]!.fps, 30, 'frames come at the rate a pointer model runs at')
  assert.deepEqual([surface.width, surface.height], [1280, 800])
  assert.deepEqual([surface.lastAct, surface.tookFocus], [undefined, false])
  assert.deepEqual(surface.mouse, { x: 640, y: 400, left: false, right: false })
  await surface.captureJpeg()
  await surface.captureJpeg()
  // The cursor goes in window points (half the frame pixels here), and with no input sent each read takes the newest frame.
  assert.deepEqual(port.of('stream_frame').map(f => [f.after_seq, f.cursor]), [[0, { x: 320, y: 200 }], [0, { x: 320, y: 200 }]])

  assert.deepEqual([...await surface.applyMouse(200, 100, false, false, 0)], [])
  assert.deepEqual([...await surface.applyMouse(200, 100, true, false, 0)], [])
  assert.equal(port.of('act').length, 0, 'nothing is sent while the button is only down')
  assert.deepEqual([...await surface.applyMouse(202, 101, false, false, 0)], ['left'])
  assert.deepEqual(port.of('act')[0], { act: 'click', window: 11, method: 'event', lease: 'L1', target: { point: { x: 100, y: 50 } } })
  assert.equal(surface.lastAct?.methodUsed, 'event')

  // A drag posted to a background window is dropped by macOS, so it is refused instead of sent and reported as done.
  await surface.applyMouse(100, 100, true, false, 0)
  await surface.applyMouse(400, 300, true, false, 0)
  await assert.rejects(surface.applyMouse(800, 600, false, false, 0), (e: unknown) => refusal('needs_foreground')(e) && (e as ScreenRefusal).retryable === true && /foreground: true/.test((e as Error).message))
  assert.equal(port.of('act').length, 1, 'no drag went to the helper')
  assert.equal(surface.mouse.left, false, 'and the button is not left held')
  // The refused press is forgotten: the next press and release is a click of its own.
  await surface.applyMouse(300, 200, true, false, 0)
  assert.deepEqual([...await surface.applyMouse(300, 200, false, false, 0)], ['left'])
  assert.deepEqual(port.of('act')[1]!.target, { point: { x: 150, y: 100 } })

  await surface.applyMouse(800, 600, false, true, 0)
  assert.deepEqual([...await surface.applyMouse(800, 600, false, false, 2)], ['right'])
  assert.deepEqual(port.of('act').slice(2).map(a => [a.act, a.button ?? null, a.dy ?? null]), [['click', 'right', null], ['scroll', null, -6]])
  await surface.close()
  assert.equal(port.of('stream_stop').length, 1)

  // With the real pointer the same gesture is a drag along the path the model took.
  const fg = await HelperVlaSurface.open(new HelperClient(port), { window: 11, method: 'foreground', fps: 12 })
  assert.equal(port.of('stream_start')[1]!.fps, 12, 'a rate asked for by name is kept')
  await fg.applyMouse(10, 10, true, false, 0)
  await fg.applyMouse(10, 10, false, false, 0)
  assert.deepEqual([port.of('act').at(-1)!.act, port.of('act').at(-1)!.method], ['click', 'foreground'])
  await fg.applyMouse(100, 100, true, false, 0)
  await fg.applyMouse(400, 300, true, false, 0)
  assert.deepEqual([...await fg.applyMouse(800, 600, false, false, 0)], ['left'])
  const drag = port.of('act').at(-1)!
  assert.deepEqual([drag.act, drag.method], ['drag', 'foreground'])
  assert.deepEqual(drag.target, { point: { x: 50, y: 50 } })
  assert.deepEqual(drag.path.at(-1), { point: { x: 400, y: 300 } })
})

/** A pointer model in memory: it answers every request with the rows that are left, as soon as it is asked. */
function pointerModel(rows: VlaRow[] = [[0.5, 0.5, 0, 0, 0], [0.5, 0.5, 1, 0, 0], [0.5, 0.5, 0, 0, 0]], capture?: CaptureRect, minimumHeight = 0) {
  const model = { instructions: [] as string[], observations: [] as VlaObs[], views: [] as CaptureRect[] }
  const connect: VlaConnector = async () => {
    const inbox: Uint8Array[] = []
    let waiter: ((data: Uint8Array) => void) | undefined
    const push = (m: VlaMessage) => { const bytes = encodeVla(m); if (waiter) { const w = waiter; waiter = undefined; w(bytes) } else inbox.push(bytes) }
    return {
      send(data) {
        const m = decodeVla(data)
        if (m.type === 'config') push({ type: 'server_config', protocol_version: 106, control_hz: 1000, image_schedule: { request_stride: 4, images_per_request: 1, image_stride: 1, image_on_every_capture: true }, play: { button_threshold: 0.5, cursor_deadzone: 0, scroll_threshold: 0.5, scroll_gain: 1 }, combine: { name: 'replace', numbers: {} }, allowed_features: [] })
        else if (m.type === 'view') {
          model.views.push(m.wanted)
          push(m.wanted.h < minimumHeight
            ? { type: 'view_refused', reason: 'too short' } : { type: 'view_set', capture: capture ?? m.wanted })
        }
        else if (m.type === 'warmup') push({ type: 'warmup_done' })
        else if (m.type === 'session_begin') push({ type: 'session_ready', session_id: m.session_id })
        else if (m.type === 'session_end') push({ type: 'session_ended', session_id: m.session_id })
        else if (m.type === 'instruction') model.instructions.push(m.text)
        else if (m.type === 'obs') {
          model.observations.push(m)
          push({ type: 'obs_ack', session_id: m.session_id, frame_id: m.frame_id })
          if (m.request) push({ type: 'actions', session_id: m.session_id, rows: m.frame_id < rows.length ? rows.slice(m.frame_id) : [[m.state[0], m.state[1], 0, 0, 0]], first_frame_id: m.frame_id + 1, read_frame_id: m.frame_id, inference_ms: 5 })
        }
      },
      recv: ms => new Promise<Uint8Array>((resolve, reject) => {
        const ready = inbox.shift()
        if (ready) { resolve(ready); return }
        const timer = setTimeout(() => { waiter = undefined; reject(new Error(`no message within ${ms} ms`)) }, ms)
        waiter = data => { clearTimeout(timer); resolve(data) }
      }),
      close() {},
    }
  }
  return { model, connect, vla: new VlaBackend({ endpoints: ['ws://pointer/ws'], connect, healthTimeoutMs: 200, recvTimeoutMs: 500 }) }
}

/** A helper with one window to stream and act on. `onAct` decides each act's reply. */
function streamingHelper(onAct: (fields: Record<string, any>, n: number) => HelperReply) {
  let seq = 0, acts = 0
  return new MemoryHelper((op, fields) => {
    if (op === 'windows') return { windows: [{ window: 11, pid: 1, bundle: 'org.blender', app: 'Blender', title: 'Scene', frame: { x: 0, y: 0, width: 800, height: 600 }, onscreen: true }] }
    if (op === 'stream_start') return { stream: 'S1', window: fields.window, frame: { x: 0, y: 0, width: 800, height: 600 }, width: 800, height: 600, fps: fields.fps }
    if (op === 'stream_frame') return { stream: 'S1', seq: ++seq, ts_ms: seq, width: 800, height: 600, jpeg_base64: '/9j/2Q==' }
    if (op === 'act') return onAct(fields, acts++)
    return {}
  })
}

test('a pointer model result carries what the helper said its act did: the effect, and whether the foreground was taken and given back', async () => {
  const { vla } = pointerModel()
  // In the background: delivered, and the app took no notice.
  const unmoved = streamingHelper(f => ({ method_used: f.method, effect: 'no_effect', took_focus: false }))
  const background = await HelperVlaSurface.open(new HelperClient(unmoved), { window: 11, method: 'event', repaintWaitMs: 1 })
  const ignored = await vla.run(background, 'Click the "Render" button')
  assert.deepEqual([ignored.ok, ignored.outcome, ignored.effect, ignored.tookFocus, 'focusRestored' in ignored], [true, 'released:left', 'no_effect', false, false])
  assert.deepEqual(unmoved.of('act').map(a => [a.act, a.method, a.target]), [['click', 'event', { point: { x: 400, y: 300 } }]])
  assert.equal(background.tookFocus, false)

  // In the foreground: the click changed something, and the window that was in front is in front again.
  const front = streamingHelper(f => ({ method_used: f.method, effect: 'changed', took_focus: true, focus_restored: true }))
  const foreground = await HelperVlaSurface.open(new HelperClient(front), { window: 11, method: 'foreground', repaintWaitMs: 1 })
  const taken = await vla.runSequence(foreground, ['Click "File"', 'Click "Print"'])
  assert.deepEqual(taken.map(r => [r.effect, r.tookFocus, r.focusRestored]), [['changed', true, true], ['changed', true, true]])
  assert.deepEqual([foreground.tookFocus, foreground.lastAct?.effect], [true, 'changed'])

  // Any act that took the foreground counts. An idle instruction explicitly reports
  // no take even on a surface whose earlier instruction took focus.
  const mixed = streamingHelper((f, n) => n === 0 ? { method_used: f.method, effect: 'changed', took_focus: true, focus_restored: false } : { method_used: f.method, effect: 'unknown', took_focus: false })
  const scrolled = pointerModel([[0.5, 0.5, 0, 0, -1], [0.5, 0.5, 0, 0, -1], [0.5, 0.5, 1, 0, 0], [0.5, 0.5, 0, 0, 0]])
  const two = await scrolled.vla.run(await HelperVlaSurface.open(new HelperClient(mixed), { window: 11, method: 'foreground', repaintWaitMs: 1 }), 'Scroll down and click "Next"')
  assert.deepEqual(mixed.of('act').map(a => a.act), ['scroll', 'scroll', 'click'])
  assert.deepEqual([two.effect, two.tookFocus, two.focusRestored], ['unknown', true, null])
  const still = pointerModel([[0.5, 0.5, 0, 0, 0]])
  const idle = await still.vla.runSequence(foreground, ['Look at the page'], { timeoutMs: 15 })
  assert.deepEqual([idle[0]!.outcome, 'effect' in idle[0]!, idle[0]!.tookFocus, idle[0]!.focusRestored], ['timeout', false, false, null])
})

test('a pointer model that drags in a background window is refused as needs_foreground, and the endpoint stays in service', async () => {
  const { vla } = pointerModel([[0.1, 0.1, 0, 0, 0], [0.1, 0.1, 1, 0, 0], [0.5, 0.5, 1, 0, 0], [0.8, 0.8, 1, 0, 0], [0.8, 0.8, 0, 0, 0]])
  const helper = streamingHelper(f => ({ method_used: f.method }))
  const background = await HelperVlaSurface.open(new HelperClient(helper), { window: 11, method: 'event' })
  await assert.rejects(vla.run(background, 'Drag the cube to the shelf'), (e: unknown) => refusal('needs_foreground')(e) && (e as ScreenRefusal).retryable === true)
  assert.equal(helper.of('act').length, 0, 'nothing was posted to the window')
  assert.equal(background.mouse.left, false)
  assert.deepEqual([vla.status().endpoints[0]!.circuit, vla.status().endpoints[0]!.failures], ['closed', 0], 'the surface refused, not the server')
  // The same instruction with the real pointer is a drag from where the model pressed to where it let go.
  const foreground = await HelperVlaSurface.open(new HelperClient(helper), { window: 11, method: 'foreground' })
  assert.equal((await vla.run(foreground, 'Drag the cube to the shelf')).outcome, 'released:left')
  assert.deepEqual(helper.of('act').map(a => [a.act, a.method, a.target, a.path.at(-1)]), [['drag', 'foreground', { point: { x: 80, y: 60 } }, { point: { x: 640, y: 480 } }]])
})

test('the router takes a pointer model click that changed nothing as a failure, so the next route runs', async () => {
  // The app ignores every background event and answers the real pointer.
  const deaf = streamingHelper(f => f.method === 'foreground' ? { method_used: 'foreground', effect: 'changed', took_focus: true, focus_restored: true } : { method_used: f.method, effect: 'no_effect' })
  const { model, vla } = pointerModel()
  const router = new IntentRouter(new CapabilityRegistry({ helper: deaf, vla }))
  const pinned = await router.click(11, { point: { x: 40, y: 30 }, description: 'the Render button' }, { strategy: 'vla' })
  assert.deepEqual([pinned.ok, pinned.error?.code, pinned.triedBackends], [false, 'no_effect', ['vla']])
  assert.match(pinned.error!.message, /changed nothing/)
  assert.deepEqual([pinned.error!.detail?.effect, (pinned.error!.detail?.vla as { effect: string }[])[0]!.effect], ['no_effect', 'no_effect'])
  assert.deepEqual(model.instructions, ['Click the Render button'])

  // Left to choose, the router goes on past it, here to plain events.
  const routed = await router.click(11, { point: { x: 40, y: 30 }, description: 'the Render button' })
  assert.deepEqual(routed.attempts.map(a => [a.backend, a.code ?? 'ok']).slice(0, 2), [['vla', 'no_effect'], ['window_event', 'ok']])
  assert.equal(routed.ok, true)

  // A drag the model did with the real pointer: the result says what it did and that the foreground was taken.
  const dragging = pointerModel([[0.1, 0.1, 0, 0, 0], [0.1, 0.1, 1, 0, 0], [0.8, 0.8, 1, 0, 0], [0.8, 0.8, 0, 0, 0]])
  const front = new IntentRouter(new CapabilityRegistry({ helper: deaf, vla: dragging.vla }))
  const drag = await front.drag(11, 'the cube', 'the shelf')
  assert.deepEqual([drag.ok, drag.backendUsed, drag.detail?.effect, drag.detail?.tookFocus], [true, 'vla+foreground', 'changed', true])
  // And one that changed nothing there either is not a success: the plain foreground drag is tried after it.
  const dead = streamingHelper(f => ({ method_used: f.method, effect: 'no_effect', took_focus: true, focus_restored: true }))
  const last = await new IntentRouter(new CapabilityRegistry({ helper: dead, vla: dragging.vla })).drag(11, 'the cube', 'the shelf')
  assert.deepEqual(last.attempts.map(a => [a.backend, a.code ?? 'ok']), [['vla+foreground', 'no_effect'], ['foreground', 'not_found']])
  assert.deepEqual(last.triedBackends, ['vla+foreground', 'foreground'])
})

test('a window stream cut to a capture rect crops its frames and nothing else: the cursor and every act keep whole-frame places', async () => {
  let seq = 0, latest = 1
  const port = new MemoryHelper((op, fields) => {
    if (op === 'stream_start') return { stream: 'S1', window: fields.window, frame: { x: 0, y: 0, width: 640, height: 400 }, width: 1280, height: 800, fps: 15 }
    if (op === 'stream_frame') {
      if (fields.after_seq >= latest) throw new ScreenRefusal('timeout', 'no newer window frame', { retryable: true })
      return { stream: 'S1', seq: latest, ts_ms: ++seq, width: fields.crop?.w ?? 1280, height: fields.crop?.h ?? 800, jpeg_base64: 'AQ==' }
    }
    if (op === 'act') return { method_used: fields.method }
    return {}
  })
  const surface = await HelperVlaSurface.open(new HelperClient(port), { window: 11, lease: 'L1', repaintWaitMs: 5 })
  const rect = { x: 30, y: 0, w: 1250, h: 753 }
  surface.setCaptureRect(rect)
  assert.deepEqual([surface.width, surface.height], [1280, 800], 'the surface is still the whole frame')
  await surface.captureJpeg()
  assert.deepEqual(port.of('stream_frame')[0], { stream: 'S1', after_seq: 0, timeout_ms: 1000, cursor: { x: 320, y: 200 }, crop: rect })

  // A click at a whole-frame pixel goes to the same window point it always did, and the cursor is drawn there.
  await surface.applyMouse(1260, 700, true, false, 0)
  await surface.applyMouse(1260, 700, false, false, 0)
  assert.deepEqual(port.of('act')[0]!.target, { point: { x: 630, y: 350 } })
  // The read that waits for a repaint after input is cropped as well, and so is the one that follows its timeout.
  await surface.captureJpeg()
  assert.deepEqual(port.of('stream_frame').slice(1).map(f => [f.after_seq, f.cursor, f.crop]), [[1, { x: 630, y: 350 }, rect], [0, { x: 630, y: 350 }, rect]])

  surface.setCaptureRect(undefined)
  await surface.captureJpeg()
  assert.equal('crop' in port.of('stream_frame').at(-1)!, false, 'cleared, the whole frame comes back')
})

test('a pointer moving over a window that never repaints gets its frame at once; after input the read waits briefly for a repaint', async () => {
  // Like the helper: a frame is answered only when its seq is past after_seq, else a timeout once timeout_ms has gone by.
  let latest = 1
  const waited: number[] = []
  const port = new MemoryHelper(async (op, fields) => {
    if (op === 'stream_start') return { stream: 'S1', window: fields.window, frame: { x: 0, y: 0, width: 640, height: 400 }, width: 1280, height: 800, fps: 15 }
    if (op === 'stream_frame') {
      if (latest > fields.after_seq) return { stream: 'S1', seq: latest, ts_ms: latest, width: 1280, height: 800, jpeg_base64: Buffer.from([latest]).toString('base64') }
      waited.push(fields.timeout_ms)
      throw new ScreenRefusal('timeout', 'no newer window frame', { retryable: true })
    }
    if (op === 'act') return { method_used: fields.method }
    return {}
  })
  const surface = await HelperVlaSurface.open(new HelperClient(port), { window: 11, repaintWaitMs: 40 })
  await surface.captureJpeg()
  for (const x of [100, 200, 300]) {
    await surface.applyMouse(x, 100, false, false, 0)
    assert.deepEqual([...await surface.captureJpeg()], [1], 'the still window\'s frame, with no wait')
  }
  assert.deepEqual(port.of('stream_frame').at(-1)!.cursor, { x: 150, y: 50 })
  assert.deepEqual(waited, [], 'pointer moves alone never wait for a repaint')

  // A click the window does not repaint for: one short wait, then the newest frame.
  await surface.applyMouse(300, 100, true, false, 0)
  await surface.applyMouse(300, 100, false, false, 0)
  assert.deepEqual([...await surface.captureJpeg()], [1])
  assert.deepEqual(waited, [40])
  // A click the window does repaint for: the newer frame.
  await surface.applyMouse(300, 100, true, false, 0)
  await surface.applyMouse(300, 100, false, false, 0)
  latest = 2
  assert.deepEqual([...await surface.captureJpeg()], [2])
  assert.deepEqual(port.of('stream_frame').at(-1)!.after_seq, 1)
  assert.deepEqual(waited, [40])
})

// AX

const TREE = [
  'e1 AXWindow "Inbox" (40 elements, 12 actionable)',
  '  e2 AXToolbar ""',
  '    e3 AXButton "Save" press 10,20 80x24',
  '    e4 AXButton "Save As…" press 100,20 80x24',
  '    e5 AXTextField "Subject" value="Hello \'world\' \\" focused 10,60 300x24',
  '  e6 AXStaticText "Saved drafts"',
  '… 3 more elements not listed; scroll, or use query or ref',
].join('\n')

test('the tree text parses into nodes and matching prefers exact labels', () => {
  const nodes = parseAxText(TREE)
  assert.deepEqual(nodes.map(n => [n.ref, n.role, n.label, n.depth]), [['e1', 'AXWindow', 'Inbox', 0], ['e2', 'AXToolbar', '', 1], ['e3', 'AXButton', 'Save', 2], ['e4', 'AXButton', 'Save As…', 2], ['e5', 'AXTextField', 'Subject', 2], ['e6', 'AXStaticText', 'Saved drafts', 1]])
  // As the helper writes a field that holds Hello "world" \: its quotes single, and a backslash as it is.
  assert.equal(nodes[4]!.value, 'Hello \'world\' \\')
  assert.deepEqual(matchAxNodes(nodes, { name: 'save' }).map(n => n.ref), ['e3'])
  assert.deepEqual(matchAxNodes(nodes, { name: 'Save As' }).map(n => n.ref), ['e4'], 'a trailing ellipsis does not matter')
  assert.deepEqual(matchAxNodes(nodes, { text: 'sav' }).map(n => n.ref), ['e3', 'e4', 'e6'])
  assert.deepEqual(matchAxNodes(nodes, { role: 'button' }).map(n => n.ref), ['e3', 'e4'])
  assert.deepEqual(matchAxNodes(nodes, { role: 'AXTextField', name: 'Subject' }).map(n => n.ref), ['e5'])
  assert.deepEqual(matchAxNodes(nodes, { name: 'Delete' }), [])
  assert.deepEqual(matchAxNodes(nodes, {}), [])
})

test('full goes only to a helper whose hello says it reads it, and the count of cut texts comes back', async () => {
  const port = new MemoryHelper(op => op === 'ax_tree' ? { text: 'e1 AXStaticText "Sailing times"\n', refs: 1, truncated: false, window: 11, clipped: 2 } : {})
  const client = new HelperClient(port)
  // A helper reads only the fields it knows, so one from before full would cut every text as it always did.
  await assert.rejects(client.axTree({ window: 11, full: true }), (e: unknown) =>
    refusal('unavailable')(e) && (e as ScreenRefusal).retryable === false && (e as ScreenRefusal).detail?.reason === 'full_unsupported' && (e as ScreenRefusal).detail?.helperVersion === '1.0.0')
  assert.equal(port.of('ax_tree').length, 0)
  const plain = await client.axTree({ window: 11 })
  assert.equal(plain.clipped, 2)
  assert.deepEqual(port.of('ax_tree')[0], { window: 11 })
  port.hello = { ...port.hello, capabilities: { skylight_post: true, ax_full_text: true } }
  await client.axTree({ window: 11, full: true, query: 'sailing', skeleton: true })
  assert.deepEqual(port.of('ax_tree')[1], { window: 11, query: 'sailing', skeleton: true, full: true })
  // A helper from before the count says nothing, and nothing is made up here.
  const old = new HelperClient(new MemoryHelper(op => op === 'ax_tree' ? { text: '', refs: 0, truncated: false, window: 11 } : {}))
  assert.equal('clipped' in await old.axTree({ window: 11 }), false)
})

test('borrowFocus goes only to a helper whose hello says it reads it, and only when it is true', async () => {
  const port = new MemoryHelper(op => op === 'act' ? { method_used: 'ax_focus_key', effect: 'changed', took_focus: true, focus_restored: true } : {})
  const client = new HelperClient(port)
  const click = { act: 'click' as const, window: 11, lease: 'L1', target: { ref: 'e1' } }
  // A helper reads only the fields it knows, so one from before borrow_focus would send the click without it, and
  // that click would pass for the one that was asked for.
  await assert.rejects(client.act({ ...click, borrowFocus: true }), (e: unknown) =>
    refusal('unavailable')(e) && (e as ScreenRefusal).retryable === false && (e as ScreenRefusal).detail?.reason === 'borrow_focus_unsupported' && (e as ScreenRefusal).detail?.helperVersion === '1.0.0'
      && /older than borrowFocus and would drop it, so nothing was sent\. Update the app, or send the click without it$/.test((e as ScreenRefusal).message))
  assert.equal(port.of('act').length, 0)
  // Without the word, or with false, no helper is sent it.
  await client.act(click)
  await client.act({ ...click, borrowFocus: false })
  assert.deepEqual(port.of('act'), [click, click])
  port.hello = { ...port.hello, capabilities: { skylight_post: true, borrow_focus: true } }
  const borrowed = await client.act({ ...click, borrowFocus: true })
  assert.deepEqual(port.of('act')[2], { ...click, borrow_focus: true })
  assert.deepEqual([borrowed.methodUsed, borrowed.tookFocus, borrowed.focusRestored], ['ax_focus_key', true, true])
  await client.act({ ...click, borrowFocus: false })
  assert.deepEqual(port.of('act')[3], click, 'false is not sent to a helper that reads it either')
})

test('cut texts are counted from the text of a helper that did not count them', () => {
  const label = 'quay/'.repeat(16), value = 'pier/'.repeat(12)
  assert.equal(countCutTexts(`e1 AXStaticText "${label}…"\n  e2 AXTextArea "${label}…" value="${value}…" menu\n`), 3)
  assert.equal(countCutTexts(`e1 AXStaticText "${label}"\ne2 AXTextField "Path" value="${value}"\n`), 0)
  assert.equal(countCutTexts('e3 AXMenuItem "Save As…" press\n… 1 more rows omitted; use query or maxBytes\n'), 0, 'its own ellipsis, and a note')
  assert.equal(countCutTexts(`e4 AXStaticText "${label.slice(1)}…"\ne5 AXTextField "" value="${label}…"\n`), 0, 'not cut at the width')
  assert.equal(countCutTexts(`e6 AXStaticText "${'🍊'.repeat(80)}…"\n`), 1, 'the width is in characters as a person counts them')
})

test('the part of a cut text a search matched is a part of its own, never the label or the value', async () => {
  const start = 'Sailing times for this week. '.repeat(3).slice(0, 80)
  const text = `e9 AXStaticText "${start}…" match="…ask the deckhand for a 'late return' stamp before six…"\ne5 AXTextField "Late return:" value="${'pier/'.repeat(12)}…" match="…stamp the late return here…" confirm\n… 2 texts cut short\n`
  const nodes = parseAxText(text)
  assert.deepEqual(nodes.map(n => [n.ref, n.label, n.value]), [['e9', `${start}…`, undefined], ['e5', 'Late return:', `${'pier/'.repeat(12)}…`]], 'the note is no element, and the part is neither text')
  // A name is matched against the start a line shows, as it was before a line could carry the part.
  assert.deepEqual(matchAxNodes(nodes, { text: 'late return' }).map(n => n.ref), ['e5'])
  assert.deepEqual(matchAxNodes(nodes, { text: 'deckhand' }).map(n => n.ref), [])
  assert.equal(countCutTexts(text), 2)
  // On the wire only when a read asks for it.
  const port = new MemoryHelper(op => op === 'ax_tree' ? { text, refs: 2, truncated: false, window: 11, clipped: 2 } : {})
  const client = new HelperClient(port)
  await client.axTree({ window: 11, query: 'late return', excerpt: true })
  await client.axTree({ window: 11, query: 'late return', excerpt: false })
  await new AxBackend(client).findAll(11, { text: 'late return' })
  assert.deepEqual(port.of('ax_tree').map(f => f.excerpt), [true, undefined, undefined])
})

test('the size after a text a full read cut is a part of its own: the line parses as before and its flags are still read', () => {
  const start = 'Line 1 of the sailing log: the ferry left pier 4 on time. Line 2 of the sailing log.'
  const text = `e2 AXTextArea "" value="${start}…" valueBytes=14875 match="…see the deck notes for berth six…" menu disabled @0,40 800×400\n`
    + `e7 AXTextField "${'Departures board. '.repeat(6)}…" value="pier/4" labelBytes=900 confirm focused\n… 2 texts cut short\n`
  const nodes = parseAxText(text)
  assert.deepEqual(nodes.map(n => [n.ref, n.value, n.disabled === true]), [['e2', `${start}…`, true], ['e7', 'pier/4', false]])
  assert.ok(nodes[1]!.rest.split(' ').includes('focused'))
  // The size and the part are no text of the element: a name does not match them.
  assert.deepEqual(matchAxNodes(nodes, { text: 'deck notes' }).map(n => n.ref), [])
  assert.deepEqual(matchAxNodes(nodes, { text: '14875' }).map(n => n.ref), [])
  assert.deepEqual(matchAxNodes(nodes, { text: 'pier/4' }).map(n => n.ref), ['e7'])
  // The closing line is the count alone. It is no element at any count, alone or under a listing, and no name finds it.
  for (const n of [1, 2, 40, 1200]) {
    const note = `… ${n} text${n === 1 ? '' : 's'} cut short\n`
    assert.deepEqual(parseAxText(note), [], note)
    const under = parseAxText(`e1 AXButton "Board" press\n${note}`)
    assert.deepEqual(under.map(node => node.ref), ['e1'], note)
    assert.deepEqual(matchAxNodes(under, { text: 'cut short' }), [], note)
  }
})

test('a line marked offscreen parses as outside the visible part of the window', () => {
  const nodes = parseAxText([
    'e1 AXWebArea "Timetable"',
    '  e2 AXHeading "Sailings"',
    '  e3 AXButton "Send order" press offscreen @20,860 120×24',
    '  e4 AXStaticText "The offscreen berth" value="offscreen"',
    'e5 AXLink "Fares" press disabled offscreen in Dialog "Notice"',
    '… at least 3 more elements out of view; scroll, or read with offscreen',
  ].join('\n'))
  assert.deepEqual(nodes.map(n => [n.ref, n.offscreen ?? false]), [['e1', false], ['e2', false], ['e3', true], ['e4', false], ['e5', true]],
    'the mark is a bare word, not a label or a value that says so, and the note is no element')
  assert.deepEqual([nodes[4]!.disabled, nodes[4]!.surface], [true, 'dialog'], 'the marks beside it read as before')
  assert.deepEqual(matchAxNodes(nodes, { name: 'Send order' }).map(n => [n.ref, n.offscreen]), [['e3', true]])
})

test('the words for the state an element is in are parts of their own: the line parses as before and no name matches them', () => {
  const nodes = parseAxText([
    'e1 AXOutline "Files" @0,40 400×400',
    '  e2 AXRow "docs" press expanded @0,40 400×20',
    '  e3 AXRow "guide.md" press disabled focused selected level=1 offscreen @0,60 400×20',
    '  e4 AXRow "archive" press collapsed @0,80 400×20',
    '  e5 AXRow "" selected',
    '    e6 AXCell "tides.txt"',
    'e7 AXMenuItem "Wrap to Page" [shift+cmd+w] cancel,press,pick checked',
    'e8 AXMenuItem "tides.txt" cancel,press,pick mark="•" in Menu "Window"',
    'e9 AXDockItem "Notes" press,menu running',
    'e10 AXStaticText "selected" value="expanded level=3 checked running"',
  ].join('\n'))
  assert.deepEqual(nodes.map(n => [n.ref, n.role, n.label, n.depth]), [
    ['e1', 'AXOutline', 'Files', 0], ['e2', 'AXRow', 'docs', 1], ['e3', 'AXRow', 'guide.md', 1], ['e4', 'AXRow', 'archive', 1], ['e5', 'AXRow', '', 1],
    ['e6', 'AXCell', 'tides.txt', 2], ['e7', 'AXMenuItem', 'Wrap to Page', 0], ['e8', 'AXMenuItem', 'tides.txt', 0], ['e9', 'AXDockItem', 'Notes', 0],
    ['e10', 'AXStaticText', 'selected', 0],
  ])
  // What was read from a line before is read now: its value, the two flags and the surface it is in.
  assert.deepEqual(nodes.filter(n => n.value !== undefined).map(n => [n.ref, n.value]), [['e10', 'expanded level=3 checked running']], 'a mark is not a value')
  assert.deepEqual(nodes.filter(n => n.disabled || n.offscreen).map(n => [n.ref, n.disabled, n.offscreen]), [['e3', true, true]])
  assert.deepEqual(nodes.filter(n => n.surface).map(n => [n.ref, n.surface]), [['e8', 'menu']])
  // The words are bare ones after the quoted parts, where a reader of the line finds them.
  const words = (ref: string) => nodes.find(n => n.ref === ref)!.rest.replace(/"[^"]*"/g, '').split(/\s+/).filter(Boolean)
  assert.deepEqual(words('e3'), ['press', 'disabled', 'focused', 'selected', 'level=1', 'offscreen', '@0,60', '400×20'])
  assert.deepEqual(words('e5'), ['selected'])
  assert.deepEqual(words('e8'), ['cancel,press,pick', 'mark=', 'in', 'Menu'])
  assert.deepEqual(words('e10').filter(w => ['selected', 'expanded', 'checked', 'running'].includes(w)), [], 'a label or a value that says a state is not one')
  // A state is no text of the element: a name finds the label and the value that say the word, and nothing for being in the state.
  assert.deepEqual(matchAxNodes(nodes, { text: 'selected' }).map(n => n.ref), ['e10'])
  assert.deepEqual(matchAxNodes(nodes, { text: 'checked' }).map(n => n.ref), ['e10'])
  for (const word of ['collapsed', 'level=1', 'mark', '•']) assert.deepEqual(matchAxNodes(nodes, { text: word }), [], word)
  // A row listed for its state has no name, so it stands in the way of none: the cell under it is still the one of that name.
  assert.deepEqual(matchAxNodes(nodes, { name: 'tides.txt' }).map(n => n.ref).sort(), ['e6', 'e8'])
  assert.deepEqual(bestAxNodes(nodes, { name: 'tides.txt', role: 'AXCell' }).map(n => n.ref), ['e6'])
})

test('offscreen and in go only to a helper whose hello says it reads them, and the count of what lies outside comes back', async () => {
  const port = new MemoryHelper(op => op === 'ax_tree' ? { text: 'e1 AXHeading "Sailings"\n', refs: 1, truncated: false, window: 11, offscreen: 5 } : {})
  const client = new HelperClient(port)
  const unsupported = (reason: string, words: RegExp) => (e: unknown) => {
    const r = e as ScreenRefusal
    return refusal('unavailable')(e) && r.retryable === false && r.detail?.reason === reason && r.detail?.helperVersion === '1.0.0' && words.test(r.message)
  }
  // A helper reads only the fields it knows: one from before these would read the visible part, or the whole window, and say nothing.
  await assert.rejects(client.axTree({ window: 11, offscreen: true }), unsupported('offscreen_unsupported', /only the visible part.*[Ss]croll/))
  await assert.rejects(client.axTree({ window: 11, in: 'web' }), unsupported('in_unsupported', /whole window/))
  assert.equal(port.of('ax_tree').length, 0)
  const plain = await client.axTree({ window: 11 })
  assert.equal(plain.offscreen, 5)
  assert.deepEqual(port.of('ax_tree')[0], { window: 11 })
  port.hello = { ...port.hello, capabilities: { skylight_post: true, ax_offscreen: true, ax_web_scope: true } }
  await client.axTree({ window: 11, offscreen: true, in: 'web', query: 'sailing' })
  assert.deepEqual(port.of('ax_tree')[1], { window: 11, query: 'sailing', offscreen: true, in: 'web' })
  // Nothing outside the window, or a helper that does not count it: nothing is made up here.
  const none = new HelperClient(new MemoryHelper(op => op === 'ax_tree' ? { text: '', refs: 0, truncated: false, window: 11, offscreen: 0 } : {}))
  assert.equal('offscreen' in await none.axTree({ window: 11 }), false)
})

test('a read of a browser window without its page carries why, and its closing line is no element', async () => {
  const toolbar = 'e2 AXButton "Back" press @6,46 34×34\ne7 AXTextField "Address and search bar" value="ferry.example/timetable" press @194,51 823×24\n'
  const asked = '… no page in this read: Ferry Desk was not giving its pages to accessibility and has been asked for them; read again\n'
  const hidden = "… no page in this read: other windows cover this window, and Ferry Desk does not build a page's accessibility tree while its window is not showing; show part of the window, or read the page over DevTools\n"
  let reply: Record<string, unknown> = {}
  const port = new MemoryHelper(op => op === 'ax_tree' ? { refs: 2, truncated: false, window: 11, generation: 4, ...reply } : {})
  const client = new HelperClient(port)

  // The helper asked the app again and the page had not come when its wait ended: the same read may find it.
  reply = { text: toolbar + asked, no_page: { reason: 'page_asked', retryable: true } }
  const again = await client.axTree({ window: 11 })
  assert.deepEqual(again.noPage, { reason: 'page_asked', retryable: true })
  assert.equal(again.truncated, false, 'what the read lists is all the tree has')
  // The window is covered: the same read would find the same, and the windows over it are named.
  reply = { text: toolbar + hidden, no_page: { reason: 'page_hidden', retryable: false, occluded_by: [31, 32] } }
  assert.deepEqual((await client.axTree({ window: 11 })).noPage, { reason: 'page_hidden', retryable: false, occludedBy: [31, 32] })
  // Not on screen at all: nothing covers it.
  reply = { text: toolbar + hidden, no_page: { reason: 'page_hidden', retryable: false } }
  assert.deepEqual((await client.axTree({ window: 11 })).noPage, { reason: 'page_hidden', retryable: false })
  // A helper from before this, a window that has its page, and a reply that names no reason: nothing is made up.
  for (const said of [{}, { no_page: null }, { no_page: {} }, { no_page: { retryable: true } }, { no_page: 'page_hidden' }]) {
    reply = { text: toolbar, ...said }
    assert.equal('noPage' in await client.axTree({ window: 11 }), false, JSON.stringify(said))
  }
  // Only window numbers count as what covers it, and only a true counts as retryable.
  reply = { text: toolbar + hidden, no_page: { reason: 'page_hidden', retryable: 'no', occluded_by: [31, 'x', -2, 0, 32.5] } }
  assert.deepEqual((await client.axTree({ window: 11 })).noPage, { reason: 'page_hidden', retryable: false, occludedBy: [31] })

  // Each closing line is a note. It is no element, and no name finds it: not the app's, and not a word of it.
  for (const note of [asked, hidden]) {
    assert.deepEqual(parseAxText(note), [], note)
    assert.deepEqual(parseAxText(toolbar + note).map(n => n.ref), ['e2', 'e7'], note)
    for (const text of ['Ferry Desk', 'page', 'DevTools', 'accessibility']) assert.deepEqual(matchAxNodes(parseAxText(toolbar + note), { text }), [], `${text}: ${note}`)
    assert.equal(countCutTexts(toolbar + note), 0, 'its ellipsis is not a cut text')
  }
  // What such a read does list is found by name as ever.
  reply = { text: toolbar + hidden, no_page: { reason: 'page_hidden', retryable: false } }
  assert.equal((await new AxBackend(client).find(11, { name: 'Back' }))?.ref, 'e2')
})

test('a lookup asks a read for the most it gives: a name that many elements hold is listed past sixteen kilobytes of them, to the one that has it whole', async () => {
  // A window where 300 lines of a list hold the words, and the button of that very name comes after them in the tree.
  const texts = Array.from({ length: 300 }, (_, i) => `e${i + 2} AXStaticText "Send order ${String(i + 1).padStart(3, '0')} of the morning sailing" @20,${60 + i * 2} 320×18`)
  const button = 'e400 AXButton "Send order" press @20,700 120×24'
  const lines = ['e1 AXWindow "Orders"', ...texts, button]
  const bytes = (text: string) => Buffer.byteLength(text)
  const whole = lines.join('\n') + '\n'
  assert.ok(bytes(whole) > 16 * 1024 && bytes(whole) < 64 * 1024, 'the scene: more than sixteen kilobytes of matches, and less than the most a read gives')
  // A helper that lists whole lines up to the bytes it was asked for, and says when it left some out.
  const port = new MemoryHelper((op, f) => {
    if (op !== 'ax_tree') return {}
    let text = ''
    for (const line of lines) { if (bytes(text) + bytes(line) + 1 > Number(f.max_bytes)) break; text += line + '\n' }
    return { text, refs: text.split('\n').length - 1, truncated: text !== whole, window: 11 }
  })
  const ax = new AxBackend(new HelperClient(port))
  // The button is the one element of that very name, and a control: it is what the name means, and it is found.
  const hit = await ax.only(11, { name: 'Send order' })
  assert.deepEqual([hit && 'ref' in hit ? hit.ref : hit, port.of('ax_tree').map(t => [t.query, t.max_bytes])], ['e400', [['Send order', 65536]]])
  // A read of a quarter of that ends among the texts: it lists none of the button, and says that it was cut short.
  const quarter = await port.request('ax_tree', { window: 11, query: 'Send order', max_bytes: 16 * 1024 })
  assert.deepEqual([quarter.truncated, String(quarter.text).includes('e400')], [true, false])
})

test('a search that finds nothing in view looks once past it, for a caller that can act on what is there', async () => {
  const below = 'e9 AXButton "Send order" press offscreen @20,860 120×24\n'
  const note = '… at least 5 elements out of view not searched; scroll, or search with offscreen\n'
  let visible: boolean | 'unsaid' | ScreenRefusal = true, effect: string | undefined
  const port = new MemoryHelper((op, f) => {
    if (op === 'act') { if (visible instanceof ScreenRefusal) throw visible; return { method_used: 'ax', ...(effect ? { effect } : {}), ...(visible === 'unsaid' ? {} : { visible }) } }
    if (f.offscreen) return { text: f.query === 'Send order' ? below : '', refs: f.query === 'Send order' ? 1 : 0, truncated: false, window: 11 }
    if (f.query === 'Sailings') return { text: 'e2 AXHeading "Sailings"\n', refs: 1, truncated: false, window: 11, offscreen: 5 }
    // An older helper, and a window with nothing outside it, send no count.
    return { text: f.query === 'Nowhere' ? '' : note, refs: 0, truncated: false, window: 11, ...(f.query === 'Nowhere' ? {} : { offscreen: 5 }) }
  })
  // A helper that counts what it left outside the window also reads there when asked: its hello says so.
  port.hello = { ...port.hello, capabilities: { skylight_post: true, ax_offscreen: true } }
  const ax = new AxBackend(new HelperClient(port))
  // In view: one read, as before.
  assert.deepEqual((await ax.findAll(11, { name: 'Sailings' }, { offscreen: true })).map(n => [n.ref, n.offscreen ?? false]), [['e2', false]])
  assert.equal(port.of('ax_tree').length, 1)
  // Not in view, and the read left elements outside it: one more read, past the visible part.
  port.calls = []
  assert.deepEqual((await ax.findAll(11, { name: 'Send order' }, { offscreen: true })).map(n => [n.ref, n.offscreen]), [['e9', true]])
  assert.deepEqual(port.of('ax_tree').map(t => [t.query, t.offscreen ?? false, t.maxBytes ?? t.max_bytes]), [['Send order', false, 65536], ['Send order', true, 65536]])
  assert.equal((await ax.find(11, { name: 'Send order' }, { offscreen: true }))?.ref, 'e9')
  // A caller that asks what is on screen, such as the check after a scroll step, does not look past it.
  port.calls = []
  assert.deepEqual(await ax.findAll(11, { name: 'Send order' }), [])
  assert.deepEqual(await ax.findAll(11, { name: 'Send order' }, { fresh: true }), [])
  assert.equal(port.of('ax_tree').length, 2)
  // Nothing was left outside the window: there is nothing more to read.
  port.calls = []
  assert.deepEqual(await ax.findAll(11, { name: 'Nowhere' }, { offscreen: true }), [])
  assert.equal(port.of('ax_tree').length, 1)

  // Bringing a hit into view: shown only when the helper says it is in the window afterwards.
  port.calls = []
  assert.equal(await ax.reveal(11, 'e9', 'L1'), 'shown')
  assert.deepEqual(port.of('act'), [{ act: 'action', window: 11, target: { ref: 'e9' }, name: 'scroll_to', method: 'ax', lease: 'L1' }])
  // The app took the scroll and the element is still outside: that is not the same as one that could not be asked.
  visible = false
  assert.equal(await ax.reveal(11, 'e9'), 'away', 'no scroll reaches it')
  effect = 'no_effect'
  assert.equal(await ax.reveal(11, 'e9'), 'away', 'it did not move')
  // It moved and is not in view yet: a scroll does reach it, and a page that scrolls slowly is still bringing it.
  effect = 'changed'
  assert.equal(await ax.reveal(11, 'e9'), 'unsure', 'on its way')
  effect = undefined
  visible = 'unsaid'
  assert.equal(await ax.reveal(11, 'e9'), 'unsure', 'the frames could not say')
  // What the helper's `failed` comes through as.
  visible = refusalFromHelper({ error: 'failed', detail: 'link cannot scroll itself into view (no AXScrollToVisible); scroll its container instead', retryable: false, reason: 'unsupported_action' })
  assert.equal(await ax.reveal(11, 'e9'), 'stayed', 'an element that cannot scroll itself stays where it is')
  visible = new ScreenRefusal('not_leased', 'window 11 is not held')
  await assert.rejects(ax.reveal(11, 'e9'), refusal('not_leased'), 'anything else is the act\'s own failure')

  // A caller that tracks what a scroll does to its pictures says how it reads such a failure. The same refusal is an
  // element that stayed where that reading says nothing was sent, and a scroll that may have gone where it does
  // not. It is asked with the refusal, and only for the helper's own failure.
  const asked: unknown[] = []
  visible = refusalFromHelper({ error: 'failed', detail: 'scrolltovisible failed (AXError -25204); it may have happened, so read the element before retrying', retryable: false, input_sent: true })
  assert.equal(await ax.reveal(11, 'e9', undefined, undefined, refused => { asked.push(refused); return true }), 'maybe', 'the scroll may have gone')
  assert.equal(await ax.reveal(11, 'e9', undefined, undefined, () => false), 'stayed', 'nothing was sent')
  assert.equal(await ax.reveal(11, 'e9'), 'stayed', 'with no reading, as before')
  assert.deepEqual(asked, [visible])
  visible = new ScreenRefusal('not_leased', 'window 11 is not held')
  await assert.rejects(ax.reveal(11, 'e9', undefined, undefined, () => { throw new Error('the reading is not asked') }), refusal('not_leased'))
})

// A menu bar as the helper prints it whole. "Column" stands in two menus, and "Standard" twice in one.
const BAR = [
  'm1 AXMenuBarItem "Apple" cancel,press,pick',
  '  m2 AXMenu "Apple" cancel',
  '    m3 AXMenuItem "Restart…" cancel,press,pick',
  'm10 AXMenuBarItem "File" cancel,press,pick',
  '  m11 AXMenu "File" cancel',
  '    m12 AXMenuItem "Print" [cmd+p] cancel,press,pick',
  '    m13 AXMenuItem "Print…" [alt+cmd+p] cancel,press,pick',
  '    m14 AXMenuItem "Export" cancel,press,pick',
  '      m15 AXMenu "Export" cancel',
  '        m16 AXMenuItem "PNG" cancel,press,pick',
  '    m17 AXMenuItem "Export Timetable As..." cancel,press,pick',
  '    m18 AXMenuItem "Export Fares As..." cancel,press,pick',
  'm20 AXMenuBarItem "Insert" cancel,press,pick',
  '  m21 AXMenu "Insert" cancel',
  '    m22 AXMenuItem "Chart" cancel,press,pick',
  '      m23 AXMenu "Chart" cancel',
  '        m24 AXMenuItem "Column" cancel,press,pick',
  '        m25 AXMenuItem "Line" cancel,press,pick',
  'm30 AXMenuBarItem "Format" cancel,press,pick',
  '  m31 AXMenu "Format" cancel',
  '    m32 AXMenuItem "Cells…" [cmd+1] cancel,press,pick',
  '    m33 AXMenuItem "Column" cancel,press,pick',
  '      m34 AXMenu "Column" cancel',
  '        m35 AXMenuItem "Width…" cancel,press,pick',
  '        m36 AXMenuItem "AutoFit Selection" cancel,press,pick',
  '    m37 AXMenuItem "Row Height" cancel,press,pick',
  '      m38 AXMenu "Row Height" cancel',
  '        m39 AXMenuItem "Standard" cancel,press,pick',
  '        m40 AXMenuItem "Tall" cancel,press,pick',
  '        m41 AXMenuItem "Standard" cancel,press,pick',
].join('\n')

/** A helper whose menu bar is `bar`, read level by level as the real one is. `open` holds the refs of the open menus. */
const menuPort = (bar: string | (() => string) = BAR, act: (fields: Record<string, any>) => HelperReply = () => ({ method_used: 'ax' }), open: Set<string> = new Set()) =>
  new MemoryHelper((op, fields) => op === 'ax_tree' ? readMenuBar(typeof bar === 'function' ? bar() : bar, fields, open) : op === 'act' ? act(fields) : {})
/** The walk without its pauses. */
const walker = (port: MemoryHelper) => Object.assign(new AxBackend(new HelperClient(port)), { menuSettleMs: 0 })
/** What a released helper answers when the app met a press with an error, and when a press did not return. */
const ERRORED = { ok: false, error: 'failed', detail: 'press failed (AXError -25204); it may have happened, so read the element before retrying', retryable: false }
const HUNG = { ok: false, error: 'timeout', detail: 'press did not return within 2 s; read the element before retrying', retryable: false }
const acts = (port: MemoryHelper) => port.of('act').map(a => `${a.act}:${a.target.ref}`)
/** A menu path refused before its command: the code, and the whole detail. */
const stopped = (code: string, detail: Record<string, unknown>, message?: RegExp) => (error: unknown) => {
  const r = error as ScreenRefusal
  assert.ok(r instanceof ScreenRefusal, String(error))
  assert.equal(r.code, code)
  assert.deepEqual(r.detail, detail)
  if (message) assert.match(r.message, message)
  return true
}

test('ax acts go through accessibility, and a menu path presses only its last item', async () => {
  const port = new MemoryHelper((op, fields) => {
    if (op === 'ax_tree') return fields.menubar ? readMenuBar(BAR, fields) : { text: TREE, refs: 3, truncated: false, window: 11 }
    return { method_used: 'ax' }
  })
  const ax = new AxBackend(new HelperClient(port))
  assert.equal((await ax.find(11, { name: 'Save' }))?.ref, 'e3')
  assert.equal(await ax.find(11, { name: 'Nope' }), undefined)
  assert.equal((await ax.find(11, { ref: 'e9', name: 'whatever' }))?.ref, 'e9', 'a ref is taken as given')
  assert.equal(port.of('ax_tree').length, 2)
  assert.equal(port.of('ax_tree')[0]!.query, 'Save')

  await ax.press(11, 'e3', 'L1')
  await ax.setValue(11, 'e5', 'Re: hello', { confirm: true })
  await ax.action(11, 'e3', 'menu')
  await ax.scrollTo(11, 'e6')
  await ax.focus(11, 'e5')
  assert.deepEqual(port.of('act'), [
    { act: 'press', window: 11, target: { ref: 'e3' }, method: 'ax', lease: 'L1' },
    { act: 'set_value', window: 11, target: { ref: 'e5' }, text: 'Re: hello', method: 'ax', confirm: true },
    { act: 'action', window: 11, target: { ref: 'e3' }, name: 'menu', method: 'ax' },
    { act: 'action', window: 11, target: { ref: 'e6' }, name: 'scroll_to', method: 'ax' },
    { act: 'focus', window: 11, target: { ref: 'e5' }, method: 'ax' },
  ])

  port.calls = []
  await ax.menu(11, ['File', 'Export', 'PNG'], { lease: 'L1' })
  assert.deepEqual(port.of('act'), [{ act: 'press', window: 11, target: { ref: 'm16' }, method: 'ax', lease: 'L1' }], 'File and Export are read, not pressed open')
  assert.deepEqual(port.of('ax_tree').map(t => [t.menubar, t.ref ?? null, t.max_depth, t.fresh, t.query ?? null]),
    [[true, null, 1, true, null], [true, 'm10', 2, true, null], [true, 'm14', 2, true, null], [true, 'm16', 2, true, null]],
    'one fresh read a level and one of the last item, which has no menu under it: no search over the whole bar')
  for (const path of [[], ['File', ' '], ['File', '...']]) {
    await assert.rejects(ax.menu(11, path), (error: unknown) => stopped('bad_request', { reason: 'nameless', path, pressed: false }, path.length ? /^every item of a menu path needs a name$/ : /^a menu path needs at least one item$/)(error)
      && (error as ScreenRefusal).retryable === false)
  }
})

test('a menu path looks each name up under the item before it, not over the whole menu bar', async () => {
  const port = menuPort()
  const ax = walker(port)
  // "Column" is a kind of chart under Insert > Chart before it is a submenu of Format. Tree order must not decide.
  await ax.menu(11, ['Format', 'Column', 'AutoFit Selection'])
  assert.deepEqual(acts(port), ['press:m36'])
  port.calls = []
  await ax.menu(11, ['Insert', 'Chart', 'Column'])
  assert.deepEqual(acts(port), ['press:m24'])

  // The first name is a menu of the bar: an item further down is not found for it.
  port.calls = []
  const path = ['AutoFit Selection']
  await assert.rejects(ax.menu(11, path), stopped('stale_ref', { reason: 'missing', path, index: 0, found: [], missing: 'AutoFit Selection', available: ['File', 'Insert', 'Format'], pressed: false },
    /^no menu item "AutoFit Selection" in the menu bar; its items are in detail\.available\. Nothing was pressed\.$/))
  assert.deepEqual(acts(port), [])
})

test('a title that two items of one menu have is refused with both, and nothing is pressed', async () => {
  const port = menuPort()
  const ax = walker(port)
  const twice = ['Format', 'Row Height', 'Standard']
  await assert.rejects(ax.menu(11, twice), (error: unknown) => stopped('bad_request', {
    reason: 'ambiguous', path: twice, index: 2, found: ['Format', 'Row Height'], pressed: false,
    candidates: [{ ref: 'm39', label: 'Standard', position: 1 }, { ref: 'm41', label: 'Standard', position: 3 }],
  }, /^2 items of Format > Row Height are titled "Standard" \(items 1, 3\); press the one you mean by its ref, from detail\.candidates\. Nothing was pressed\.$/)(error)
    && (error as ScreenRefusal).retryable === false)
  // Words that two titles contain are the title of neither: that is a name that is not there, not a choice of two.
  const part = ['File', 'as...']
  await assert.rejects(ax.menu(11, part), stopped('stale_ref', {
    reason: 'missing', path: part, index: 1, found: ['File'], missing: 'as...', pressed: false,
    available: ['Print', 'Print…', 'Export', 'Export Timetable As...', 'Export Fares As...'],
  }))
  assert.deepEqual(acts(port), [])
})

test('a name missing halfway down a menu path presses nothing and says what the menu has', async () => {
  const port = menuPort()
  const ax = walker(port)
  const typo = ['Format', 'Colunm', 'Width…']
  await assert.rejects(ax.menu(11, typo), (error: unknown) => stopped('stale_ref', { reason: 'missing', path: typo, index: 1, found: ['Format'], missing: 'Colunm', available: ['Cells…', 'Column', 'Row Height'], pressed: false },
    /^no menu item "Colunm" in Format; its items are in detail\.available\. Nothing was pressed\.$/)(error) && (error as ScreenRefusal).retryable === false)
  // A path that goes on past a command.
  const past = ['format', 'cells', 'Border']
  await assert.rejects(ax.menu(11, past), (error: unknown) => stopped('stale_ref', { reason: 'missing', path: past, index: 2, found: ['Format', 'Cells…'], missing: 'Border', available: [], pressed: false },
    /^no menu item "Border" in Format > Cells…: "Cells…" has no submenu\. Nothing was pressed\.$/)(error) && (error as ScreenRefusal).retryable === false)
  assert.deepEqual(acts(port), [])
})

test('a menu name is the whole title of its item, and only a name without an ellipsis finds the title that ends in one', async () => {
  const port = menuPort()
  const ax = walker(port)
  const choose = async (...path: string[]) => { port.calls = []; await ax.menu(11, path); return acts(port) }
  assert.deepEqual(await choose('File', 'Print'), ['press:m12'], 'the item named so, not the one with an ellipsis after it')
  assert.deepEqual(await choose('File', 'Print…'), ['press:m13'])
  assert.deepEqual(await choose('file', ' print... '), ['press:m13'], 'case and space do not matter, and three dots are an ellipsis')
  assert.deepEqual(await choose('Format', 'Cells'), ['press:m32'], 'the ellipsis can be left out when no item goes without one')
  assert.deepEqual(await choose('Format', 'Column', 'Width...'), ['press:m35'])
  assert.deepEqual(await choose('File', 'Export Fares As'), ['press:m18'])

  // Part of a title names nothing, at the end of a path or on the way down: the command reached would be a guess.
  for (const path of [['File', 'Fares'], ['File', 'Export Fares'], ['Format', 'Col', 'Width…'], ['Form', 'Column', 'Width…'], ['Format', 'Row', 'Tall']]) {
    port.calls = []
    await assert.rejects(ax.menu(11, path), (error: unknown) => refusal('stale_ref')(error) && (error as ScreenRefusal).detail?.reason === 'missing' && (error as ScreenRefusal).detail?.pressed === false, path.join(' > '))
    assert.deepEqual(acts(port), [], path.join(' > '))
  }

  // An ellipsis says a dialog comes first. A name that has one does not find the command that acts at once.
  const only = menuPort(BAR.replace('    m13 AXMenuItem "Print…" [alt+cmd+p] cancel,press,pick\n', ''))
  const dialog = ['File', 'Print…']
  await assert.rejects(walker(only).menu(11, dialog), stopped('stale_ref', {
    reason: 'missing', path: dialog, index: 1, found: ['File'], missing: 'Print…', available: ['Print', 'Export', 'Export Timetable As...', 'Export Fares As...'], pressed: false,
  }))
  assert.deepEqual(acts(only), [])
})

test('part of a title is never taken for the item', () => {
  const items = ['New', 'Unpin Route', 'Delete All Sailings…', 'Don’t Round Fares', 'Print', 'Save…', 'Zoom In', 'Zoom Out'].map((label, i) => ({ ref: `e${i}`, role: 'AXMenuItem', label, depth: 0, rest: '' }))
  const found = (name: string) => matchMenuItems(items, name).map(i => i.label)
  for (const name of ['Pin', 'Delete', 'Round Fares', 'Delete All', 'Sav', 'Zoom', 'Print…', '', '…']) assert.deepEqual(found(name), [], name)
  assert.deepEqual([found('unpin  route'), found('Delete All Sailings'), found('delete all sailings...'), found('Save'), found('Save…'), found('Print')],
    [['Unpin Route'], ['Delete All Sailings…'], ['Delete All Sailings…'], ['Save…'], ['Save…'], ['Print']])
})

test('a menu title is compared as it is typed: quotes, hyphens, spaces and accents count as the helper folds them', async () => {
  const menu = (...labels: string[]) => labels.map((label, i) => ({ ref: `e${i}`, role: 'AXMenuItem', label, depth: 0, rest: '' }))
  const found = (title: string, typed: string) => matchMenuItems(menu('Other', title), typed).map(i => i.label)
  // What an app shows, and what a person types for it. Written as escapes: half of these look alike or cannot be seen.
  const pairs: [string, string, string][] = [
    ['a curly apostrophe', 'What\u2019s New', "What's New"],
    ['curly double quotes', 'Rename \u201cSailings\u201d', 'Rename "Sailings"'],
    ['a straight double quote, which the helper lists as an apostrophe', "Rename 'Sailings'", 'Rename "Sailings"'],
    ['a prime', 'Pier 5\u2032', "Pier 5'"],
    ['a non-breaking hyphen', 'Wi\u2011Fi Settings', 'Wi-Fi Settings'],
    ['an en dash', 'Pier 1\u20132', 'Pier 1-2'],
    ['a minus sign', 'Zoom \u2212', 'Zoom -'],
    ['a no-break space', 'Page\u00a0Setup', 'Page Setup'],
    ['a narrow no-break space', 'Tout s\u00e9lectionner\u202f?', 'Tout s\u00e9lectionner ?'],
    ['a left-to-right mark', '\u200eSailings', 'Sailings'],
    ['a decomposed accent, as a file name has it', 'Cafe\u0301 menu.rtf', 'Caf\u00e9 menu.rtf'],
  ]
  assert.deepEqual(pairs.filter(([, title, typed]) => found(title, typed).length !== 1 || found(typed, title).length !== 1).map(([what]) => what), [], 'each is found, whichever way round')
  for (const [what, title, typed] of pairs) {
    assert.deepEqual([found(title, typed), found(typed, title)], [[title], [typed]], what)
    assert.deepEqual(found(`${title}\u2026`, typed), [`${title}\u2026`], `${what}, before an ellipsis that was left out`)
  }
  // A space before the ellipsis is the app's way of writing it, and still an ellipsis.
  for (const typed of ['Page Setup\u2026', 'page setup...', 'Page Setup ...', 'Page Setup']) assert.deepEqual(found('Page Setup \u2026', typed), ['Page Setup \u2026'], typed)
  // The fold changes how a character is read, not what a name finds: the ellipsis still goes one way, and a
  // title that only contains the name is still not found.
  assert.deepEqual([found('Print', 'Print\u2026'), found('Print', 'Print ...'), found('Don\u2019t Round Fares', "Don't Round"), found('Wi\u2011Fi Settings', 'Wi-Fi')], [[], [], [], []])

  // Titles that fold alike are one title twice. The walk presses neither and names both.
  const bar = [
    'm1 AXMenuBarItem "Fares" cancel,press,pick', '  m2 AXMenu "Fares" cancel',
    '    m3 AXMenuItem "Don\u2019t Round" cancel,press,pick', '    m4 AXMenuItem "What\u2019s New" cancel,press,pick', "    m5 AXMenuItem \"Don't Round\" cancel,press,pick",
  ].join('\n')
  const port = menuPort(bar), path = ['Fares', "Don't Round"]
  await assert.rejects(walker(port).menu(11, path), stopped('bad_request', {
    reason: 'ambiguous', path, index: 1, found: ['Fares'], pressed: false,
    candidates: [{ ref: 'm3', label: 'Don\u2019t Round', position: 1 }, { ref: 'm5', label: "Don't Round", position: 3 }],
  }))
  assert.deepEqual(acts(port), [])
  await walker(port).menu(11, ['Fares', "What's New"])
  assert.deepEqual(acts(port), ['press:m4'])
})

test('a disabled item on a menu path is not pressed, and the refusal names that item', async () => {
  const nodes = parseAxText('m1 AXMenuBarItem "File"\n  m7 AXMenuItem "Duplicate" [cmd+d] cancel,press,pick disabled\n  m8 AXMenuItem "Open" press\n  m9 AXTextField "State" value="disabled" press')
  assert.deepEqual(nodes.map(n => n.disabled ?? false), [false, true, false, false], 'the flag is a bare word, not a value that says so')

  // The last item is disabled. The "Column" under Insert > Chart is not, and is not what the path means.
  const path = ['Format', 'Column', 'Width…']
  const leaf = menuPort(BAR.replace('"Width…" cancel,press,pick', '"Width…" cancel,press,pick disabled'))
  await assert.rejects(walker(leaf).menu(11, path, { lease: 'L1' }), (error: unknown) => stopped('needs_foreground', { reason: 'disabled', path, index: 2, found: ['Format', 'Column'], item: 'Width…', pressed: false },
    /^menu item "Format > Column > Width…" is disabled; an app in the background disables some of its menu items, so choose the path with strategy foreground\. Nothing was pressed\.$/)(error)
    && (error as ScreenRefusal).retryable === false, 'the same path gets the same answer until the app is in front, and the words name that way on')
  assert.deepEqual(acts(leaf), [], 'neither the disabled item nor the menus above it')

  // A disabled submenu stops the path there: nothing under it is read.
  const middle = menuPort(BAR.replace('m33 AXMenuItem "Column" cancel,press,pick', 'm33 AXMenuItem "Column" cancel,press,pick disabled'))
  await assert.rejects(walker(middle).menu(11, path), stopped('needs_foreground', { reason: 'disabled', path, index: 1, found: ['Format'], item: 'Column', pressed: false }, /^menu item "Format > Column" is disabled/))
  assert.equal(middle.of('ax_tree').some(t => t.ref === 'm33'), false)
  assert.deepEqual(acts(middle), [])
})

test('a menu path that stops at a disabled item under a dialog of the app names the dialog as the way on, in front or not', async () => {
  // The helper says on its read of the menu bar that a dialog of the app stands in front of the window. The menus
  // are the dialog's until it is answered, so a disabled item is not the background's doing: the window in front
  // would find it disabled as well, behind the same dialog.
  const path = ['Format', 'Column', 'Width…']
  const dialog = { window: 17, title: 'Save "Sailings"?', app: 'Timetable' }
  const bar = BAR.replace('"Width…" cancel,press,pick', '"Width…" cancel,press,pick disabled')
  const under = (said: Record<string, unknown> | null = dialog, text = bar) =>
    new MemoryHelper((op, fields) => op !== 'ax_tree' ? { method_used: 'ax' } : { ...readMenuBar(text, fields), ...(said && fields.ref === undefined ? { blocked_by: said } : {}) })
  const detail = { reason: 'blocked', path, index: 2, found: ['Format', 'Column'], item: 'Width…', blockedBy: dialog, pressed: false }
  const words = /^menu item "Format > Column > Width…" is disabled while a dialog of the app is open: window 17 "Save 'Sailings'\?" \(Timetable\) is in front of window 11; act in window 17 instead\. Nothing was pressed\.$/
  for (const front of [false, true]) {
    const port = under()
    await assert.rejects(walker(port).menu(11, path, { lease: 'L1', front }), (error: unknown) => stopped('needs_foreground', detail, words)(error)
      && (error as ScreenRefusal).retryable === false, `front ${front}: the same path gets the same answer until the dialog is answered`)
    assert.deepEqual(acts(port), [], 'nothing is pressed')
  }
  // A caller about to bring the window forward for the path is told before it does.
  await assert.rejects(walker(under()).checkMenuPath(11, path), stopped('needs_foreground', detail, words))

  // A disabled submenu on the way stops the path the same way.
  const middle = under(dialog, BAR.replace('m33 AXMenuItem "Column" cancel,press,pick', 'm33 AXMenuItem "Column" cancel,press,pick disabled'))
  await assert.rejects(walker(middle).menu(11, path), stopped('needs_foreground', { ...detail, index: 1, found: ['Format'], item: 'Column' }, /^menu item "Format > Column" is disabled while a dialog of the app is open: window 17 /))

  // A title that runs over several lines is given on one, as the helper writes it into its own refusal: a line
  // break is a space. The detail keeps the title as it came.
  const broken = { window: 17, title: 'Keep the changes\nto "Sailings"\r\nbefore closing?', app: 'Timetable' }
  await assert.rejects(walker(under(broken)).menu(11, path), stopped('needs_foreground', { ...detail, blockedBy: broken },
    /: window 17 "Keep the changes to 'Sailings' before closing\?" \(Timetable\) is in front of window 11; act in window 17 instead\. Nothing was pressed\.$/))

  // A command the dialog left enabled is pressed as ever: whether it may run is the helper's to say, at the press.
  const enabled = under(dialog, BAR)
  assert.equal((await walker(enabled).menu(11, path)).methodUsed, 'ax')
  assert.deepEqual(acts(enabled), ['press:m35'])

  // With no dialog named (none is there, or the helper is one up to 0.2.3), a disabled item is what it was.
  await assert.rejects(walker(under(null)).menu(11, path), stopped('needs_foreground', { reason: 'disabled', path, index: 2, found: ['Format', 'Column'], item: 'Width…', pressed: false }))
  await walker(under(null)).checkMenuPath(11, path)

  // Only a read of the menu bar carries it: the same field on another read is not taken for a dialog.
  const client = new HelperClient(new MemoryHelper(() => ({ text: '', refs: 0, truncated: false, window: 11, blocked_by: dialog })))
  assert.deepEqual([(await client.axTree({ window: 11, menubar: true })).blockedBy, (await client.axTree({ window: 11 })).blockedBy], [dialog, undefined])
})

test('a menu that lists nothing until it opens is opened to be read, and closed again when the path fails', async () => {
  // File > Open Recent is filled only when it opens. An open menu has a size, a closed one has none.
  const scene = (opens = true, fails?: ScreenRefusal, command?: { ran: boolean; fails: ScreenRefusal }) => {
    const state = { filled: false }, open = new Set<string>()
    const bar = () => [
      'm1 AXMenuBarItem "File" cancel,press,pick',
      '  m2 AXMenu "File" cancel',
      '    m3 AXMenuItem "Open Recent" cancel,press,pick',
      '      m4 AXMenu "Open Recent" cancel',
      ...(state.filled ? ['        m5 AXMenuItem "timetable.txt" cancel,press,pick', '        m6 AXMenuItem "Clear Menu" cancel,press,pick'] : []),
    ].join('\n')
    const port = menuPort(bar, f => {
      if (f.act === 'press' && f.target.ref === 'm3' && opens) { state.filled = true; open.add('m2').add('m4') }
      if (f.act === 'press' && f.target.ref === 'm3' && fails) throw fails
      if (f.act === 'press' && f.target.ref === 'm5' && command) { if (command.ran) open.clear(); throw command.fails }
      if ((f.act === 'press' && f.target.ref === 'm5') || (f.act === 'action' && f.name === 'cancel' && f.target.ref === 'm2')) open.clear()
      return { method_used: 'ax' }
    }, open)
    return { port, ax: walker(port), open }
  }

  const found = scene()
  await found.ax.menu(11, ['File', 'Open Recent', 'timetable.txt'], { lease: 'L1' })
  assert.deepEqual(found.port.of('act').map(a => [a.act, a.target.ref, a.lease]), [['press', 'm3', 'L1'], ['press', 'm5', 'L1']], 'the submenu is opened, then its item is pressed')

  // The menu was read once it was open, and what it holds are the owner's recent files: they are not handed on.
  const missing = scene(), path = ['File', 'Open Recent', 'fares.txt']
  await assert.rejects(missing.ax.menu(11, path, { lease: 'L1' }), stopped('stale_ref', {
    reason: 'missing', path, index: 2, found: ['File', 'Open Recent'], missing: 'fares.txt', withheld: true, ref: 'm3', pressed: false, opened: ['File > Open Recent'], closed: true,
  }, /^no menu item "fares\.txt" in File > Open Recent; its items are not listed here, because the menu names windows, documents or pages of the owner: read it with menubar: true and ref m3\. No command was pressed\. File > Open Recent was opened to be read and is closed again\.$/))
  assert.deepEqual(missing.port.of('act').map(a => [a.act, a.target.ref, a.name ?? null, a.lease]), [['press', 'm3', null, 'L1'], ['action', 'm2', 'cancel', 'L1']], 'cancel on the menu under File takes the submenu with it')
  assert.equal(missing.open.size, 0, 'no menu is left open')

  // In the background a press can open nothing. With the app in front the same is a missing item.
  const shut = scene(false)
  await assert.rejects(shut.ax.menu(11, path), (error: unknown) => stopped('needs_foreground', { reason: 'empty', path, index: 2, found: ['File', 'Open Recent'], pressed: false, opened: ['File > Open Recent'], closed: true },
    /^File > Open Recent lists no items, opened or closed; an app in the background does not always fill its menus, so choose the path with strategy foreground\. No command was pressed\./)(error) && (error as ScreenRefusal).retryable === false)
  assert.deepEqual(acts(shut.port), ['press:m3'], 'nothing reads open, so nothing is cancelled')
  await assert.rejects(scene(false).ax.menu(11, path, { front: true }), (error: unknown) => stopped('stale_ref', { reason: 'missing', path, index: 2, found: ['File', 'Open Recent'], missing: 'fares.txt', available: [], pressed: false, opened: ['File > Open Recent'], closed: true })(error)
    && (error as ScreenRefusal).retryable === false)

  // A press that is refused opened nothing: its refusal is passed on as it came, and there is nothing to cancel.
  const refused = scene(false, new ScreenRefusal('policy_denied', 'not allowed here'))
  await assert.rejects(refused.ax.menu(11, path), (error: unknown) => refusal('policy_denied')(error)
    && (error as ScreenRefusal).message === 'not allowed here' && (error as ScreenRefusal).detail === undefined)
  assert.deepEqual(acts(refused.port), ['press:m3'])
  // A press that fails after its menu came up: the menu is cancelled, and the failure says so.
  const late = scene(true, new ScreenRefusal('timeout', 'no answer in time'))
  await assert.rejects(late.ax.menu(11, path), stopped('timeout', { opened: ['File > Open Recent'], closed: true },
    /^no answer in time \(File > Open Recent was opened to be read and is closed again\)$/))
  assert.deepEqual(acts(late.port), ['press:m3', 'action:m2'])
  assert.equal(late.open.size, 0, 'no menu is left open')

  // The helper's own failure of that press, or its timeout, came after the press went out. The press only opens a
  // menu, so it is not the command's "may have run", whoever says so: no command was pressed, the menu is closed
  // again when it came up, and the path may be chosen again.
  for (const reply of [ERRORED, HUNG, { ...HUNG, reason: 'delivery_unknown' }]) {
    const helper = { helper: true, helperCode: reply.error }
    const came = scene(true, refusalFromHelper(reply))
    await assert.rejects(came.ax.menu(11, path), (error: unknown) => stopped(reply.error === 'timeout' ? 'timeout' : 'unavailable',
      { ...helper, reason: 'opening', path, pressed: false, opened: ['File > Open Recent'], closed: true })(error)
      && (error as ScreenRefusal).message === `File > Open Recent lists nothing while it is closed, and the press that opens it was not confirmed (${reply.detail}). No command was pressed. File > Open Recent was opened to be read and is closed again.`
      && (error as ScreenRefusal).retryable === true, reply.detail)
    assert.deepEqual(acts(came.port), ['press:m3', 'action:m2'])
    const stayed = scene(false, refusalFromHelper(reply))
    await assert.rejects(stayed.ax.menu(11, path), (error: unknown) => stopped(reply.error === 'timeout' ? 'timeout' : 'unavailable', { ...helper, reason: 'opening', path, pressed: false })(error)
      && /was not confirmed \(.*\)\. No command was pressed\.$/.test((error as ScreenRefusal).message) && (error as ScreenRefusal).retryable === true, reply.detail)
    assert.deepEqual(acts(stayed.port), ['press:m3'])
  }

  // The command under a menu that was opened for it: that press is the one that may have run. Whether it did or
  // not, the menu is not left open, and the refusal says both.
  for (const ran of [true, false]) {
    const last = scene(true, undefined, { ran, fails: refusalFromHelper(HUNG) }), chosen = ['File', 'Open Recent', 'timetable.txt']
    await assert.rejects(last.ax.menu(11, chosen), (error: unknown) => stopped('timeout', { helper: true, helperCode: 'timeout', reason: 'delivery_unknown', path: chosen, opened: ['File > Open Recent'], closed: true })(error)
      && (error as ScreenRefusal).message === `"File > Open Recent > timetable.txt" was pressed and the press was not confirmed (${HUNG.detail}). The command may have run: read the window before choosing it again. File > Open Recent was opened to be read and is closed again.`
      && (error as ScreenRefusal).retryable === false)
    assert.deepEqual(acts(last.port), ran ? ['press:m3', 'press:m5'] : ['press:m3', 'press:m5', 'action:m2'])
    assert.equal(last.open.size, 0, 'no menu is left open')
  }

  // A first read can be what makes the app fill a menu. It is read once more before anything is opened.
  let reads = 0
  const slow = menuPort(() => ['m1 AXMenuBarItem "File"', '  m2 AXMenu "File"', '    m3 AXMenuItem "Open Recent"', '      m4 AXMenu "Open Recent"', ...(reads++ >= 3 ? ['        m5 AXMenuItem "timetable.txt"'] : [])].join('\n'))
  await walker(slow).menu(11, ['File', 'Open Recent', 'timetable.txt'])
  assert.deepEqual(acts(slow), ['press:m5'])
})

test('opening a menu to check a disabled item never presses a changed or ambiguous submenu', async () => {
  for (const change of ['command', 'duplicate', 'renamed']) {
    const open = new Set<string>()
    const bar = () => {
      const disabled = BAR.replace('"Width…" cancel,press,pick', '"Width…" cancel,press,pick disabled')
      if (!open.size) return disabled
      if (change === 'command') return disabled.split('\n').filter(line => !/^ +m3[456] /.test(line)).join('\n')
      if (change === 'duplicate') return disabled.replace('"Cells…"', '"Column"')
      return disabled.replaceAll('"Column"', '"Other"')
    }
    const port = menuPort(bar, f => {
      if (f.act === 'press' && f.target.ref === 'm30') open.add('m31')
      if (f.name === 'cancel') open.clear()
      return { method_used: 'ax' }
    }, open)
    port.hello = { ...port.hello, capabilities: { skylight_post: true, ax_menubar_dialog: true } }
    await assert.rejects(walker(port).menu(11, ['Format', 'Column', 'Width…'], { front: true }), (error: unknown) =>
      error instanceof ScreenRefusal && error.detail?.pressed === false)
    assert.deepEqual(acts(port), ['press:m30', 'action:m31'], change)
    assert.equal(open.size, 0)
  }
})

test('in front a disabled item is believed only once its menu has been open, and the command is pressed with every menu shut', async () => {
  // An app decides which items of a menu it enables as the menu opens, so a closed menu shows what it decided the
  // last time: for an app that has just come forward, while it was behind. `stale` names, by the menu that holds
  // them, the items that read disabled until that menu has been open, and `own` those the app disables in any case.
  interface Script {
    own?: string[]
    /** Items that read enabled until the menu that holds them has been open, and disabled from then on. */
    turned?: Record<string, string[]>
    /** Items that read disabled only while a menu is open. */
    shy?: string[]
    /** Menus that are open as the walk begins. */
    up?: string[]
    /** Whether the helper's hello says that its read of the menu bar looks for a dialog of the app. */
    capable?: boolean
    opens?: (ref: string) => boolean
    closes?: boolean
    refused?: (ref: string) => ScreenRefusal | undefined
    late?: (ref: string) => ScreenRefusal | undefined
  }
  const scene = (stale: Record<string, string[]>, script: Script = {}) => {
    const decided = new Set<string>(script.up), open = new Set<string>(script.up), shut: boolean[] = []
    const held = (by: Record<string, string[]> | undefined, ref: string, once: boolean) => Object.entries(by ?? {}).some(([menu, items]) => items.includes(ref) && decided.has(menu) === once)
    const off = (ref: string) => script.own?.includes(ref) === true || held(stale, ref, false) || held(script.turned, ref, true) || (script.shy?.includes(ref) === true && open.size > 0)
    const bar = () => BAR.split('\n').map(line => off(line.trim().split(' ')[0]!) ? `${line} disabled` : line).join('\n')
    // What a press brings up: Format from the menu bar, and Column in it.
    const menus: Record<string, string[]> = { m30: ['m31'], m33: ['m31', 'm34'] }
    const port = menuPort(bar, f => {
      const ref: string = f.target.ref, under = f.act === 'press' ? menus[ref] : undefined
      // A press that is refused does nothing, and the helper refuses one on a disabled element itself.
      const refused = f.act === 'press' ? script.refused?.(ref) : undefined
      if (refused) throw refused
      if (f.act === 'press' && off(ref)) throw refusalFromHelper({ ok: false, error: 'failed', detail: `${ref} is disabled; nothing was done`, retryable: false, reason: 'disabled' })
      // A press on the menu bar item of a menu that is up closes it, as a click on its title does.
      if (ref === 'm30' && f.act === 'press' && open.has('m31')) open.clear()
      else if (under && script.opens?.(ref) !== false) for (const menu of under) { open.add(menu); decided.add(menu) }
      // A press on anything else is a command: `shut` keeps whether every menu was closed when it came.
      if (f.act === 'press' && !under) shut.push(open.size === 0)
      if (f.act === 'action' && f.name === 'cancel' && ref === 'm31' && script.closes !== false) open.clear()
      // A press that fails late has done what it does.
      const late = f.act === 'press' ? script.late?.(ref) : undefined
      if (late) throw late
      return { method_used: 'ax' }
    }, open)
    if (script.capable !== false) port.hello = { ...port.hello, capabilities: { skylight_post: true, ax_menubar_dialog: true } }
    return { port, ax: walker(port), open, shut }
  }
  const path = ['Format', 'Column', 'Width…'], base = { reason: 'disabled', path, index: 2, found: ['Format', 'Column'], item: 'Width…' }
  const denied = () => new ScreenRefusal('policy_denied', 'not allowed here')

  // The command's own menu was last decided behind. Format and then Column in it are opened as a person opens them,
  // the cancel on the menu under Format closes both, and the path is read again from the menu bar.
  const leaf = scene({ m34: ['m35'] })
  await leaf.ax.menu(11, path, { front: true, lease: 'L1' })
  assert.deepEqual(leaf.port.of('act').map(a => [a.act, a.target.ref, a.name ?? null, a.lease]),
    [['press', 'm30', null, 'L1'], ['press', 'm33', null, 'L1'], ['action', 'm31', 'cancel', 'L1'], ['press', 'm35', null, 'L1']])
  assert.deepEqual([leaf.shut, leaf.open.size], [[true], 0], 'the command is pressed once, with every menu shut again')

  // Only a walk that is told the app is in front does this. In the background the item is a reason to come forward,
  // and the check of a path that is made before the app comes forward opens nothing either.
  const behind = scene({ m34: ['m35'] })
  await assert.rejects(behind.ax.menu(11, path, { lease: 'L1' }), stopped('needs_foreground', { ...base, pressed: false }))
  await behind.ax.checkMenuPath(11, path)
  assert.deepEqual(acts(behind.port), [])

  // Still disabled once its menu has been open: that is the app's own state, and only then do the words and the
  // detail say so.
  const own = scene({}, { own: ['m35'] })
  await assert.rejects(own.ax.menu(11, path, { front: true }), (error: unknown) => stopped('unavailable', { ...base, front: true, validated: true, pressed: false, opened: ['Format', 'Format > Column'], closed: true },
    /^menu item "Format > Column > Width…" is disabled with the app in front, and was still disabled after Format > Column had been open, so that is the app's own state \(nothing selected, nothing to undo\)\. No command was pressed\. Format, Format > Column was opened to be read and is closed again\.$/)(error)
    && (error as ScreenRefusal).retryable === false)
  assert.deepEqual([acts(own.port), own.open.size], [['press:m30', 'press:m33', 'action:m31'], 0], 'each menu is opened once, and nothing is pressed after the cancel')

  // One menu a pass. Column itself reads disabled until Format has been open, and the command until Column has.
  const both = scene({ m31: ['m33'], m34: ['m35'] })
  await both.ax.menu(11, path, { front: true })
  assert.deepEqual(acts(both.port), ['press:m30', 'action:m31', 'press:m30', 'press:m33', 'action:m31', 'press:m35'])
  assert.deepEqual([both.shut, both.open.size], [[true], 0])
  // A submenu that stays disabled is the app's state as well, and nothing under it is opened.
  const middle = scene({}, { own: ['m33'] })
  await assert.rejects(middle.ax.menu(11, path, { front: true }), stopped('unavailable', { reason: 'disabled', path, index: 1, found: ['Format'], item: 'Column', front: true, validated: true, pressed: false, opened: ['Format'], closed: true },
    /^menu item "Format > Column" is disabled with the app in front, and was still disabled after Format had been open, so that is the app's own state/))
  assert.deepEqual(acts(middle.port), ['press:m30', 'action:m31'])
  // A submenu that read enabled while its menu was shut and reads disabled in the open one was decided just now. It
  // is not pressed, and the path stops at it as it does at any item that stays disabled.
  const turned = scene({ m34: ['m35'] }, { turned: { m31: ['m33'] } })
  await assert.rejects(turned.ax.menu(11, path, { front: true }), stopped('unavailable', { reason: 'disabled', path, index: 1, found: ['Format'], item: 'Column', front: true, validated: true, pressed: false, opened: ['Format'], closed: true },
    /^menu item "Format > Column" is disabled with the app in front, and was still disabled after Format had been open, so that is the app's own state/))
  assert.deepEqual([acts(turned.port), turned.open.size], [['press:m30', 'action:m31'], 0])

  // Where the app was not seen to decide again, the refusal says why and does not say whose state it is.
  // An item of the menu bar is held by no menu: there is nothing to open.
  const top = scene({}, { own: ['m30'] })
  await assert.rejects(top.ax.menu(11, path, { front: true }), stopped('unavailable', { reason: 'disabled', path, index: 0, found: [], item: 'Format', front: true, pressed: false },
    /^menu item "Format" is disabled with the app in front, and it stands in the menu bar itself, where no menu holds it that could be opened for the app to decide again\. Nothing was pressed\.$/))
  assert.deepEqual(acts(top.port), [])
  // A menu that does not read open decided nothing that was seen. Column is not pressed under a menu that is not
  // up: with every menu shut, a press there is a command.
  const dead = scene({ m34: ['m35'] }, { opens: () => false })
  await assert.rejects(dead.ax.menu(11, path, { front: true }), stopped('unavailable', { ...base, front: true, pressed: false, opened: ['Format'], closed: true },
    /^menu item "Format > Column > Width…" is disabled with the app in front, and Format did not read open after the press that opens it, so the app was not seen to decide it again\. No command was pressed\. Format was opened to be read and is closed again\.$/))
  assert.deepEqual(acts(dead.port), ['press:m30'])
  // A submenu that reads disabled only while the menu above it is open is not pressed either, and the menu is
  // not opened a second time to look again.
  const shy = scene({ m34: ['m35'] }, { shy: ['m33'] })
  await assert.rejects(shy.ax.menu(11, path, { front: true }), stopped('unavailable', { ...base, front: true, pressed: false, opened: ['Format'], closed: true },
    /^menu item "Format > Column > Width…" is disabled with the app in front, and Format > Column was not opened, since "Column" read disabled in the open Format, so the app was not seen to decide it again\. No command was pressed\. Format was opened to be read and is closed again\.$/))
  assert.deepEqual([acts(shy.port), shy.open.size], [['press:m30', 'action:m31'], 0])
  // A helper that does not look for a dialog of the app on its read of the menu bar names none, so a walk cannot
  // know that the menus are not a dialog's. No menu is opened for it.
  const old = scene({ m34: ['m35'] }, { capable: false })
  await assert.rejects(old.ax.menu(11, path, { front: true }), (error: unknown) => stopped('unavailable', { ...base, front: true, pressed: false },
    /^menu item "Format > Column > Width…" is disabled with the app in front, and Format > Column was not opened for the app to decide it again: the running Clara Screen helper \(1\.0\.0\) does not say that its read of the menu bar looks for a dialog of the app, so update the app\. Nothing was pressed\.$/)(error)
    && (error as ScreenRefusal).retryable === false)
  assert.deepEqual(acts(old.port), [])

  // A dialog of the app that the read of the menu bar names ends the path before any of this: no menu is opened
  // over a dialog, by a walk in front either.
  const dialog = { window: 17, title: 'Save changes?', app: 'Timetable' }
  const under = new MemoryHelper((op, fields) => op !== 'ax_tree' ? { method_used: 'ax' }
    : { ...readMenuBar(BAR.replace('"Width…" cancel,press,pick', '"Width…" cancel,press,pick disabled'), fields), ...(fields.ref === undefined ? { blocked_by: dialog } : {}) })
  under.hello = { ...under.hello, capabilities: { skylight_post: true, ax_menubar_dialog: true } }
  await assert.rejects(walker(under).menu(11, path, { front: true }), stopped('needs_foreground', { ...base, reason: 'blocked', blockedBy: dialog, pressed: false }))
  assert.deepEqual(acts(under), [])
  // Nor is the Apple menu ever opened for it: a path into it is refused before anything under it is read, in front
  // as well, whatever its items read as.
  const apple = scene({}, { own: ['m3'] })
  await assert.rejects(apple.ax.menu(11, ['Apple', 'Restart…'], { front: true }), stopped('bad_request', { reason: 'apple_menu', path: ['Apple', 'Restart…'], index: 0, found: [], pressed: false }))
  assert.deepEqual([acts(apple.port), apple.port.of('ax_tree').some(t => t.ref !== undefined)], [[], false])

  // A menu that is up already is not pressed: that would close it. It is read as it stands, and cancelled with
  // the rest.
  const already = scene({ m34: ['m35'] }, { up: ['m31'] })
  await already.ax.menu(11, path, { front: true })
  assert.deepEqual([acts(already.port), already.shut, already.open.size], [['press:m33', 'action:m31', 'press:m35'], [true], 0])

  // The cancel is not seen to close the menu. The path ends there, and the command is not pressed over an open menu.
  const stays = scene({ m34: ['m35'] }, { closes: false })
  await assert.rejects(stays.ax.menu(11, path, { front: true }), (error: unknown) => stopped('unavailable', { ...base, reason: 'unclosed', front: true, pressed: false, opened: ['Format', 'Format > Column'], closed: false },
    /^Format > Column was opened for the app to decide which of its items it enables, and the cancel that closes it was not confirmed, so "Format > Column > Width…" was not pressed\. No command was pressed\. Format, Format > Column was opened to be read and may still be open\.$/)(error)
    && (error as ScreenRefusal).retryable === false)
  assert.deepEqual([acts(stays.port), stays.shut], [['press:m30', 'press:m33', 'action:m31', 'action:m31'], []], 'it is cancelled once more on the way out, and no command follows')

  // A press that opens a menu and is refused opened nothing, and its refusal is passed on as it came. Under a menu
  // that is up already, that menu is cancelled first and the refusal says so.
  const refused = scene({ m34: ['m35'] }, { refused: denied })
  await assert.rejects(refused.ax.menu(11, path, { front: true }), (error: unknown) => refusal('policy_denied')(error) && (error as ScreenRefusal).message === 'not allowed here' && (error as ScreenRefusal).detail === undefined)
  assert.deepEqual(acts(refused.port), ['press:m30'])
  const lower = scene({ m34: ['m35'] }, { refused: ref => ref === 'm33' ? denied() : undefined })
  await assert.rejects(lower.ax.menu(11, path, { front: true }), stopped('policy_denied', { opened: ['Format'], closed: true }, /^not allowed here \(Format was opened to be read and is closed again\)$/))
  assert.deepEqual([acts(lower.port), lower.open.size], [['press:m30', 'press:m33', 'action:m31'], 0])

  // The helper's own failure of such a press, or its timeout, comes after the press went out, and a press can be
  // held until the menu it opened closes again. With the menu up it did what it was for, and the walk goes on. With
  // none up, the path may be chosen again: that press is not the command.
  for (const reply of [ERRORED, HUNG, { ...HUNG, reason: 'delivery_unknown' }]) {
    const helper = { helper: true, helperCode: reply.error }, code = reply.error === 'timeout' ? 'timeout' : 'unavailable'
    const came = scene({ m34: ['m35'] }, { late: ref => ref === 'm30' || ref === 'm33' ? refusalFromHelper(reply) : undefined })
    await came.ax.menu(11, path, { front: true })
    assert.deepEqual([acts(came.port), came.shut, came.open.size], [['press:m30', 'press:m33', 'action:m31', 'press:m35'], [true], 0], reply.detail)
    const stayed = scene({ m34: ['m35'] }, { opens: () => false, late: () => refusalFromHelper(reply) })
    await assert.rejects(stayed.ax.menu(11, path, { front: true }), (error: unknown) => stopped(code, { ...helper, reason: 'opening', path, pressed: false })(error)
      && (error as ScreenRefusal).message === `Format was being opened so that the app would decide which of its items it enables, and the press that opens it was not confirmed (${reply.detail}). No command was pressed.`
      && (error as ScreenRefusal).retryable === true, reply.detail)
    assert.deepEqual(acts(stayed.port), ['press:m30'])
    // The same one menu down, where the menu above is up and is cancelled.
    const half = scene({ m34: ['m35'] }, { opens: ref => ref === 'm30', late: ref => ref === 'm33' ? refusalFromHelper(reply) : undefined })
    await assert.rejects(half.ax.menu(11, path, { front: true }), (error: unknown) => stopped(code, { ...helper, reason: 'opening', path, pressed: false, opened: ['Format'], closed: true })(error)
      && (error as ScreenRefusal).message === `Format > Column was being opened so that the app would decide which of its items it enables, and the press that opens it was not confirmed (${reply.detail}). No command was pressed. Format was opened to be read and is closed again.`
      && (error as ScreenRefusal).retryable === true, reply.detail)
    assert.deepEqual([acts(half.port), half.open.size], [['press:m30', 'press:m33', 'action:m31'], 0])
  }

  // A menu that lists nothing until it opens was opened to be read, and what it lists then was decided as it opened:
  // it is not opened a second time for an item that is disabled in it, whatever the helper is.
  const state = { filled: false }, up = new Set<string>()
  const recent = menuPort(() => [
    'm1 AXMenuBarItem "File" cancel,press,pick', '  m2 AXMenu "File" cancel', '    m3 AXMenuItem "Open Recent" cancel,press,pick', '      m4 AXMenu "Open Recent" cancel',
    ...(state.filled ? ['        m6 AXMenuItem "Clear Menu" cancel,press,pick disabled'] : []),
  ].join('\n'), f => {
    if (f.act === 'press' && f.target.ref === 'm3') { state.filled = true; up.add('m2').add('m4') }
    if (f.act === 'action' && f.name === 'cancel' && f.target.ref === 'm2') up.clear()
    return { method_used: 'ax' }
  }, up)
  const clear = ['File', 'Open Recent', 'Clear Menu']
  await assert.rejects(walker(recent).menu(11, clear, { front: true }), stopped('unavailable', { reason: 'disabled', path: clear, index: 2, found: ['File', 'Open Recent'], item: 'Clear Menu', front: true, validated: true, pressed: false, opened: ['File > Open Recent'], closed: true },
    /^menu item "File > Open Recent > Clear Menu" is disabled with the app in front, and was still disabled after File > Open Recent had been open, so that is the app's own state/))
  assert.deepEqual([acts(recent), up.size], [['press:m3', 'action:m2'], 0])
})

test('a command whose press may have happened says so, and a refusal that says what happened is passed on as it came', async () => {
  const path = ['File', 'Export', 'PNG']
  const refused = async (thrown: ScreenRefusal) => {
    const port = menuPort(BAR, () => { throw thrown })
    const error = await walker(port).menu(11, path).then(() => undefined, (e: unknown) => e)
    assert.deepEqual(acts(port), ['press:m16'], 'the command is pressed once, and no menu on the way to it')
    return error as ScreenRefusal
  }
  // The app answered the press with an error, or the press did not return: either can be a command that ran (one that
  // opens a dialog does not return in time). A later helper says so itself, and the delivery status is the same.
  const replies = [ERRORED, HUNG, { ...ERRORED, reason: 'delivery_unknown' }, { ...HUNG, reason: 'delivery_unknown' }]
  const said = await Promise.all(replies.map(async reply => { const error = await refused(refusalFromHelper(reply)); return [error.code, error.retryable, error.detail?.reason] }))
  assert.deepEqual(said, [['unavailable', false, 'delivery_unknown'], ['timeout', false, 'delivery_unknown'], ['unavailable', false, 'delivery_unknown'], ['timeout', false, 'delivery_unknown']])
  for (const reply of replies) {
    const error = await refused(refusalFromHelper(reply))
    assert.deepEqual(error.detail, { helper: true, helperCode: reply.error, reason: 'delivery_unknown', path }, reply.detail)
    // A helper reason leads an unavailable refusal. A timeout already has its own code.
    const lead = 'reason' in reply && reply.error === 'failed' ? 'delivery_unknown: ' : ''
    assert.equal(error.message, `"File > Export > PNG" was pressed and the press was not confirmed (${lead}${reply.detail}). The command may have run: read the window before choosing it again.`)
  }
  // Whoever lost the reply on the way marks it the same way.
  const lost = await refused(new ScreenRefusal('timeout', 'no answer to act', { retryable: false, detail: { reason: 'delivery_unknown' } }))
  assert.deepEqual([lost.code, lost.retryable, lost.detail], ['timeout', false, { reason: 'delivery_unknown', path }])

  // A refusal that says what happened is the helper's to word: nothing had left it (retryable), it names its reason,
  // or the item has no such action. So is one that is not the helper's own. None of them says the command may have run.
  for (const certain of [
    refusalFromHelper({ ok: false, error: 'stale_ref', detail: 'm16 is not in the current tree; look again', retryable: true }),
    refusalFromHelper({ ok: false, error: 'timeout', detail: 'the app did not answer in time; nothing was sent', retryable: true }),
    refusalFromHelper({ ok: false, error: 'failed', detail: 'm16 (MenuItem "PNG") is disabled; nothing was done', retryable: false, reason: 'disabled' }),
    refusalFromHelper({ ok: false, error: 'failed', detail: 'press is not supported here (AXError -25205)', retryable: false }),
    new ScreenRefusal('timeout', 'Clara Screen did not answer act within 10 s', { retryable: true }),
    new ScreenRefusal('unavailable', 'press by ax had no effect'),
  ]) assert.equal(await refused(certain), certain, certain.message)
})

test('a menu path does not go into the Apple menu, and a menu that was not read whole is not guessed at', async () => {
  const port = menuPort()
  const ax = walker(port)
  const apple = ['apple', 'Restart…']
  await assert.rejects(ax.menu(11, apple), (error: unknown) => stopped('bad_request', { reason: 'apple_menu', path: apple, index: 0, found: [], pressed: false }, /^the Apple menu is the Mac's, not this app's/)(error)
    && (error as ScreenRefusal).retryable === false)
  assert.deepEqual(port.of('ax_tree').map(t => t.ref ?? null), [null], 'the bar was read, and nothing under the Apple menu')
  // Its items are not found from the bar either, and it is not offered as a menu.
  await assert.rejects(ax.menu(11, ['Restart…']), (error: unknown) => refusal('stale_ref')(error) && !String((error as ScreenRefusal).detail?.available).includes('Apple'))
  assert.deepEqual(acts(port), [])

  // The helper cut the read of Format short: a second "Column" could be in what it left out.
  const long = new MemoryHelper((op, fields) => op === 'ax_tree' ? { ...readMenuBar(BAR, fields), truncated: fields.ref === 'm30' } : { method_used: 'ax' })
  const path = ['Format', 'Column', 'Width…']
  await assert.rejects(walker(long).menu(11, path), (error: unknown) => stopped('bad_request', { reason: 'truncated', path, index: 1, found: ['Format'], pressed: false }, /^Format has more items than one read lists/)(error)
    && (error as ScreenRefusal).retryable === false)
  assert.deepEqual(acts(long), [])

  // The helper ran out of time instead. That is the app being slow, not the request being wrong: worth another try.
  const late = (ref: string) => new MemoryHelper((op, fields) => op === 'ax_tree' ? { ...readMenuBar(BAR, fields), ...(fields.ref === ref ? { truncated: true, timed_out: true } : {}) } : { method_used: 'ax' })
  const slow = late('m30')
  await assert.rejects(walker(slow).menu(11, path), (error: unknown) => stopped('timeout', { reason: 'slow', path, index: 1, found: ['Format'], pressed: false }, /^Format was not read in time, so "Column" was not looked up/)(error)
    && (error as ScreenRefusal).retryable === true)
  // The last item is read to see that it is a command. A read of it that stopped short does not say.
  const unsure = late('m35')
  await assert.rejects(walker(unsure).menu(11, path), (error: unknown) => stopped('timeout', { reason: 'slow', path, index: 2, found: ['Format', 'Column'], pressed: false }, /^"Format > Column > Width…" was not read in time/)(error)
    && (error as ScreenRefusal).retryable === true)
  assert.deepEqual([acts(slow), acts(unsure)], [[], []])
})

test('a path that ends at a menu is refused with what the menu holds, and the menu is not opened', async () => {
  const port = menuPort()
  const ax = walker(port)
  const path = ['Format', 'Column']
  await assert.rejects(ax.menu(11, path), (error: unknown) => stopped('bad_request', { reason: 'submenu', path, index: 1, found: ['Format', 'Column'], available: ['Width…', 'AutoFit Selection'], ref: 'm33', pressed: false },
    /^"Format > Column" is a menu, not a command, and a menu path ends at the item to choose; its items are in detail\.available\. Nothing was pressed\.$/)(error)
    && (error as ScreenRefusal).retryable === false)
  // A menu of the bar is no command either.
  await assert.rejects(ax.menu(11, ['file']), stopped('bad_request', {
    reason: 'submenu', path: ['file'], index: 0, found: ['File'], available: ['Print', 'Print…', 'Export', 'Export Timetable As...', 'Export Fares As...'], ref: 'm10', pressed: false,
  }))
  assert.deepEqual(acts(port), [], 'a press would have left the menu open on screen')
})

test('a path can be checked before its app is brought forward: only what no app in front would change is refused', async () => {
  const port = menuPort()
  const ax = walker(port)
  // The Apple menu, a path that ends at a menu and a nameless item are refused in the walk's own words.
  await assert.rejects(ax.checkMenuPath(11, ['Apple', 'Restart…']), (error: unknown) => stopped('bad_request', { reason: 'apple_menu', path: ['Apple', 'Restart…'], index: 0, found: [], pressed: false },
    /^the Apple menu is the Mac's, not this app's .* Nothing was pressed\.$/)(error) && (error as ScreenRefusal).retryable === false)
  await assert.rejects(ax.checkMenuPath(11, ['Format', 'Column']), stopped('bad_request', { reason: 'submenu', path: ['Format', 'Column'], index: 1, found: ['Format', 'Column'], available: ['Width…', 'AutoFit Selection'], ref: 'm33', pressed: false },
    /^"Format > Column" is a menu, not a command/))
  for (const path of [[], ['File', ' '], ['File', '…']]) await assert.rejects(ax.checkMenuPath(11, path), refusal('bad_request'))

  // A command passes. So does everything the app in front can change, or that the walk says better itself: a
  // disabled item, a name that is missing or stands twice, a menu that lists nothing, and a read that failed.
  await ax.checkMenuPath(11, ['Format', 'Column', 'Width…'])
  await walker(menuPort(BAR.replace('"Width…" cancel,press,pick', '"Width…" cancel,press,pick disabled'))).checkMenuPath(11, ['Format', 'Column', 'Width…'])
  await ax.checkMenuPath(11, ['Format', 'Colunm', 'Width…'])
  await ax.checkMenuPath(11, ['Format', 'Row Height', 'Standard'])
  const unlisted = menuPort('m1 AXMenuBarItem "File" cancel,press,pick\n  m2 AXMenu "File" cancel\n    m3 AXMenuItem "Share" cancel,press,pick\n      m4 AXMenu "Share" cancel')
  await walker(unlisted).checkMenuPath(11, ['File', 'Share', 'Post'])
  await walker(new MemoryHelper(() => { throw new ScreenRefusal('timeout', 'the app did not answer') })).checkMenuPath(11, ['File', 'Print'])
  assert.deepEqual([acts(port), acts(unlisted)], [[], []], 'a check presses nothing, and opens no menu to read it')
})

test('a refusal lists a menu once and in part, and not at all when the menu names what the owner has open', async () => {
  const refused = async (port: MemoryHelper, path: string[]) => {
    const error = await walker(port).menu(11, path).then(() => undefined, (e: unknown) => e)
    assert.ok(error instanceof ScreenRefusal, String(error))
    assert.deepEqual(acts(port), [], path.join(' > '))
    return error
  }

  // Seventy sailings: the message names none of them, and the detail the first few with a count of the rest.
  const sailing = (i: number) => `Sailing ${String(i + 1).padStart(2, '0')} from the north quay to the outer islands`
  const long = menuPort(['m1 AXMenuBarItem "Sailings" cancel,press,pick', '  m2 AXMenu "Sailings" cancel', ...Array.from({ length: 70 }, (_, i) => `    s${i} AXMenuItem "${sailing(i)}" cancel,press,pick`)].join('\n'))
  const many = await refused(long, ['Sailings', 'Nope'])
  assert.equal(many.message, 'no menu item "Nope" in Sailings; its items are in detail.available, but for 59: read them all with menubar: true and ref m1. Nothing was pressed.')
  assert.deepEqual(many.detail, { reason: 'missing', path: ['Sailings', 'Nope'], index: 1, found: ['Sailings'], missing: 'Nope', available: Array.from({ length: 11 }, (_, i) => sailing(i)), more: 59, ref: 'm1', pressed: false })

  // Window and Open Recent hold the titles of what the owner has open or had open. Nobody asked for those.
  const titled = () => menuPort([
    'm1 AXMenuBarItem "File" cancel,press,pick', '  m2 AXMenu "File" cancel', '    m3 AXMenuItem "Open Recent" cancel,press,pick', '      m4 AXMenu "Open Recent" cancel',
    '        m5 AXMenuItem "harbour-fares.txt" cancel,press,pick', '        m6 AXMenuItem "Clear Menu" cancel,press,pick',
    'm7 AXMenuBarItem "Window" cancel,press,pick', '  m8 AXMenu "Window" cancel', '    m9 AXMenuItem "Minimize" cancel,press,pick', '    m10 AXMenuItem "Harbour Fares" cancel,press,pick',
  ].join('\n'))
  for (const [path, index, ref] of [[['Window', 'Minimise'], 1, 'm7'], [['File', 'Open Recent', 'nope.txt'], 2, 'm3']] as const) {
    const error = await refused(titled(), [...path])
    assert.deepEqual(error.detail, { reason: 'missing', path, index, found: path.slice(0, index), missing: path[index], withheld: true, ref, pressed: false })
    assert.equal(/harbour/i.test(JSON.stringify(error.toJSON())), false, 'no title of a document reaches the caller')
  }
  // The same when the path ends at such a menu.
  const ends = await refused(titled(), ['File', 'Open Recent'])
  assert.deepEqual(ends.detail, { reason: 'submenu', path: ['File', 'Open Recent'], index: 1, found: ['File', 'Open Recent'], withheld: true, ref: 'm3', pressed: false })
  assert.match(ends.message, /^"File > Open Recent" is a menu, not a command, and a menu path ends at the item to choose; its items are not listed here, because the menu names windows, documents or pages of the owner: read it with menubar: true and ref m3\./)

  // In another language no title says which menu lists the windows. One that holds the title of a window of its app does.
  const bar = [
    'm1 AXMenuBarItem "Ablage" cancel,press,pick', '  m2 AXMenu "Ablage" cancel', '    m3 AXMenuItem "Sichern" cancel,press,pick', '    m4 AXMenuItem "Notizen" cancel,press,pick',
    'm5 AXMenuBarItem "Fenster" cancel,press,pick', '  m6 AXMenu "Fenster" cancel', '    m7 AXMenuItem "Zoomen" cancel,press,pick', '    m8 AXMenuItem "Fahrplan" cancel,press,pick',
  ].join('\n')
  const app = (title: string) => new MemoryHelper((op, fields) => op === 'ax_tree' ? readMenuBar(bar, fields)
    : op === 'windows' ? { windows: [{ window: 11, pid: 501, title }, { window: 12, pid: 777, title: 'Notizen' }] } : { method_used: 'ax' })
  for (const title of ['Fahrplan', 'Fahrplan (bearbeitet)']) {
    const windows = await refused(app(title), ['Fenster', 'Zomen'])
    assert.deepEqual(windows.detail, { reason: 'missing', path: ['Fenster', 'Zomen'], index: 1, found: ['Fenster'], missing: 'Zomen', withheld: true, ref: 'm5', pressed: false }, title)
  }
  // A window of another app with the title of a command changes nothing, and the menus of the bar are always named.
  const other = await refused(app('Fahrplan'), ['Ablage', 'Sichrn'])
  assert.deepEqual(other.detail?.available, ['Sichern', 'Notizen'])
  const menus = await refused(app('Ablage'), ['Bearbeiten', 'Kopieren'])
  assert.deepEqual(menus.detail?.available, ['Ablage', 'Fenster'])
})

test('the Services menu of the application menu is neither opened nor walked', async () => {
  const bar = (title: string, filled: boolean) => [
    'm1 AXMenuBarItem "Apple" cancel,press,pick', '  m2 AXMenu "Apple" cancel', '    m3 AXMenuItem "Restart…" cancel,press,pick',
    'm4 AXMenuBarItem "Timetable" cancel,press,pick', '  m5 AXMenu "Timetable" cancel', '    m6 AXMenuItem "About Timetable" cancel,press,pick',
    `    m7 AXMenuItem "${title}" cancel,press,pick`, `      m8 AXMenu "${title}" cancel`, ...(filled ? ['        m9 AXMenuItem "Look Up Route" cancel,press,pick'] : []),
    'm10 AXMenuBarItem "File" cancel,press,pick', '  m11 AXMenu "File" cancel', '    m12 AXMenuItem "Share" cancel,press,pick', '      m13 AXMenu "Share" cancel',
  ].join('\n')
  // It is known by its title, filled or not, and in any language as the one menu of the application menu that
  // lists nothing until it opens. Its commands are other apps'.
  for (const [title, filled] of [['Services', false], ['Services', true], ['Dienste', false]] as const) {
    const port = menuPort(bar(title, filled)), path = ['Timetable', title, 'Look Up Route']
    await assert.rejects(walker(port).menu(11, path), (error: unknown) => stopped('bad_request', { reason: 'services', path, index: 1, found: ['Timetable'], pressed: false },
      new RegExp(`^"Timetable > ${title}" is the Services menu: it holds other apps' commands`))(error) && (error as ScreenRefusal).retryable === false, title)
    assert.deepEqual(acts(port), [], `${title}: not pressed open to be read`)
  }
  // A menu of the application menu that lists its items is a menu like any other.
  const listed = menuPort(bar('Dienste', true))
  await walker(listed).menu(11, ['Timetable', 'Dienste', 'Look Up Route'])
  assert.deepEqual(acts(listed), ['press:m9'])
  // And elsewhere a menu that lists nothing is still opened to be read.
  const share = menuPort(bar('Services', false))
  await assert.rejects(walker(share).menu(11, ['File', 'Share', 'Post']), refusal('needs_foreground'))
  assert.deepEqual(acts(share), ['press:m12'])
})

test('the first item of the menu bar is the Apple menu whatever it is titled: a path keeps out of the item the helper names', async () => {
  // A Mac that titles its Apple menu otherwise: nothing in the bar is titled "Apple". The helper keeps the first
  // item of the bar shut and says which it is, and a path holds that item to be the Apple menu.
  const bar = (first: string) => [
    `m1 AXMenuBarItem "${first}" cancel,press,pick`, `  m2 AXMenu "${first}" cancel`, '    m3 AXMenuItem "Restart…" cancel,press,pick',
    'm4 AXMenuBarItem "Timetable" cancel,press,pick', '  m5 AXMenu "Timetable" cancel', '    m6 AXMenuItem "About Timetable" cancel,press,pick',
    '    m7 AXMenuItem "Dienste" cancel,press,pick', '      m8 AXMenu "Dienste" cancel',
    'm10 AXMenuBarItem "File" cancel,press,pick', '  m11 AXMenu "File" cancel', '    m12 AXMenuItem "Print" cancel,press,pick',
  ].join('\n')
  const placed = () => new MemoryHelper((op, fields) => op === 'ax_tree' ? readMenuBar(bar('Orchard'), fields, new Set(), 'm1') : { method_used: 'ax' })
  const onlyTheBar = (port: MemoryHelper, why: string) => assert.deepEqual([acts(port), port.of('ax_tree').map(t => t.ref ?? null)], [[], [null]], `${why}: the bar was read, nothing under its first item, and nothing pressed`)
  // The read's reply carries the ref, on a read of the menu bar only.
  const client = new HelperClient(placed())
  assert.equal((await client.axTree({ window: 11, menubar: true, maxDepth: 1 })).appleMenu, 'm1')
  assert.equal((await new HelperClient(new MemoryHelper(() => ({ text: '', refs: 0, truncated: false, apple_menu: 'm1' }))).axTree({ window: 11 })).appleMenu, undefined)

  // By its title on this Mac, in any case, and by the name "Apple": the path is refused before anything under the
  // item is read. The refusal says which item was taken for the Apple menu when it is not titled so.
  const byPlace = /^the first item of the menu bar \("Orchard"\) is the Apple menu, whatever it is titled: it is the Mac's \(Restart, Shut Down, Log Out\), and a menu path does not go into it\. Nothing was pressed\.$/
  for (const [path, message] of [[['Orchard', 'Restart…'], byPlace], [['orchard', 'Restart…'], byPlace], [['Apple', 'Restart…'], /^the Apple menu is the Mac's, not this app's/]] as const) {
    const port = placed()
    await assert.rejects(walker(port).menu(11, [...path]), (error: unknown) => stopped('bad_request', { reason: 'apple_menu', path: [...path], index: 0, found: [], pressed: false }, message)(error)
      && (error as ScreenRefusal).retryable === false, path.join(' > '))
    onlyTheBar(port, path.join(' > '))
  }
  // A caller that checks the path before it brings the app forward is refused the same way.
  const checked = placed()
  await assert.rejects(walker(checked).checkMenuPath(11, ['Orchard', 'Restart…']), stopped('bad_request', { reason: 'apple_menu', path: ['Orchard', 'Restart…'], index: 0, found: [], pressed: false }, byPlace))
  onlyTheBar(checked, 'checked')
  // Its items are not found from the bar either, and it is not offered as a menu.
  const offered = placed()
  await assert.rejects(walker(offered).menu(11, ['Restart…']), (error: unknown) => {
    assert.ok(refusal('stale_ref')(error), String(error))
    assert.deepEqual((error as ScreenRefusal).detail?.available, ['Timetable', 'File'])
    return true
  })
  assert.deepEqual(acts(offered), [])

  // The application menu is the one that stands after it. So the menu in it that lists nothing until it opens is
  // still known for Services, in any language, and is neither opened nor walked.
  const services = placed(), into = ['Timetable', 'Dienste', 'Look Up Route']
  await assert.rejects(walker(services).menu(11, into), stopped('bad_request', { reason: 'services', path: into, index: 1, found: ['Timetable'], pressed: false }))
  assert.deepEqual(acts(services), [], 'not pressed open to be read')
  // The second item is the app's own menu, whatever the first is titled: its command is pressed.
  const own = placed()
  await walker(own).menu(11, ['Timetable', 'About Timetable'])
  assert.deepEqual(acts(own), ['press:m6'])

  // A helper from before the place was asked names no item, and the title is then all there is to go by: a bar
  // whose Apple menu is titled "Apple" is kept out of as it was.
  const older = () => new MemoryHelper((op, fields) => {
    if (op !== 'ax_tree') return { method_used: 'ax' }
    const reply = { ...readMenuBar(bar('Apple'), fields) }
    delete reply.apple_menu
    return reply
  })
  const before = older()
  await assert.rejects(walker(before).menu(11, ['Apple', 'Restart…']), stopped('bad_request', { reason: 'apple_menu', path: ['Apple', 'Restart…'], index: 0, found: [], pressed: false }, /^the Apple menu is the Mac's, not this app's/))
  onlyTheBar(before, 'an older helper')
  await assert.rejects(walker(older()).menu(11, into), stopped('bad_request', { reason: 'services', path: into, index: 1, found: ['Timetable'], pressed: false }))
})

test('helper-backed health reflects grants, the lock screen and a missing helper', async () => {
  const port = new MemoryHelper()
  const client = new HelperClient(port)
  const ax = new AxBackend(client), events = new EventBackend(client, 'window'), fg = new EventBackend(client, 'foreground')
  assert.equal((await ax.health()).available, true)
  assert.deepEqual([events.id, fg.id], ['window_event', 'foreground_event'])
  port.hello = { ...port.hello, grants: { ax: false, screen: true } }
  assert.deepEqual([(await ax.health()).reason, (await events.health()).reason], ['no_grant', 'no_grant'])
  port.hello = { ...port.hello, grants: { ax: true, screen: true }, capabilities: { skylight_post: false } }
  assert.equal((await events.health()).available, false)
  assert.equal((await fg.health()).available, true, 'the real pointer does not need background posting')
  port.hello = { ...port.hello, locked: true }
  assert.deepEqual([(await ax.health()).reason, (await fg.health()).reason], ['locked', 'locked'])
  port.hello = { ...port.hello, locked: false, armed: false }
  assert.equal((await fg.health()).reason, 'stopped')
  const off = new AxBackend(new HelperClient(new OffHelperPort()))
  assert.equal((await off.health()).available, false)
})

// Events

test('only the foreground backend brings a window forward, as a focus act with no target', async () => {
  const port = new MemoryHelper((_op, fields) => ({ method_used: fields.method, took_focus: true }))
  const helper = new HelperClient(port)
  const result = await new EventBackend(helper, 'foreground').focusWindow(11, 'L1')
  assert.deepEqual(port.of('act'), [{ act: 'focus', window: 11, lease: 'L1', method: 'foreground' }])
  assert.deepEqual([result.methodUsed, result.tookFocus], ['foreground', true])
  await new EventBackend(helper, 'foreground').focusWindow(12)
  assert.deepEqual(port.of('act')[1], { act: 'focus', window: 12, method: 'foreground' })
  // A window event never changes which app is active, so the background backend does not pretend to.
  await assert.rejects(new EventBackend(helper, 'window').focusWindow(11, 'L1'), refusal('needs_foreground'))
  assert.equal(port.of('act').length, 2)
})

test('event acts carry the backend\'s method, and Layer 1 sends a background drag when asked', async () => {
  const port = new MemoryHelper((_op, fields) => ({ method_used: fields.method }))
  const client = new HelperClient(port)
  const bg = new EventBackend(client, 'window'), fg = new EventBackend(client, 'foreground')
  await bg.click(11, { point: { x: 5, y: 6 } }, { lease: 'L1', button: 'right', count: 2, mods: ['cmd'] })
  await bg.scroll(11, { ref: 'e2' }, 0, 5)
  await bg.type(11, 'hello', { target: { ref: 'e5' }, confirm: true })
  await bg.keys(11, ['cmd+s'])
  // No opinion here about whether macOS will deliver it: that is the router's call.
  assert.equal((await bg.drag(11, { point: { x: 1, y: 1 } }, { point: { x: 9, y: 9 } })).methodUsed, 'event')
  await fg.drag(11, { ref: 'e3' }, { point: { x: 9, y: 9 } }, { waypoints: [{ point: { x: 4, y: 4 } }], lease: 'L1' })
  assert.deepEqual(port.of('act'), [
    { window: 11, lease: 'L1', mods: ['cmd'], act: 'click', target: { point: { x: 5, y: 6 } }, button: 'right', count: 2, method: 'event' },
    { window: 11, act: 'scroll', target: { ref: 'e2' }, dx: 0, dy: 5, unit: 'line', method: 'event' },
    { window: 11, act: 'type', text: 'hello', target: { ref: 'e5' }, confirm: true, method: 'event' },
    { window: 11, act: 'keys', keys: ['cmd+s'], method: 'event' },
    { window: 11, act: 'drag', target: { point: { x: 1, y: 1 } }, path: [{ point: { x: 9, y: 9 } }], method: 'event' },
    { window: 11, lease: 'L1', act: 'drag', target: { ref: 'e3' }, path: [{ point: { x: 4, y: 4 } }, { point: { x: 9, y: 9 } }], method: 'foreground' },
  ])
})

test('an event backend can ask for a field\'s text to be replaced, and a refusal says where a value went instead', async () => {
  const port = new MemoryHelper((_op, fields) => ({ method_used: fields.method, effect: 'changed' }))
  const client = new HelperClient(port)
  await new EventBackend(client, 'window').setValue(11, 'e5', 'Pier 9', { lease: 'L1' })
  await new EventBackend(client, 'foreground').setValue(11, 'e5', 'Pier 9', { confirm: true })
  assert.deepEqual(port.of('act'), [
    { window: 11, lease: 'L1', act: 'set_value', target: { ref: 'e5' }, text: 'Pier 9', method: 'event' },
    { window: 11, act: 'set_value', target: { ref: 'e5' }, text: 'Pier 9', confirm: true, method: 'foreground' },
  ])
  // The other field is named by role and label. What it holds is the text that was sent, and never rides along.
  const elsewhere = refusalFromHelper({ error: 'failed', retryable: false, reason: 'wrong_field', focus_press: true, landed_in: { role: 'textField', label: 'Name', value: 'Window seat' } })
  assert.deepEqual([elsewhere.retryable, elsewhere.detail?.reason, elsewhere.detail?.focusPress, elsewhere.detail?.landedIn], [false, 'wrong_field', true, { role: 'textField', label: 'Name' }])
  assert.ok(!JSON.stringify(elsewhere.detail).includes('Window seat'))
  const odd = refusalFromHelper({ error: 'failed', landed_in: 'Name', focus_press: 'yes' })
  assert.deepEqual([odd.detail?.landedIn, odd.detail?.focusPress], [undefined, undefined])
})

test('an event backend asks whether keys from behind would reach a window, only of a helper that answers it, and says what those keys would be told', async () => {
  const elsewhere = { error: 'needs_foreground', detail: 'window 21 "Drafts" (Mail) has the keyboard, not window 11, so keys would go there; retry with method foreground, or act in window 21', reason: 'key_window', blocked_by: { window: 21, title: 'Drafts', app: 'Mail' } }
  let answer: () => HelperReply = () => ({ keys_reach: true })
  const port = new MemoryHelper(op => op === 'keys_reach' ? answer() : {})
  const client = new HelperClient(port)
  const behind = new EventBackend(client, 'window'), front = new EventBackend(client, 'foreground')
  // A helper whose hello does not say that it answers the question is not asked it.
  assert.equal(await behind.keysHeld(11), undefined)
  assert.equal(port.of('keys_reach').length, 0)
  port.hello = { ...port.hello, capabilities: { skylight_post: true, keys_reach: true } }
  // The keys would go: nothing is held, and the question named the window alone.
  assert.equal(await behind.keysHeld(11), undefined)
  assert.deepEqual(port.of('keys_reach'), [{ window: 11 }])
  // They would not: the answer is the refusal those keys would get, as the helper gave it. It is no act, so it
  // says nothing of input that went.
  answer = () => { throw refusalFromHelper({ ok: false, ...elsewhere }) }
  const held = await behind.keysHeld(11)
  assert.deepEqual([held?.code, held?.message, held?.retryable, held?.sent, held?.detail?.reason, held?.detail?.blockedBy],
    ['needs_foreground', elsewhere.detail, undefined, undefined, 'key_window', elsewhere.blocked_by])
  // In front the window comes forward for its keys, so nothing is asked.
  assert.equal(await front.keysHeld(11), undefined)
  assert.equal(port.of('keys_reach').length, 2)
  // A question that fails says nothing: a window that is gone or locked is answered for by the act that follows.
  for (const failed of [
    refusalFromHelper({ ok: false, error: 'no_window', detail: 'window 11 is gone' }),
    refusalFromHelper({ ok: false, error: 'locked', detail: 'the screen is locked or asleep' }),
    new ScreenRefusal('timeout', 'Clara Screen did not answer keys_reach within 30 s', { retryable: true }),
    new ScreenRefusal('needs_foreground', 'a refusal that is not the helper\'s'),
    new Error('the socket closed'),
  ]) {
    answer = () => { throw failed }
    assert.equal(await behind.keysHeld(11), undefined, failed.message)
  }
  assert.equal(port.of('act').length, 0, 'nothing was sent for any of it')
})

// The watch on the front for an act that goes past the helper

test('a front watch is asked for by the act\'s window, of a helper that watches the process that owns it, and its client says that the act is running until it reads it', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const port = new MemoryHelper((op, fields) => op === 'watch_front' && fields.window === undefined && fields.renew !== true ? { took_focus: true, focus_restored: false, focus_note: 'left' } : {})
  const client = new HelperClient(port)
  const agent = { id: 'agent-a', name: 'Agent A' }
  const settled = (): Promise<void> => new Promise(resolve => setImmediate(resolve))
  // A helper that watches by bundle id, as an older one does, is not asked: it would count the person's own browser.
  port.hello = { ...port.hello, capabilities: { skylight_post: true, watch_front: true } }
  assert.equal(await client.watchFront(11, agent, () => {}), undefined)
  assert.deepEqual(port.of('watch_front'), [])
  port.hello = { ...port.hello, capabilities: { skylight_post: true, watch_front: true, watch_front_window: true } }
  const watch = await client.watchFront(11, agent, () => {})
  assert.ok(watch)
  const sent = (): unknown[] => port.of('watch_front').map(f => [f.window, f.bundle, f.renew, f.by_act])
  assert.deepEqual(sent(), [[11, undefined, undefined, undefined]])
  // The act is still running: said every four seconds, so that the helper goes on handing the front back.
  t.mock.timers.tick(FRONT_RENEW_MS)
  t.mock.timers.tick(FRONT_RENEW_MS)
  await settled()
  assert.deepEqual(sent().slice(1), [[undefined, undefined, true, undefined], [undefined, undefined, true, undefined]])
  // Read with the act's own word. The helper's reason comes beside a front it left as it is.
  assert.deepEqual(await watch.read(true), { tookFocus: true, focusRestored: false, focusNote: 'left' })
  assert.deepEqual(sent().at(-1), [undefined, undefined, undefined, true])
  // Once read, nothing more is said for it.
  const said = sent().length
  t.mock.timers.tick(FRONT_RENEW_MS * 3)
  await settled()
  assert.equal(sent().length, said)
  // A watch that nobody reads, as when its act threw before its reply, is spoken for for two minutes and no longer:
  // that is how long the helper keeps it.
  assert.ok(await client.watchFront(11, agent, () => {}))
  const armed = sent().length
  for (let i = 0; i < 40; i += 1) t.mock.timers.tick(FRONT_RENEW_MS)
  await settled()
  assert.equal(sent().length - armed, 30)
})

test('a front watch that was read holds nothing up: it hears what the helper finds afterwards on a timer no process waits for, and stops hearing then', async () => {
  const port = new MemoryHelper()
  port.hello = { ...port.hello, capabilities: { skylight_post: true, watch_front: true, watch_front_window: true } }
  let listening = 0
  const listen = port.onEvent.bind(port)
  port.onEvent = listener => { listening += 1; const stop = listen(listener); return () => { listening -= 1; stop() } }
  const client = new HelperClient(port)
  const timers = (): number => process.getActiveResourcesInfo().filter(resource => resource === 'Timeout').length
  const watch = await client.watchFront(11, { id: 'agent-a', name: 'Agent A' }, () => {})
  assert.ok(watch)
  assert.deepEqual(port.of('watch_front').map(f => [typeof f.watch, f.window, f.agent]), [['string', 11, { id: 'agent-a', name: 'Agent A' }]])
  const before = timers()
  assert.equal(await watch.read(), undefined)
  // It hears the helper's event for two and a half seconds. A one-shot command that has replied does not wait for that.
  assert.deepEqual([listening, timers() - before], [1, 0])
  // Then it stops hearing: a server that runs for days does not keep a listener for every page act it made.
  const began = Date.now()
  while (listening > 0 && Date.now() - began < 10_000) await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(listening, 0)
  assert.ok(Date.now() - began >= 2_000, 'not before the helper has stopped looking')
})

// Whether input went out: what an act and an intent answer as `sent`

test('input is counted for the call it is part of: by every call around it, and by no call beside it', async () => {
  // Outside a counting call there is nothing to tell.
  noteSent()
  assert.equal(await countingSent(async said => said()), false, 'what was sent before the call is not its own')
  assert.equal(await countingSent(async said => { noteSent(); return said() }), true)
  // An act inside an intent, a step inside a batch: both count it.
  const nested = await countingSent(async outer => {
    const before = outer()
    const inner = await countingSent(async said => { await Promise.resolve(); noteSent(); return said() })
    return [before, inner, outer()]
  })
  assert.deepEqual(nested, [false, true, true])
  // Two calls that run at once do not see each other's input, however their turns fall.
  let go!: () => void
  const gate = new Promise<void>(resolve => { go = resolve })
  const quiet = countingSent(async said => { await gate; await new Promise(resolve => setTimeout(resolve, 5)); return said() })
  const busy = countingSent(async said => { await gate; noteSent(); return said() })
  go()
  assert.deepEqual(await Promise.all([quiet, busy]), [false, true])
  // A call that fails still knows what went out before it failed.
  let told: (() => boolean) | undefined
  await assert.rejects(countingSent(async said => { told = said; noteSent(); throw new Error('later') }), /later/)
  assert.equal(told?.(), true)
})

test('the helper says whether an act sent input, on its reply and on its refusal: the client takes it at its word', async () => {
  let reply: HelperReply = {}
  let thrown: ScreenRefusal | undefined
  const client = new HelperClient(new MemoryHelper(() => { if (thrown) throw thrown; return reply }))
  const press = { window: 11, lease: 'L1', act: 'press', target: { ref: 'e3' } } as const
  const acted = (request: Parameters<HelperClient['act']>[0] = press) => countingSent(async said => {
    try { return [(await client.act(request)).sent, said()] } catch (error) { return [(error as ScreenRefusal).sent, said()] }
  })

  reply = { method_used: 'ax', effect: 'changed', input_sent: true }
  assert.deepEqual(await acted(), [true, true])
  // A state verb that found things as wanted, and a window that was only brought forward.
  reply = { method_used: 'ax', effect: 'no_effect', already: true, checked: true, input_sent: false }
  assert.deepEqual(await acted({ ...press, act: 'action', name: 'check' }), [false, false])
  reply = { method_used: 'foreground', took_focus: true, input_sent: false }
  assert.deepEqual(await acted({ window: 11, lease: 'L1', act: 'focus', method: 'foreground' }), [false, false])

  // On a refusal it is `sent`, beside `retryable`, and the two are not the same thing: the act had begun (the
  // keyboard was moved to the field) and nothing was typed, or a value was written and the act may be sent again.
  thrown = refusalFromHelper({ ok: false, error: 'user_active', detail: 'The user is using this window', retryable: false, input_sent: false })
  assert.deepEqual([thrown.sent, thrown.retryable, thrown.toJSON().sent], [false, false, false])
  assert.deepEqual(await acted(), [false, false])
  thrown = refusalFromHelper({ ok: false, error: 'needs_foreground', detail: 'nothing was submitted: window 12 has the keyboard', retryable: true, input_sent: true })
  assert.deepEqual([thrown.sent, thrown.retryable], [true, true])
  assert.deepEqual(await acted(), [true, true])
  // A refusal that is worded again, for an act that went by another method than the one it asked for, keeps what the
  // helper said. This helper is older than `paste: false`, so text that may not be pasted goes as `event`.
  const typed = { window: 11, lease: 'L1', act: 'type', text: 'Pier 9', paste: false } as const
  const reworded = () => client.act(typed).then(() => assert.fail('the act was not refused'), (error: unknown) => error as ScreenRefusal)
  thrown = refusalFromHelper({ ok: false, error: 'user_active', detail: 'The user is using this window', retryable: false, typed_chars: 2, input_sent: true })
  const part = await reworded()
  assert.deepEqual([/in place of auto/.test(part.message), part.sent, part.retryable, part.detail?.typedChars], [true, true, false, 2])
  thrown = refusalFromHelper({ ok: false, error: 'user_active', detail: 'The user is using this window', retryable: false, input_sent: false })
  assert.deepEqual([(await reworded()).sent, await acted(typed)], [false, [false, false]])
  // The count of a refused key sequence has the name `sent` on the wire, and stays where it was.
  const sequence = refusalFromHelper({ ok: false, error: 'failed', detail: 'key 3 of 4 was refused', retryable: false, index: 2, count: 4, sent: 2, combos_sent: 2, input_sent: true })
  assert.deepEqual([sequence.sent, sequence.detail?.sent, sequence.detail?.combosSent], [true, 2, 2])
  // A refusal of anything but an act says nothing of it, and neither does its JSON.
  const read = refusalFromHelper({ ok: false, error: 'stale_ref', detail: 'e3 was read 62 s ago', retryable: true })
  assert.deepEqual([read.sent, 'sent' in read.toJSON(), Object.keys(new ScreenRefusal('busy', 'held').toJSON())], [undefined, false, ['code', 'message']])
  assert.deepEqual(new ScreenRefusal('timeout', 'late', { sent: true, retryable: false }).toJSON(), { code: 'timeout', message: 'late', retryable: false, sent: true })
})

test('a helper that does not say whether input went out is read by what it answered, and what is not known counts as sent', async () => {
  let reply: HelperReply = {}
  let fails: (() => unknown) | undefined
  const client = new HelperClient(new MemoryHelper(() => { if (fails) throw fails(); return reply }))
  const press = { window: 11, lease: 'L1', act: 'press', target: { ref: 'e3' } } as const
  // Whether the call counted input, and whether the result itself said so: it says only what the helper said.
  const went = (request: Parameters<HelperClient['act']>[0] = press) => countingSent(async said => {
    const result = await client.act(request).catch(() => undefined)
    assert.equal(result !== undefined && 'sent' in result, false)
    return said()
  })
  const refused = (fields: Record<string, unknown>) => { fails = () => refusalFromHelper({ ok: false, ...fields }); return went() }

  // An answered act was sent, but for the two that send nothing: a state verb or a choose that found things as
  // wanted, and a focus that names no element.
  reply = { method_used: 'ax', effect: 'changed' }
  assert.equal(await went(), true)
  reply = { method_used: 'ax', effect: 'no_effect', already: true, checked: true }
  assert.equal(await went({ ...press, act: 'action', name: 'check' }), false)
  reply = { chosen: 'Suite', value_after: 'Suite', verified: true, delivery: 'none', already: true, effect: 'no_effect' }
  assert.equal(await went({ ...press, act: 'action', name: 'choose', text: 'Suite' }), false)
  reply = { method_used: 'foreground', took_focus: true }
  assert.equal(await went({ window: 11, lease: 'L1', act: 'focus', method: 'foreground' }), false)
  assert.equal(await went({ window: 11, lease: 'L1', act: 'focus', target: { ref: 'e5' } }), true, 'a focus by ref is the act')

  // A refusal is read by what that helper did say: a count or a mark of input first, then the flag, which it sets
  // from whether the act had begun.
  const nothing: [string, Record<string, unknown>][] = [
    ['before the act was looked at', { error: 'stale_ref', detail: 'e3 was read 62 s ago' }],
    ['nothing had left the helper', { error: 'user_active', detail: 'The user is using this window', retryable: true }],
    ['the window has to come forward', { error: 'needs_foreground', detail: 'window 12 has the keyboard, not window 11', retryable: true }],
    ['a reason beside the flag', { error: 'failed', detail: 'the state could not be read', retryable: true, reason: 'state_unknown' }],
    ['a press the element has no action for', { error: 'failed', detail: 'press is not supported here (AXError -25205)', retryable: true, reason: 'unsupported_action' }],
    // The pasteboard's count moves when anyone copies, so it is no mark of input.
    ['a pasteboard that moved meanwhile', { error: 'user_active', detail: 'The user is using this window', retryable: true, clipboard_changed: true }],
  ]
  for (const [what, fields] of nothing) assert.equal(await refused(fields), false, what)
  const something: [string, Record<string, unknown>][] = [
    ['text that stopped part-way', { error: 'user_active', detail: 'The user is using this window', retryable: false, typed_chars: 3 }],
    ['keys that stopped part-way', { error: 'failed', detail: 'key 3 was refused', retryable: false, combos_sent: 2 }],
    ['a click that went for the keyboard', { error: 'needs_foreground', detail: 'another field kept the keyboard', retryable: true, reason: 'focus_elsewhere', focus_click: true }],
    ['a way of clicking that was delivered, whatever the flag beside it', { error: 'needs_foreground', detail: 'the press was delivered and the control still reads closed', retryable: true, reason: 'still_closed', tried: [{ method: 'ax', result: 'no_change', delivered: true }] }],
    ['a value that was written before its Return was held back', { error: 'needs_foreground', detail: 'nothing was submitted: window 12 has the keyboard, not window 11', retryable: true }],
    ['a value write the control ignored, from a helper that called it retryable', { error: 'failed', detail: 'the control kept its value', retryable: true, reason: 'write_ignored' }],
    ['a Select All that may have gone, from the same helper', { error: 'failed', detail: 'the text could not be shown to be selected', retryable: true, reason: 'selection_unconfirmed' }],
    ['an app with no Select All, where the field\'s own selection may have been written first', { error: 'needs_foreground', detail: 'Browser has no Select All to press in the background; nothing was typed; retry with method foreground', retryable: true, reason: 'no_select_all' }],
    ['a press whose answer is not known', { error: 'timeout', detail: 'press did not return within 2 s', retryable: false, reason: 'delivery_unknown' }],
    ['an act that had begun and names no reason', { error: 'failed', detail: 'press failed (cannot complete); it may have happened', retryable: false }],
    // That helper does not say how far an act got once it had begun, and a reason does not settle it: a dropdown
    // that was opened first and a value that was written first give the same ones. Not known counts as sent.
    ['an act that had begun, with a reason', { error: 'failed', detail: 'the element refused the value', retryable: false, reason: 'not_settable' }],
    ['a choose that opened the list and found the option disabled', { error: 'failed', detail: 'option "Suite" is disabled', retryable: false, reason: 'disabled', opened: 'ax_press' }],
  ]
  for (const [what, fields] of something) assert.equal(await refused(fields), true, what)

  // The port's own words: a request that was never written sent nothing, and one whose reply was lost may have run.
  fails = () => new ScreenRefusal('unavailable', 'Clara Screen is not connected', { retryable: true })
  assert.equal(await went(), false)
  fails = () => new ScreenRefusal('timeout', 'Clara Screen did not answer the act within 30 s', { retryable: false, detail: { reason: 'delivery_unknown', op: 'act' } })
  assert.equal(await went(), true)
  // What is no refusal at all says nothing either way, so it is not known.
  fails = () => new TypeError('not a reply')
  assert.equal(await went(), true)
})

test('a helper that does not say it has one refusal for a window that stays behind, before any input and after a write: for an act that writes first it is not read as nothing sent', async () => {
  let fields: Record<string, unknown> = {}
  const client = new HelperClient(new MemoryHelper(() => { throw refusalFromHelper({ ok: false, ...fields }) }))
  // What the refusal says of itself, and whether the call it was part of counted input.
  const refused = (request: Parameters<HelperClient['act']>[0], answer: Record<string, unknown>) => countingSent(async said => {
    fields = answer
    const error = await client.act(request).then(() => assert.fail('the act was not refused'), (e: unknown) => e as ScreenRefusal)
    return { sent: error.sent, counted: said(), retryable: error.retryable, message: error.message }
  })
  const stayed = { error: 'failed', detail: 'Notes (pid 200) did not come forward; nothing was sent', retryable: true }
  const asIs = { sent: undefined, counted: false, retryable: true, message: stayed.detail }
  const field = { window: 11, lease: 'L1', target: { ref: 'e5' }, text: 'Pier 9' } as const
  const older = 'The running Clara Screen helper is older than sent on its refusals and says this after a write as well'

  // A value in front is written by accessibility before the window is asked forward, for its keys or for its Return.
  // The same value again leaves the same field, so the call may still go again.
  for (const confirm of [true, false]) {
    assert.deepEqual(await refused({ ...field, act: 'set_value', method: 'foreground', ...(confirm ? { confirm } : {}) }, stayed), {
      sent: true, counted: true, retryable: true,
      message: `${stayed.detail}. ${older}: the value may be in the field by then, and the same call writes it again`,
    }, `confirm ${confirm}`)
  }
  // Text with a confirm is in before the window is asked forward again for the Return. The same call would put it
  // in a second time, so that one is not to be sent again.
  assert.deepEqual(await refused({ ...field, act: 'type', method: 'foreground', confirm: true }, stayed), {
    sent: true, counted: true, retryable: false,
    message: `${stayed.detail}. ${older}: the text may be in the field by then, so read the window before sending anything again`,
  })
  // The other refusals of that kind are read the same way: another window of the app kept the keyboard.
  const kept = { error: 'failed', detail: 'window 14 of Notes stayed the key window after raising window 11; nothing was sent', retryable: true }
  assert.equal((await refused({ ...field, act: 'set_value', method: 'foreground', confirm: true }, kept)).sent, true)

  // An act that writes nothing before its window is in front was refused before any input, as that helper says:
  // a click, keys, text with no confirm, and a value that was not sent in front at all.
  const press = { window: 11, lease: 'L1', act: 'click', target: { ref: 'e3' }, method: 'foreground' } as const
  for (const [what, request] of [
    ['a click in front', press],
    ['keys in front', { window: 11, lease: 'L1', act: 'keys', keys: ['return'], method: 'foreground' }],
    ['text with no confirm', { ...field, act: 'type', method: 'foreground' }],
    ['a value behind', { ...field, act: 'set_value', confirm: true }],
    ['a value by events', { ...field, act: 'set_value', confirm: true, method: 'event' }],
  ] as [string, Parameters<HelperClient['act']>[0]][]) assert.deepEqual(await refused(request, stayed), asIs, what)

  // Only that refusal is read this way: the helper's own failure, to be sent again, with no reason. One with a
  // reason says what it is, one with no flag was refused before the act was looked at, and another code is another
  // refusal. Each is read as it was.
  const value = { ...field, act: 'set_value', method: 'foreground', confirm: true } as const
  for (const [what, answer, counted] of [
    ['a reason beside the flag', { error: 'failed', detail: 'the value was not written (the app did not answer); nothing was sent', retryable: true, reason: 'settable_unknown' }, false],
    ['no flag', { error: 'stale_ref', detail: 'e5 was read 62 s ago' }, false],
    ['the person in the window', { error: 'user_active', detail: 'The user is using this window', retryable: true }, false],
    ['a value that is written and not submitted', { error: 'needs_foreground', detail: 'nothing was submitted: window 12 has the keyboard, not window 11', retryable: true }, true],
  ] as [string, Record<string, unknown>, boolean][]) {
    const read = await refused(value, answer)
    assert.deepEqual([read.sent, read.counted, read.message.includes(older)], [undefined, counted, false], what)
  }
  // A helper that says it is taken at its word, and its sentence is its own.
  const said = await refused(value, { ...stayed, input_sent: false })
  assert.deepEqual(said, { sent: false, counted: false, retryable: true, message: stayed.detail })
  const went = await refused(value, { error: 'failed', detail: 'Notes (pid 200) did not come forward; the rest of this act was not sent, and what it sent before that stays', retryable: true, input_sent: true })
  assert.deepEqual([went.sent, went.counted, went.retryable, went.message.includes(older)], [true, true, true, false])
})

test('an act that was written and never answered counts as sent, however its answer was lost: one that was never written does not', async () => {
  const seen: any[] = []
  const helper = await socketHelper((message, socket) => {
    seen.push(message)
    if (message.op === 'hello') return { ok: true }
    if (message.text === 'drop') socket.destroy()
    return undefined
  })
  const written = async (is: (message: any) => boolean) => { while (!seen.some(is)) await new Promise(resolve => setTimeout(resolve, 2)) }
  const type = (text: string) => ({ window: 11, lease: 'L1', act: 'type', text }) as const
  // The refusal the act ended with, and whether the call it was part of counts input as sent.
  const after = (port: SocketHelperPort, request: Parameters<HelperClient['act']>[0], timeoutMs?: number) => countingSent(async said => {
    const error = await new HelperClient(port).act(request, timeoutMs).then(() => undefined, (e: unknown) => e as ScreenRefusal)
    return [error?.code, error?.retryable, said()]
  })
  const port = new SocketHelperPort({ path: helper.path })
  const closing = new SocketHelperPort({ path: helper.path })
  try {
    // The helper did not answer in time, and the helper went away with the act pending.
    assert.deepEqual(await after(port, type('late'), 40), ['timeout', false, true])
    assert.deepEqual(await after(port, type('drop')), ['unavailable', false, true])
    // This side closed the connection with an act pending, and with a scroll, whose refusal names no reason.
    const pending = [after(closing, type('held')), after(closing, { window: 11, lease: 'L1', act: 'scroll', dy: 3 })]
    await written(m => m.text === 'held')
    await written(m => m.act === 'scroll')
    closing.close()
    assert.deepEqual(await Promise.all(pending), [['unavailable', false, true], ['unavailable', false, true]])
    // A helper that is not there was never written to.
    const none = new SocketHelperPort({ path: join(tmpdir(), `cs-none-${process.pid}.sock`), connectTimeoutMs: 300 })
    assert.deepEqual(await after(none, type('unsent')), ['unavailable', true, false])
  } finally { port.close(); closing.close(); await helper.close() }
})

test('a live pointer step counts as input when it presses, holds or scrolls: a bare move does not, and a step the helper refused was not made', async () => {
  let refuse: ScreenRefusal | undefined
  const client = new HelperClient(new MemoryHelper(() => { if (refuse) throw refuse; return { took_focus: false, left: false, right: false } }))
  const step = (extra: { left?: boolean; right?: boolean; scrollDy?: number } = {}) => countingSent(async said => {
    await client.pointerStep({ window: 11, lease: 'F1', x: 40, y: 60, left: false, right: false, ...extra }).catch(() => {})
    return said()
  })
  assert.equal(await step(), false, 'the pointer only moved')
  assert.equal(await step({ left: true }), true)
  assert.equal(await step({ right: true }), true)
  assert.equal(await step({ scrollDy: 3 }), true)
  refuse = refusalFromHelper({ ok: false, error: 'failed', detail: 'Notes is in front of that point; nothing was pressed', retryable: true })
  assert.equal(await step({ left: true }), false)
  refuse = new ScreenRefusal('timeout', 'Clara Screen did not answer the pointer action within 30 s', { retryable: false, detail: { reason: 'delivery_unknown', op: 'pointer_step' } })
  assert.deepEqual([await step({ left: true }), await step()], [true, false], 'a press whose reply was lost may have gone; a move is a move')
  // As the port words it for a step that was pending when this side closed the connection.
  refuse = new ScreenRefusal('unavailable', 'the helper connection was closed. The pointer action may have taken effect: read the window again before sending it again', { retryable: false, detail: { reason: 'delivery_unknown', op: 'pointer_step' } })
  assert.equal(await step({ right: true }), true)
})

// CDP

class FakeSocket implements WebSocketLike {
  sent: { id: number; method: string; params: Record<string, any> }[] = []
  private listeners: Record<string, ((event: any) => void)[]> = {}
  respond: (message: { id: number; method: string; params: Record<string, any> }) => unknown = () => ({})
  private opens: boolean
  constructor(open = true) { this.opens = open }
  /** Opens once someone is listening for it, however long after construction that is. */
  addEventListener(type: string, listener: (event: any) => void): void {
    (this.listeners[type] ??= []).push(listener)
    if (type === 'open' && this.opens) queueMicrotask(() => this.emit('open', {}))
  }
  emit(type: string, event: unknown): void { for (const l of this.listeners[type] ?? []) l(event) }
  send(data: string): void {
    const message = JSON.parse(data)
    this.sent.push(message)
    const result = this.respond(message)
    if (result === undefined) return
    queueMicrotask(() => this.emit('message', { data: JSON.stringify(result && typeof result === 'object' && 'error' in result ? { id: message.id, ...result } : { id: message.id, result }) }))
  }
  close(): void { queueMicrotask(() => this.emit('close', {})) }
  mouse(): string[] { return this.sent.filter(m => m.method === 'Input.dispatchMouseEvent').map(m => `${m.params.type}@${m.params.x},${m.params.y}:${m.params.buttons ?? '-'}`) }
}

// Who serves this page is asked of nobody, this machine's resolver included, unless a test says how.
const page = (socket: FakeSocket, extra: object = {}) => new CdpBackend({ wsUrl: 'ws://page/1', webSocket: () => socket, identify: async () => ({ reason: 'the endpoint is on another machine' }), ...extra })

test('input written to a page counts as sent for the call it is part of: a press, a key, text, a wheel and the answer to a dialog, not a read or a bare move', async () => {
  const socket = new FakeSocket()
  socket.respond = m => m.method === 'Runtime.evaluate' ? { result: { value: 1 } } : m.method === 'Bad.method' ? { error: { code: -32601, message: "'Bad.method' wasn't found" } } : {}
  const cdp = page(socket)
  const after = (run: () => Promise<unknown>) => countingSent(async said => { await run().catch(() => {}); return said() })
  assert.equal(await after(() => cdp.evaluate('1')), false, 'a read')
  assert.equal(await after(() => cdp.send('Bad.method')), false)
  assert.equal(await after(() => cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 5, y: 5 })), false, 'the pointer moved with no button held')
  assert.equal(await after(() => cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 5, y: 5, button: 'left', buttons: 1, clickCount: 1 })), true)
  assert.equal(await after(() => cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 5, y: 5, deltaX: 0, deltaY: 120 })), true)
  assert.equal(await after(() => cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', text: 'a' })), true)
  assert.equal(await after(() => cdp.send('Input.insertText', { text: 'Pier 9' })), true)
  assert.equal(await after(() => cdp.send('Page.handleJavaScriptDialog', { accept: true })), true)
  // A whole click is a move and then a press: counted.
  assert.equal(await after(() => cdp.click(40, 60)), true)
  // A key that only comes up is written without waiting for its answer, and is counted as it goes.
  assert.equal(await after(() => cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a' }, false)), true)
  cdp.close()
  // Input whose answer never comes was written all the same, and a read that is never answered was a read.
  const silent = new FakeSocket()
  silent.respond = m => m.method.startsWith('Input.') || m.method === 'Runtime.evaluate' ? undefined : {}
  const unanswered = page(silent, { timeoutMs: 30 })
  assert.equal(await after(() => unanswered.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 5, y: 5, button: 'left', buttons: 1, clickCount: 1 })), true)
  assert.equal(await after(() => unanswered.evaluate('document.title')), false)
  unanswered.close()
})

test('cdp sends id-matched commands: screenshot, click, wheel, insertText, evaluate', async () => {
  const socket = new FakeSocket()
  socket.respond = m => {
    if (m.method === 'Page.captureScreenshot') return { data: Buffer.from([0xff, 0xd8, 7]).toString('base64') }
    if (m.method === 'Runtime.evaluate') return m.params.expression.includes('throw') ? { result: {}, exceptionDetails: { text: 'Uncaught', exception: { description: 'Error: nope' } } } : { result: { value: [1280, 800, 2] } }
    if (m.method === 'Bad.method') return { error: { code: -32601, message: "'Bad.method' wasn't found" } }
    return {}
  }
  const cdp = page(socket)
  assert.equal(cdp.connected, false)
  assert.deepEqual([...await cdp.screenshot({ quality: 60 })], [0xff, 0xd8, 7])
  assert.deepEqual(socket.sent.slice(0, 2), [{ id: 1, method: 'Page.enable', params: {} }, { id: 2, method: 'Page.captureScreenshot', params: { format: 'jpeg', quality: 60 } }])
  assert.deepEqual(await cdp.viewport(), { width: 1280, height: 800, scale: 2 })

  socket.sent = []
  await cdp.click(100, 50)
  await cdp.click(10, 20, { button: 'right', count: 2 })
  assert.deepEqual(socket.mouse(), ['mouseMoved@100,50:0', 'mousePressed@100,50:1', 'mouseReleased@100,50:0', 'mouseMoved@10,20:0', 'mousePressed@10,20:2', 'mouseReleased@10,20:0', 'mousePressed@10,20:2', 'mouseReleased@10,20:0'])
  assert.deepEqual(socket.sent.filter(m => m.method === 'Input.dispatchMouseEvent' && m.params.type === 'mousePressed').map(m => m.params.clickCount), [1, 1, 2])

  socket.sent = []
  await cdp.wheel(300, 200, 0, 400)
  await cdp.insertText('héllo')
  await cdp.key('Enter', { code: 'Enter', keyCode: 13, text: '\r' })
  assert.deepEqual(socket.sent.map(m => [m.method, m.params.type ?? m.params.text]), [['Input.dispatchMouseEvent', 'mouseWheel'], ['Input.insertText', 'héllo'], ['Input.dispatchKeyEvent', 'keyDown'], ['Input.dispatchKeyEvent', 'keyUp']])
  assert.deepEqual([socket.sent[0]!.params.deltaX, socket.sent[0]!.params.deltaY], [0, 400])

  await assert.rejects(cdp.evaluate('throw new Error("nope")'), (e: unknown) => refusal('bad_request')(e) && /Error: nope/.test((e as Error).message))
  await assert.rejects(cdp.send('Bad.method'), (e: unknown) => refusal('bad_request')(e) && /wasn't found/.test((e as Error).message))
  assert.equal((await cdp.health()).available, true)
})

test('a cdp drag presses, moves with the button held, and releases at the end', async () => {
  const socket = new FakeSocket()
  const cdp = page(socket)
  await cdp.drag({ x: 0, y: 0 }, { x: 100, y: 40 }, { steps: 4 })
  assert.deepEqual(socket.mouse(), ['mouseMoved@0,0:0', 'mousePressed@0,0:1', 'mouseMoved@25,10:1', 'mouseMoved@50,20:1', 'mouseMoved@75,30:1', 'mouseMoved@100,40:1', 'mouseReleased@100,40:0'])
})

test('locate, focus and textState ask the page; a point alone needs no page work', async () => {
  const socket = new FakeSocket()
  const answers: unknown[] = [{ x: 60, y: 30, frame: { x: 10, y: 20, width: 100, height: 20 }, tag: 'button', text: 'Save' }, null]
  socket.respond = m => m.method === 'Runtime.evaluate' ? { result: { value: answers.length ? answers.shift() : true } } : {}
  const cdp = page(socket)
  assert.deepEqual(await cdp.locate({ name: 'Save', role: 'button' }), { x: 60, y: 30, frame: { x: 10, y: 20, width: 100, height: 20 }, tag: 'button', text: 'Save' })
  assert.match(socket.sent[1]!.params.expression, /"name":"Save","role":"button"/)
  assert.equal(await cdp.locate({ selector: '#missing' }), undefined)
  const before = socket.sent.length
  assert.deepEqual(await cdp.locate({ point: { x: 5, y: 6 } }), { x: 5, y: 6, frame: { x: 5, y: 6, width: 0, height: 0 } })
  assert.equal(socket.sent.length, before)

  answers.push({ x: 60, y: 30, frame: { x: 0, y: 0, width: 1, height: 1 } })
  socket.sent = []
  assert.equal(await cdp.focus({ selector: '#subject' }), true)
  assert.deepEqual(socket.sent.map(m => m.method), ['Runtime.evaluate', 'Input.dispatchMouseEvent', 'Input.dispatchMouseEvent', 'Input.dispatchMouseEvent', 'Runtime.evaluate'])

  answers.push({ present: true, visible: false, scrollTop: 0, scrollLeft: 0, x: 640, y: 400 })
  assert.equal((await cdp.textState('Chapter 9', '#list')).visible, false)
  assert.match(socket.sent.at(-1)!.params.expression, /\("Chapter 9", "#list"\)$/)

  answers.push(['Just a moment...', 'Verify you are human'])
  assert.equal((await cdp.blocker())?.kind, 'verification_gate')
})

test('an unreachable page is unavailable, a silent one times out, and a closed one fails what was waiting', async () => {
  const dead = new FakeSocket(false)
  const cdp = new CdpBackend({ wsUrl: 'ws://gone/1', webSocket: () => { queueMicrotask(() => dead.emit('error', { message: 'ECONNREFUSED' })); return dead } })
  await assert.rejects(cdp.send('Page.enable'), (e: unknown) => refusal('unavailable')(e) && (e as ScreenRefusal).retryable === true)
  const health = await cdp.health()
  assert.deepEqual([health.available, health.reason], [false, 'ECONNREFUSED'])

  const never = new CdpBackend({ wsUrl: 'ws://slow/1', webSocket: () => new FakeSocket(false), connectTimeoutMs: 30 })
  await assert.rejects(never.connect(), (e: unknown) => refusal('unavailable')(e) && /timed out/.test((e as Error).message))

  const silent = new FakeSocket()
  silent.respond = () => undefined
  const unanswered = page(silent, { timeoutMs: 30 })
  await assert.rejects(unanswered.send('Page.enable'), refusal('timeout'))
  const waiting = unanswered.send('Page.reload')
  await Promise.resolve()
  silent.emit('close', {})
  await assert.rejects(waiting, refusal('unavailable'))
  assert.equal(unanswered.connected, false)
})

test('a page that does not answer an input method may have taken it: not retryable, and a read still is', async () => {
  const lost = (run: (cdp: CdpBackend) => Promise<unknown>, socket: FakeSocket, extra: object = {}) => run(page(socket, extra)).then(() => undefined, e => e as ScreenRefusal)
  const shape = (e?: ScreenRefusal) => [e?.code, e?.retryable, e?.detail]

  // The page takes the press and holds its reply, as a click that opens an alert does. Nothing more is sent.
  const held = new FakeSocket()
  held.respond = m => m.method === 'Input.dispatchMouseEvent' && m.params.type === 'mousePressed' ? undefined : {}
  const click = await lost(cdp => cdp.click(40, 30), held, { timeoutMs: 30 })
  assert.deepEqual(shape(click), ['timeout', false, { reason: 'delivery_unknown', method: 'Input.dispatchMouseEvent' }])
  assert.match(click!.message, /^CDP Input\.dispatchMouseEvent did not answer within .*\. The input may have reached the page: read the page again before sending it again$/)
  assert.deepEqual(held.mouse(), ['mouseMoved@40,30:0', 'mousePressed@40,30:1'])

  // The connection going while the page has the input is the same answer, for text and keys as for the pointer.
  for (const [run, method] of [
    [(cdp: CdpBackend) => cdp.insertText('Ada Harbour'), 'Input.insertText'],
    [(cdp: CdpBackend) => cdp.key('Enter'), 'Input.dispatchKeyEvent'],
  ] as const) {
    const dropped = new FakeSocket()
    dropped.respond = m => { if (m.method !== method) return {}; queueMicrotask(() => dropped.emit('close', {})); return undefined }
    const gone = await lost(run, dropped)
    assert.deepEqual(shape(gone), ['unavailable', false, { reason: 'delivery_unknown', method }])
    assert.match(gone!.message, /^the DevTools connection closed\. The input may have reached the page: /)
  }

  // A scroll that was not answered may have happened as well, so it is not the same call to send again. It names no
  // reason: whoever scrolls reads the page before the next step, so a caller may go on and scroll another way.
  const rolling = new FakeSocket()
  rolling.respond = m => { if (m.method !== 'Input.dispatchMouseEvent') return {}; queueMicrotask(() => rolling.emit('close', {})); return undefined }
  const wheel = await lost(cdp => cdp.wheel(1, 2, 0, 100), rolling)
  assert.deepEqual(shape(wheel), ['unavailable', false, { method: 'Input.dispatchMouseEvent' }])
  assert.match(wheel!.message, /^the DevTools connection closed\. The input may have reached the page: /)

  // A pointer move with no button held presses nothing: a click whose first move was not answered did not happen and
  // is safe to send again. A move with the button held is a drag on its way, and that is input like the press.
  const unmoved = new FakeSocket()
  unmoved.respond = m => m.method === 'Input.dispatchMouseEvent' ? undefined : {}
  assert.deepEqual(shape(await lost(cdp => cdp.click(40, 30), unmoved, { timeoutMs: 30 })), ['timeout', true, undefined])
  assert.deepEqual(unmoved.mouse(), ['mouseMoved@40,30:0'])
  const dragging = new FakeSocket()
  dragging.respond = m => m.method === 'Input.dispatchMouseEvent' && m.params.type === 'mouseMoved' && m.params.buttons === 1 ? undefined : {}
  const dragged = await lost(cdp => cdp.drag({ x: 10, y: 10 }, { x: 50, y: 10 }, { steps: 2 }), dragging, { timeoutMs: 30 })
  assert.deepEqual(shape(dragged), ['timeout', false, { reason: 'delivery_unknown', method: 'Input.dispatchMouseEvent' }])
  assert.deepEqual(dragging.mouse(), ['mouseMoved@10,10:0', 'mousePressed@10,10:1', 'mouseMoved@30,10:1'])

  // A read changes nothing in the page, so it is still safe to ask again, and so is a page that was never reached.
  const silent = new FakeSocket()
  silent.respond = m => m.method === 'Runtime.evaluate' ? undefined : {}
  assert.deepEqual(shape(await lost(cdp => cdp.evaluate('document.title'), silent, { timeoutMs: 30 })), ['timeout', true, undefined])
  const closing = new FakeSocket()
  closing.respond = m => { if (m.method !== 'Page.getLayoutMetrics') return {}; queueMicrotask(() => closing.emit('close', {})); return undefined }
  assert.deepEqual(shape(await lost(cdp => cdp.send('Page.getLayoutMetrics'), closing)), ['unavailable', true, undefined])
  const dead = new FakeSocket(false)
  const unreached = await lost(cdp => cdp.click(1, 1), dead, { webSocket: () => { queueMicrotask(() => dead.emit('error', { message: 'ECONNREFUSED' })); return dead } })
  assert.deepEqual(shape(unreached), ['unavailable', true, undefined])
})

test('a page is a VlaSurface: the cursor is drawn before each frame and pointer state becomes mouse events', async () => {
  const socket = new FakeSocket()
  socket.respond = m => m.method === 'Page.captureScreenshot' ? { data: 'AQID' } : m.method === 'Runtime.evaluate' ? { result: { value: [1000, 500, 2] } } : {}
  const cdp = page(socket)
  const surface = await CdpVlaSurface.open(cdp)
  assert.deepEqual([surface.width, surface.height, surface.mouse.x, surface.mouse.y], [2000, 1000, 1000, 500])
  socket.sent = []
  assert.deepEqual([...await surface.captureJpeg()], [1, 2, 3])
  assert.deepEqual(socket.sent.map(m => m.method), ['Runtime.evaluate', 'Page.captureScreenshot'])
  assert.match(socket.sent[0]!.params.expression, /__clara_screen_cursor[\s\S]*\(500, 250\)$/, 'the cursor is placed in CSS pixels')

  socket.sent = []
  assert.deepEqual([...await surface.applyMouse(400, 200, true, false, 0)], [])
  assert.deepEqual([...await surface.applyMouse(800, 400, true, false, 0)], [])
  assert.deepEqual([...await surface.applyMouse(800, 400, false, false, 0)], ['left'])
  assert.deepEqual([...await surface.applyMouse(800, 400, false, true, 0)], [])
  assert.deepEqual([...await surface.applyMouse(800, 400, false, false, -3)], ['right'])
  assert.deepEqual(socket.mouse(), [
    'mouseMoved@200,100:0', 'mousePressed@200,100:1', 'mouseMoved@400,200:1', 'mouseMoved@400,200:1', 'mouseReleased@400,200:0',
    'mouseMoved@400,200:0', 'mousePressed@400,200:2', 'mouseMoved@400,200:2', 'mouseReleased@400,200:0', 'mouseWheel@400,200:-',
  ])
  assert.equal(socket.sent.at(-1)!.params.deltaY, 120)
  // Out of bounds is clamped to the frame.
  await surface.applyMouse(-50, 99999, false, false, 0)
  assert.deepEqual([surface.mouse.x, surface.mouse.y], [0, 999])
  socket.sent = []
  await surface.close()
  assert.match(socket.sent.at(-1)!.params.expression, /__clara_screen_cursor'\)\?\.remove\(\)/, 'closing takes the drawn pointer out of the page')

  const plain = new CdpVlaSurface(cdp, { width: 800, height: 600 }, { drawCursor: false })
  socket.sent = []
  await plain.captureJpeg()
  assert.deepEqual(socket.sent.map(m => m.method), ['Page.captureScreenshot'])
  assert.equal('clip' in socket.sent[0]!.params, false, 'the whole viewport unless a rect is set')
})

test('a page cut to a capture rect crops unclipped screenshots offscreen, and the cursor and mouse keep whole-page places', async () => {
  const socket = new FakeSocket()
  let nextWorld = 10
  let failStaleOnce = false
  socket.respond = m => {
    if (m.method === 'Page.captureScreenshot') return { data: Buffer.from([1, 2, 3]).toString('base64') }
    if (m.method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main-frame' } } }
    if (m.method === 'Page.createIsolatedWorld') return { executionContextId: ++nextWorld }
    if (m.method === 'Runtime.evaluate') {
      if (failStaleOnce && m.params.contextId === 12) {
        failStaleOnce = false
        return { error: { code: -32000, message: 'Cannot find context with specified id' } }
      }
      if (String(m.params.expression).includes('OffscreenCanvas')) return { result: { value: Buffer.from([9, 8, 7]).toString('base64') } }
      return { result: { value: undefined } }
    }
    return {}
  }
  const cdp = page(socket)
  // An 850x500 page at scale 1, of which the pointer model wants 800x500 from 25 pixels in.
  const surface = new CdpVlaSurface(cdp, { width: 850, height: 500 })
  surface.setCaptureRect({ x: 25, y: 0, w: 800, h: 500 })
  assert.deepEqual([surface.width, surface.height], [850, 500])
  await surface.applyMouse(825, 250, false, false, 0)
  socket.sent = []
  assert.deepEqual([...await surface.captureJpeg()], [9, 8, 7])
  const shot = socket.sent.find(m => m.method === 'Page.captureScreenshot')!
  assert.equal('clip' in shot.params, false, 'Page.captureScreenshot must never receive clip so headed Chrome does not shift')
  // Drawn at 825,250 in the page, the cursor lands at 800,250 after cropping off x=25.
  assert.match(socket.sent[0]!.params.expression, /\(825, 250\)$/)
  const cropEval = socket.sent.find(m => m.method === 'Runtime.evaluate' && String(m.params.expression).includes('OffscreenCanvas'))!
  assert.equal(cropEval.params.contextId, 11)
  assert.match(cropEval.params.expression, /\("AQID", 25, 0, 800, 500, 0\.85\)$/)

  // Reuses the cached isolated world on subsequent frames.
  socket.sent = []
  await surface.captureJpeg()
  assert.equal(socket.sent.some(m => m.method === 'Page.createIsolatedWorld'), false)
  assert.equal(socket.sent.find(m => m.method === 'Page.captureScreenshot')!.params.clip, undefined)

  socket.sent = []
  await surface.applyMouse(825, 250, true, false, 0)
  await surface.applyMouse(825, 250, false, false, 0)
  assert.deepEqual(socket.mouse(), ['mouseMoved@825,250:0', 'mousePressed@825,250:1', 'mouseMoved@825,250:1', 'mouseReleased@825,250:0'])

  // At two device pixels per CSS pixel, the unclipped screenshot is in frame pixels, so the crop uses frame pixels directly.
  const retina = new CdpVlaSurface(cdp, { width: 1000, height: 500, scale: 2 }, { drawCursor: false })
  retina.setCaptureRect({ x: 100, y: 50, w: 1800, h: 900 })
  socket.sent = []
  assert.deepEqual([...await retina.captureJpeg()], [9, 8, 7])
  assert.equal('clip' in socket.sent[0]!.params, false, 'non-zero y capture rect still captures unclipped')
  const retinaCrop = socket.sent.find(m => m.method === 'Runtime.evaluate')!
  assert.equal(retinaCrop.params.contextId, 12)
  assert.match(retinaCrop.params.expression, /\("AQID", 100, 50, 1800, 900, 0\.85\)$/)

  // Navigation destroys the isolated world; the cropper recreates it once and succeeds.
  failStaleOnce = true
  socket.sent = []
  assert.deepEqual([...await retina.captureJpeg()], [9, 8, 7])
  assert.equal(socket.sent.filter(m => m.method === 'Page.createIsolatedWorld').length, 1)
  assert.equal(socket.sent.filter(m => m.method === 'Runtime.evaluate').at(-1)!.params.contextId, 13)

  // A capture rect matching the whole surface or cleared skips cropping altogether.
  retina.setCaptureRect({ x: 0, y: 0, w: 2000, h: 1000 })
  socket.sent = []
  assert.deepEqual([...await retina.captureJpeg()], [1, 2, 3])
  assert.deepEqual(socket.sent.map(m => m.method), ['Page.captureScreenshot'])
  assert.equal('clip' in socket.sent[0]!.params, false)

  retina.setCaptureRect(undefined)
  socket.sent = []
  assert.deepEqual([...await retina.captureJpeg()], [1, 2, 3])
  assert.deepEqual(socket.sent.map(m => m.method), ['Page.captureScreenshot'])
  assert.equal('clip' in socket.sent[0]!.params, false)

  // If isolated worlds are unavailable on a target, cropping falls back cleanly to the main world.
  const noTreeSocket = new FakeSocket()
  noTreeSocket.respond = m => {
    if (m.method === 'Page.captureScreenshot') return { data: Buffer.from([1, 2, 3]).toString('base64') }
    if (m.method === 'Runtime.evaluate') return { result: { value: Buffer.from([4, 5, 6]).toString('base64') } }
    return {}
  }
  const fallback = new CdpVlaSurface(page(noTreeSocket), { width: 800, height: 600 }, { drawCursor: false })
  fallback.setCaptureRect({ x: 0, y: 50, w: 800, h: 500 })
  assert.deepEqual([...await fallback.captureJpeg()], [4, 5, 6])
  const fallbackEval = noTreeSocket.sent.find(m => m.method === 'Runtime.evaluate')!
  assert.equal('contextId' in fallbackEval.params, false)
})

function jpegDimensions(jpeg: Uint8Array): [number, number] {
  for (let i = 2; i + 9 < jpeg.length;) {
    if (jpeg[i] !== 0xff) throw new Error('not a JPEG')
    const marker = jpeg[i + 1]!
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return [(jpeg[i + 7]! << 8) | jpeg[i + 8]!, (jpeg[i + 5]! << 8) | jpeg[i + 6]!]
    }
    i += 2 + ((jpeg[i + 2]! << 8) | jpeg[i + 3]!)
  }
  throw new Error('no SOF header in JPEG')
}

// The tests below start a real browser, each through headlessChrome, which hands it over once it has started. A
// browser that is still starting is not what they time.
test('a browser that was started is waited for until it answers as a started one does, and one that does not is said not to have started', async () => {
  // A stand-in for a browser that has printed its DevTools port. It answers an ask for its pages after `listAfter`
  // ms, or never, lists its page from the `listsFrom`th ask on, and its page answers a command after `answers` ms,
  // or never.
  let asks = 0, listsFrom = 1
  let listAfter: number | undefined = 0
  let answers: (method: string) => number | undefined = () => 0
  const held = new Set<ReturnType<typeof setTimeout>>()
  const sockets: FakeSocket[] = [], closed = new Set<FakeSocket>()
  const server = createHttpServer((req, res) => {
    if (req.url !== '/json/list') { res.statusCode = 404; res.end(); return }
    asks += 1
    const listed = asks >= listsFrom ? [{ type: 'page', url: 'about:blank', title: '', webSocketDebuggerUrl: 'ws://stand-in/devtools/page/1' }] : []
    if (listAfter !== undefined) held.add(setTimeout(() => res.end(JSON.stringify(listed)), listAfter))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  const webSocket = (): WebSocketLike => {
    const socket = new FakeSocket()
    socket.respond = message => {
      const after = answers(message.method)
      if (after !== undefined) held.add(setTimeout(() => socket.emit('message', { data: JSON.stringify({ id: message.id, result: {} }) }), after))
      return undefined
    }
    socket.addEventListener('close', () => closed.add(socket))
    sockets.push(socket)
    return socket
  }
  const first = ['Page.enable', 'Runtime.evaluate', 'Emulation.setDeviceMetricsOverride']
  const settled = () => new Promise<void>(resolve => setTimeout(resolve, 0))
  try {
    // Slow to list its page and slow over each first command, and within the time a start is given: it has started.
    // Its page takes 1.6 s over its first answer, which is longer than the 1.5 s the library waits for a page's
    // first one. It was asked for its pages until it listed one, and its page was sent the first commands in turn.
    let enabled = 0
    listsFrom = 3; listAfter = 30; answers = method => method === 'Page.enable' && enabled++ === 0 ? 1_600 : 30
    await browserAnswers(port, { limit: 5_000, webSocket })
    assert.equal(asks, 3)
    assert.deepEqual([...new Set(sockets[0]!.sent.map(m => m.method))], first)
    assert.deepEqual(sockets[0]!.sent.at(-1)!.params, { width: 0, height: 0, deviceScaleFactor: 0, mobile: false }, 'an override that overrides nothing')
    await settled()
    assert.deepEqual([sockets.length, closed.has(sockets[0]!)], [1, true], 'one connection of its own, closed again')

    // The same browser given less time than it takes: that is the start, and the error says which answer did not come.
    const not = (what: string) => ({ message: `the browser did not start: ${what}` })
    asks = 0; listsFrom = 1; listAfter = undefined
    await assert.rejects(browserAnswers(port, { limit: 150, webSocket }), (error: Error) => {
      assert.match(error.message, new RegExp(`^the browser did not start: it listed no page at its DevTools port in 0\\.15 s \\(no DevTools endpoint at http://127\\.0\\.0\\.1:${port}: .+\\)$`))
      return true
    })
    // It answers and lists no page. The last ask may itself have run out of the time that was left.
    asks = 0; listsFrom = Infinity; listAfter = 0
    await assert.rejects(browserAnswers(port, { limit: 250, webSocket }), (error: Error) => {
      assert.match(error.message, /^the browser did not start: it listed no page at its DevTools port in 0\.25 s \((its list had no page|no DevTools endpoint at .+)\)$/)
      return true
    })
    assert.ok(asks > 1, 'asked again, not once')
    // Its process ended before it listed a page: the wait ends with it.
    asks = 0
    await assert.rejects(browserAnswers(port, { limit: 2_000, webSocket, gone: () => asks > 0 }), not('it exited before it listed a page at its DevTools port (its list had no page)'))
    assert.equal(asks, 1)
    assert.equal(sockets.length, 1, 'no page, so no socket was opened')

    // Its page answers none of its first commands, then all but the second, then all but the third. Each is given
    // the time of the start and no other: not the 10 s the library gives a call.
    listsFrom = 1
    for (const silent of first) {
      answers = method => method === silent ? undefined : 0
      const before: number = sockets.length, began = Date.now()
      await assert.rejects(browserAnswers(port, { limit: 300, webSocket }), not(`it gave no answer to ${silent}, one of its first commands, in 0.3 s`))
      assert.ok(Date.now() - began < 5_000, `${silent}: waited for ${Date.now() - began} ms where it was given 300`)
      await settled()
      assert.deepEqual([sockets.length, closed.has(sockets.at(-1)!)], [before + 1, true], `${silent}: one connection, closed again`)
      assert.equal(sockets.at(-1)!.sent.some(m => first.indexOf(m.method) > first.indexOf(silent)), false, `${silent}: nothing is sent after the command that got no answer`)
    }
  } finally {
    for (const timer of held) clearTimeout(timer)
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

test('CdpVlaSurface crops real Chrome Retina frames with non-zero y without sending clip or triggering viewport resize', { skip: installedChrome() ? false : 'no Chrome on this machine' }, async () => {
  const chrome = await headlessChrome(['--hide-scrollbars'])
  let cdp: CdpBackend | undefined
  try {
    cdp = await CdpBackend.discover(`http://127.0.0.1:${chrome.port}`)
    const screenshotParams: Record<string, unknown>[] = []
    const origSend = cdp.send.bind(cdp)
    cdp.send = (async (method: string, params: Record<string, unknown> = {}) => {
      if (method === 'Page.captureScreenshot') screenshotParams.push(params)
      return origSend(method, params)
    }) as typeof cdp.send

    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1000, height: 500, deviceScaleFactor: 2, mobile: false })
    const bandedPage = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
      <body style="margin:0;overflow:hidden">
        <div style="height:100px;background:#ff0000"></div>
        <div style="height:300px;background:#00ff00"></div>
        <div style="height:100px;background:#0000ff"></div>
      </body>`
    await cdp.send('Page.navigate', { url: `data:text/html;base64,${Buffer.from(bandedPage).toString('base64')}` })
    await new Promise(r => setTimeout(r, 150))

    const surface = await CdpVlaSurface.open(cdp)
    assert.deepEqual([surface.width, surface.height], [2000, 1000])
    assert.deepEqual(jpegDimensions(await surface.captureJpeg()), [2000, 1000])

    // Crop out top 200 frame px (red) and bottom 200 frame px (blue), plus 100px each side.
    // Place the pointer at frame (500, 400): after cropping (100, 200), the drawn cursor lands at (400, 200).
    await surface.applyMouse(500, 400, false, false, 0)
    surface.setCaptureRect({ x: 100, y: 200, w: 1800, h: 600 })
    const cropped = await surface.captureJpeg()
    assert.deepEqual(jpegDimensions(cropped), [1800, 600])
    assert.ok(screenshotParams.every(p => !('clip' in p)), 'never pass clip to Page.captureScreenshot')

    // Sample corners and cursor place of the cropped JPEG to verify alignment and green-only bounds.
    const samplePixel = async (jpeg: Uint8Array, px: number, py: number): Promise<number[]> => cdp!.evaluate<number[]>(`(async () => {
      const bytes = typeof Uint8Array.fromBase64 === 'function'
        ? Uint8Array.fromBase64(${JSON.stringify(Buffer.from(jpeg).toString('base64'))})
        : Uint8Array.from(atob(${JSON.stringify(Buffer.from(jpeg).toString('base64'))}), c => c.charCodeAt(0));
      const bmp = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
      const c = new OffscreenCanvas(bmp.width, bmp.height);
      const ctx = c.getContext('2d');
      ctx.drawImage(bmp, 0, 0);
      bmp.close();
      return [...ctx.getImageData(${px}, ${py}, 1, 1).data];
    })()`)
    const topLeft = await samplePixel(cropped, 10, 10)
    const bottomRight = await samplePixel(cropped, 1790, 590)
    const cursorBody = await samplePixel(cropped, 406, 218)
    assert.ok(topLeft[1]! > 220 && topLeft[0]! < 30 && topLeft[2]! < 30, `expected green at top-left, got ${topLeft}`)
    assert.ok(bottomRight[1]! > 220 && bottomRight[0]! < 30 && bottomRight[2]! < 30, `expected green at bottom-right, got ${bottomRight}`)
    assert.ok(cursorBody[1]! < 80, `expected dark cursor body near (406, 218) in cropped frame, got ${cursorBody}`)

    // Navigate to a second page with a resize counter to verify isolated-world recovery and zero viewport resize.
    const yellowPage = `<!doctype html><body style="margin:0;background:#ffff00;height:100vh"><script>window.__resizes=0;addEventListener('resize',()=>window.__resizes++)</script></body>`
    await cdp.send('Page.navigate', { url: `data:text/html;base64,${Buffer.from(yellowPage).toString('base64')}` })
    await new Promise(r => setTimeout(r, 150))

    const afterNav = await surface.captureJpeg()
    assert.deepEqual(jpegDimensions(afterNav), [1800, 600])
    const yellowPx = await samplePixel(afterNav, 10, 10)
    assert.ok(yellowPx[0]! > 220 && yellowPx[1]! > 220 && yellowPx[2]! < 30, `expected yellow after navigation, got ${yellowPx}`)
    assert.equal(await cdp.evaluate('window.__resizes'), 0, 'cropped capture must not trigger viewport resize')
    assert.ok(screenshotParams.every(p => !('clip' in p)), 'no screenshot call ever passed clip')
    await surface.close()
  } finally {
    cdp?.close()
    await chrome.stop()
  }
})

test('a window point placed in a real Chrome page lands on the element under it, and a point on the toolbar never reaches the page', { skip: installedChrome() ? false : 'no Chrome on this machine' }, async () => {
  const chrome = await headlessChrome()
  // Where the pictures of its looks go.
  const shots = mkdtempSync(join(tmpdir(), 'clara-cdp-point-'))
  let cdp: CdpBackend | undefined
  try {
    const page = cdp = await CdpBackend.discover(`http://127.0.0.1:${chrome.port}`)
    // The synthetic AX window stays fixed, so keep Chrome's viewport stable through startup and navigation too.
    await page.send('Emulation.setDeviceMetricsOverride', { width: 800, height: 600, deviceScaleFactor: 1, mobile: false })
    // One button, 40 pixels in and 60 down, 120 by 40, and a note of every pointer event the page gets.
    const form = `<!doctype html><title>Bakery order form</title><body style="margin:0;height:3000px">
      <button id="rye" style="position:fixed;left:40px;top:60px;width:120px;height:40px">Order rye</button>
      <script>window.__seen = []; for (const type of ['mousedown', 'mouseup', 'click', 'dblclick', 'contextmenu', 'wheel']) addEventListener(type, e => window.__seen.push([type, e.clientX, e.clientY, e.target.id || 'page']), true)</script></body>`
    await page.send('Page.navigate', { url: `data:text/html;base64,${Buffer.from(form).toString('base64')}` })
    for (let tries = 0; tries < 100 && !await page.evaluate('Array.isArray(window.__seen)').catch(() => false); tries++) await new Promise(r => setTimeout(r, 50))
    const seen = async (type: string): Promise<unknown[]> => (await page.evaluate<unknown[][]>('window.__seen')).filter(e => e[0] === type).map(e => e.slice(1))
    const view = await page.layout()
    assert.deepEqual([view.width, view.height, view.zoom, view.scale, view.visible, view.title], [800, 600, 1, 1, true, 'Bakery order form'])

    // The window a person would see the page in: below 121 points of tabs and toolbar, right of a 60-point side strip.
    const origin = { x: 60, y: 121 }
    const helper = new MemoryHelper(op => op === 'windows'
      ? { windows: [{ window: 42, pid: 7, bundle: 'org.chromium.Chromium', app: 'Chromium', title: 'Bakery order form', frame: { x: 0, y: 0, width: view.width + origin.x, height: view.height + origin.y }, onscreen: true }] }
      : op === 'ax_tree' ? { text: `e1 AXWebArea "Bakery order form" menu @${origin.x},${origin.y} ${view.width}×${view.height} in Group "Bakery order form"`, refs: 1, truncated: false, window: 42 } : {})
    const registry = new CapabilityRegistry({ helper })
    registry.attachCdp(page, { window: 42 })
    const session = new DesktopSession({ registry, userActive: () => false })
    const caller = { id: 'a', name: 'A' }

    // The button's centre is 100,80 in the page, so 160,201 in the window. Sent as it was, that point is below the button.
    const centre = { point: { x: 160, y: 201 } }
    await session.act(caller, { act: 'click', window: 42, target: centre, method: 'cdp' })
    assert.deepEqual(await seen('click'), [[100, 80, 'rye']])
    await session.act(caller, { act: 'click', window: 42, target: centre, method: 'cdp', count: 2 })
    assert.deepEqual(await seen('dblclick'), [[100, 80, 'rye']])
    await session.act(caller, { act: 'click', window: 42, target: centre, method: 'cdp', button: 'right' })
    assert.deepEqual(await seen('contextmenu'), [[100, 80, 'rye']])
    await session.act(caller, { act: 'drag', window: 42, target: centre, to: { point: { x: 360, y: 321 } }, method: 'cdp' })
    assert.deepEqual([(await seen('mousedown')).at(-1), (await seen('mouseup')).at(-1)], [[100, 80, 'rye'], [300, 200, 'page']])
    await session.act(caller, { act: 'scroll', window: 42, target: centre, dy: 2, method: 'cdp' })
    // A wheel event reaches the page a moment after DevTools has answered.
    for (let tries = 0; tries < 60 && !(await seen('wheel')).length; tries++) await new Promise(r => setTimeout(r, 50))
    assert.deepEqual(await seen('wheel'), [[100, 80, 'rye']])
    const routed = await session.intent(caller, { verb: 'click', window: 42, target: { point: { x: 199, y: 200 } } })
    assert.deepEqual([routed.ok, routed.backendUsed, (await seen('click')).at(-1)], [true, 'cdp', [139, 79, 'rye']])

    // A point on the toolbar goes by window events, and the page hears nothing of it.
    const heard = (await page.evaluate<unknown[]>('window.__seen')).length
    const toolbar = await session.intent(caller, { verb: 'click', window: 42, target: { point: { x: 160, y: 40 } } })
    assert.deepEqual([toolbar.ok, toolbar.backendUsed], [true, 'window_event'])
    assert.deepEqual(helper.of('act').map(a => [a.act, a.method, a.target]), [['click', 'event', { point: { x: 160, y: 40 } }]])
    await assert.rejects(session.act(caller, { act: 'click', window: 42, target: { point: { x: 160, y: 40 } }, method: 'cdp' }), refusal('bad_point'))
    assert.equal((await page.evaluate<unknown[]>('window.__seen')).length, heard)
    await session.close()

    // The same page with no window of its own: its points are the page's, and so are the pixels of a look at it.
    const alone = new CapabilityRegistry()
    const virtual = alone.attachCdp(page)
    const direct = new DesktopSession({ registry: alone, shotDir: shots })
    await direct.act(caller, { act: 'click', window: virtual, target: { point: { x: 100, y: 80 } } })
    const look = await direct.look(caller, { window: virtual })
    assert.equal(direct.shots.get(look.shot).page, true)
    await direct.act(caller, { act: 'click', window: virtual, target: { shot: look.shot, x: 50 * look.scale, y: 70 * look.scale } })
    assert.deepEqual((await seen('click')).slice(-2), [[100, 80, 'rye'], [50, 70, 'rye']])
    await direct.close()
  } finally {
    cdp?.close()
    await chrome.stop()
    rmSync(shots, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('page targets are discovered from a browser\'s DevTools endpoint', async () => {
  const server = createHttpServer((req, res) => {
    if (req.url !== '/json/list') { res.statusCode = 404; res.end(); return }
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify([
      { id: 'w', type: 'service_worker', title: 'sw', url: 'https://a/sw.js', webSocketDebuggerUrl: 'ws://127.0.0.1/devtools/page/w' },
      { id: 'a', type: 'page', title: 'Inbox', url: 'https://mail.example/inbox', webSocketDebuggerUrl: 'ws://127.0.0.1/devtools/page/a' },
      { id: 'b', type: 'page', title: 'Board', url: 'https://kanban.example/', webSocketDebuggerUrl: 'ws://127.0.0.1/devtools/page/b' },
    ]))
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  try {
    assert.deepEqual((await listCdpTargets(`${base}/json`)).map(t => t.id), ['a', 'b'])
    assert.equal((await CdpBackend.discover(base)).wsUrl, 'ws://127.0.0.1/devtools/page/a')
    const board = await CdpBackend.discover(base, { match: 'kanban', bundle: 'com.google.Chrome' })
    assert.deepEqual([board.wsUrl, board.title, board.bundle, board.surface], ['ws://127.0.0.1/devtools/page/b', 'Board', 'com.google.Chrome', 'headless-cdp'])
    await assert.rejects(CdpBackend.discover(base, { match: 'nothing' }), refusal('no_window'))
  } finally { await new Promise(r => server.close(r)) }
  await assert.rejects(listCdpTargets('http://127.0.0.1:9'), refusal('unavailable'))
})

// A page in a real window: window points and the page's own

test('an element\'s line gives its bounds in window points, and never from the app\'s own words', () => {
  const [area, button, text, liar, counted] = parseAxText([
    'e1 AXWebArea "Ferry timetable" menu @0,121 1240×469 in Group "Ferry timetable - Browser"',
    '  e2 AXButton "Book" press focused @40,161 120×40',
    '  e3 AXStaticText "Departures"',
    'e4 AXWebArea "@5,6 7×8" value="@1,2 3×4" menu in Group "@9,9 9×9"',
    'e5 AXWindow "Ferry timetable - Browser" raise @0,0 1240×590 (21 elements, 19 actionable)',
  ].join('\n'))
  assert.deepEqual(axBounds(area!), { x: 0, y: 121, width: 1240, height: 469 })
  assert.deepEqual(axBounds(button!), { x: 40, y: 161, width: 120, height: 40 })
  assert.equal(axBounds(text!), undefined)
  assert.equal(axBounds(liar!), undefined, 'a title, a value and a breadcrumb are quoted, and quoted text is not bounds')
  assert.deepEqual(axBounds(counted!), { x: 0, y: 0, width: 1240, height: 590 }, 'a skeleton line ends with its counts')
  assert.deepEqual(axBounds({ rest: 'menu @-8,-30 600×400' }), { x: -8, y: -30, width: 600, height: 400 })
  // The bounds are where the helper writes them: after the actions and the state, with only counts and a breadcrumb behind.
  assert.equal(axBounds({ rest: '@1,2 3×4 press' }), undefined)
  assert.deepEqual(axBounds({ rest: 'press @1,2 3×4 @5,6 7×8' }), { x: 5, y: 6, width: 7, height: 8 })
})

/**
 * What the helper's own renderer prints for a browser window whose page has each of these titles, read as a pointed
 * act reads it (role AXWebArea, with breadcrumbs). The page really shows at 0,121 and is 1240 by 469. The same
 * titles and lines are in native/Tests/ScreenCoreTests/PageFrameLinesTests.swift, which renders them: change both
 * together.
 */
const HOSTILE_TITLES: readonly (readonly [title: string, line: string, label: string])[] = [
  ['@0,0 1240×469 \\', 'e1 AXWebArea "@0,0 1240×469 \\" menu @0,121 1240×469 in Group "@0,0 1240×469 \\ - Browser"', '@0,0 1240×469 \\'],
  ['Tide "@0,0 1240×469" table', 'e1 AXWebArea "Tide \'@0,0 1240×469\' table" menu @0,121 1240×469 in Group "Tide \'@0,0 1240×469\' table - Browser"', 'Tide \'@0,0 1240×469\' table'],
  ['@0,0 1240×469', 'e1 AXWebArea "@0,0 1240×469" menu @0,121 1240×469 in Group "@0,0 1240×469 - Browser"', '@0,0 1240×469'],
  ['Ferry" menu @0,0 1240×469 in Group "Ferry', 'e1 AXWebArea "Ferry\' menu @0,0 1240×469 in Group \'Ferry" menu @0,121 1240×469 in Group "Ferry\' menu @0,0 1240×469 in Group \'Ferr…"', 'Ferry\' menu @0,0 1240×469 in Group \'Ferry'],
  ['Ferry\n@0,0 1240×469 in Group "x"', 'e1 AXWebArea "Ferry @0,0 1240×469 in Group \'x\'" menu @0,121 1240×469 in Group "Ferry @0,0 1240×469 in Group \'x\' - Brows…"', 'Ferry @0,0 1240×469 in Group \'x\''],
  ['Ferry" value="@0,0 1240×469', 'e1 AXWebArea "Ferry\' value=\'@0,0 1240×469" menu @0,121 1240×469 in Group "Ferry\' value=\'@0,0 1240×469 - Browser"', 'Ferry\' value=\'@0,0 1240×469'],
  [`${'a'.repeat(79)}\\ @0,0 1240×469`, `e1 AXWebArea "${'a'.repeat(79)}\\…" menu @0,121 1240×469 in Group "${'a'.repeat(40)}…"`, `${'a'.repeat(79)}\\…`],
  ['a\\"b', 'e1 AXWebArea "a\\\'b" menu @0,121 1240×469 in Group "a\\\'b - Browser"', 'a\\\'b'],
  ['', 'e1 AXWebArea "" menu @0,121 1240×469 in Group " - Browser"', ''],
]

test('a page\'s title cannot write its own bounds: a line is read as the helper writes it, with nothing escaped', async () => {
  for (const [title, line, label] of HOSTILE_TITLES) {
    const nodes = parseAxText(line)
    assert.equal(nodes.length, 1, line)
    assert.deepEqual([nodes[0]!.ref, nodes[0]!.role, nodes[0]!.label, nodes[0]!.value], ['e1', 'AXWebArea', label, undefined], line)
    assert.deepEqual(axBounds(nodes[0]!), { x: 0, y: 121, width: 1240, height: 469 }, line)
    // And the page is placed where it is, whatever it calls itself. A browser gives a title on one line.
    if (!title.includes('\n')) assert.deepEqual(await windowWithPage([line], { title }).registry.pageFrame(42), { x: 0, y: 121, width: 1240, height: 469, zoom: 1 }, line)
  }
  // A value ends at its own quote too, and a backslash before it is a backslash.
  const [field] = parseAxText('e2 AXTextField "Path" value="C:\\" press @10,20 300×24 in Group "Save \\"')
  assert.deepEqual([field!.label, field!.value, axBounds(field!)], ['Path', 'C:\\', { x: 10, y: 20, width: 300, height: 24 }])
})

test('a window point becomes the page\'s own point: less the page\'s origin, over its zoom, and only inside the page', () => {
  const frame = { x: 0, y: 121, width: 1240, height: 469, zoom: 1 }
  assert.deepEqual(pagePoint(frame, { x: 328, y: 300 }, 42), { x: 328, y: 179 })
  assert.deepEqual(pagePoint({ ...frame, zoom: 1.25 }, { x: 100, y: 181 }, 42), { x: 80, y: 48 })
  assert.deepEqual(pagePoint({ x: 300, y: 149, width: 940, height: 441, zoom: 0.8 }, { x: 304, y: 153 }, 42), { x: 5, y: 5 })
  // The edges: the first point of the page is in, the first point past it is out.
  assert.deepEqual(pagePoint(frame, { x: 0, y: 121 }, 42), { x: 0, y: 0 })
  assert.deepEqual(pagePoint(frame, { x: 1239.5, y: 589.5 }, 42), { x: 1239.5, y: 468.5 })
  for (const p of [{ x: 600, y: 40 }, { x: 600, y: 120.5 }, { x: -1, y: 300 }, { x: 1240, y: 300 }, { x: 600, y: 590 }, { x: Number.NaN, y: 300 }]) {
    assert.throws(() => pagePoint(frame, p, 42), (error: unknown) => refusal('bad_point')(error) && (error as ScreenRefusal).detail?.reason === 'outside_page', JSON.stringify(p))
  }
  assert.deepEqual((() => { try { pagePoint(frame, { x: 600, y: 40 }, 42) } catch (error) { return (error as ScreenRefusal).detail } })(), { reason: 'outside_page', window: 42, page: { x: 0, y: 121, width: 1240, height: 469 } })
  // A virtual window is the page itself: its points are the page's already.
  assert.deepEqual(pagePoint(undefined, { x: 600, y: 40 }, -1), { x: 600, y: 40 })
})

test('a page says how its viewport is shown: size with scroll bars, zoom, pinch scale, whether it is showing, and its title', async () => {
  const socket = new FakeSocket()
  let visual: Record<string, unknown> | undefined = { clientWidth: 977, clientHeight: 375.2, scale: 1, zoom: 1.25 }
  socket.respond = m => m.method === 'Page.getLayoutMetrics' ? { ...(visual ? { cssVisualViewport: visual } : {}) } : m.method === 'Runtime.evaluate' ? { result: { value: [992, 375, 'visible', 'Ferry timetable'] } } : {}
  const cdp = page(socket)
  assert.deepEqual(await cdp.layout(), { width: 992, height: 375, zoom: 1.25, scale: 1, visible: true, title: 'Ferry timetable' })
  assert.deepEqual(socket.sent.map(m => m.method).sort(), ['Page.enable', 'Page.getLayoutMetrics', 'Runtime.evaluate'])
  assert.match(socket.sent.find(m => m.method === 'Runtime.evaluate')!.params.expression, /innerWidth, innerHeight, document\.visibilityState, document\.title/)
  // A browser too old to say its zoom is taken at 100 %, where a zoomed page then fits no web area and is refused.
  visual = undefined
  assert.deepEqual([(await cdp.layout()).zoom, (await cdp.layout()).scale], [1, 1])
})

/**
 * A window 1240 by 590 whose tree lists these web areas, with a page attached that says this of its own viewport.
 * `areas` may be a function of the read, for a tree that changes or one a depth limit shows less of. `tree` is the
 * rest of what the helper answers: whether the read was cut short, what is open over the window, and the window's
 * size (`size: null` for a helper that cannot say).
 */
function windowWithPage(
  areas: string[] | ((read: { max_depth?: number }, nth: number) => string[]),
  view: { inner?: [number, number]; zoom?: number; scale?: number; visibility?: string; title?: string | (() => string) } = {},
  tree: { truncated?: boolean | ((read: { max_depth?: number }) => boolean); surfaces?: unknown[]; size?: [number, number] | null } = {},
) {
  const socket = new FakeSocket()
  socket.respond = m => m.method === 'Page.getLayoutMetrics' ? { cssVisualViewport: { scale: view.scale ?? 1, zoom: view.zoom ?? 1 } }
    : m.method === 'Runtime.evaluate' ? { result: { value: [...(view.inner ?? [1240, 469]), view.visibility ?? 'visible', typeof view.title === 'function' ? view.title() : view.title ?? 'Ferry timetable'] } } : {}
  let reads = 0
  const helper = new MemoryHelper((op, fields) => {
    if (op === 'window_info') return tree.size === null ? {} : { window: { window: 42, frame: { x: 100, y: 50, width: tree.size?.[0] ?? 1240, height: tree.size?.[1] ?? 590 } } }
    if (op !== 'ax_tree') return {}
    const lines = typeof areas === 'function' ? areas(fields, reads++) : areas
    return { text: lines.join('\n'), refs: lines.length, truncated: typeof tree.truncated === 'function' ? tree.truncated(fields) : tree.truncated ?? false, window: 42, ...(tree.surfaces ? { surfaces: tree.surfaces } : {}) }
  })
  const registry = new CapabilityRegistry({ helper })
  registry.attachCdp(page(socket), { window: 42 })
  return { registry, helper, socket, depths: () => helper.of('ax_tree').map(read => read.max_depth ?? 'whole') }
}
const lostAs = (reason: string) => (error: unknown) => refusal('bad_point')(error) && (error as ScreenRefusal).detail?.reason === reason

test('the registry finds a page inside its window from the tree\'s web area that is the page\'s size at its zoom', async () => {
  const toolbar = 'e1 AXWebArea "Ferry timetable" menu @0,121 1240×469 in Group "Ferry timetable - Browser"'
  const plain = windowWithPage([toolbar])
  assert.deepEqual(await plain.registry.pageFrame(42), { x: 0, y: 121, width: 1240, height: 469, zoom: 1 })
  // One read, two levels deep: the window's titled group, then the page. Nothing a page holds is walked.
  assert.deepEqual(plain.helper.of('ax_tree'), [{ window: 42, role: 'AXWebArea', fresh: true, max_bytes: 65536, max_depth: 2 }])
  // Measured every time: a bookmarks bar that appears moves the next answer.
  assert.deepEqual(await windowWithPage(['e1 AXWebArea "Ferry timetable" menu @0,149 1240×441'], { inner: [1240, 441] }).registry.pageFrame(42), { x: 0, y: 149, width: 1240, height: 441, zoom: 1 })
  // At 125 % the page counts 992 by 375 of its own pixels in the same 1240 by 469 points.
  assert.deepEqual(await windowWithPage([toolbar], { inner: [992, 375], zoom: 1.25 }).registry.pageFrame(42), { x: 0, y: 121, width: 1240, height: 469, zoom: 1.25 })
  assert.deepEqual(await windowWithPage(['e1 AXWebArea "Ferry timetable" menu @0,121 1240×469'], { inner: [1860, 704], zoom: 2 / 3 }).registry.pageFrame(42), { x: 0, y: 121, width: 1240, height: 469, zoom: 2 / 3 })
  // Docked DevTools and a side panel are web areas too, of other sizes; the page's frames come after it.
  const busy = ['e1 AXWebArea "DevTools" menu @0,400 1240×190', 'e2 AXWebArea "Ferry timetable" menu @0,121 900×279', '  e3 AXWebArea "Map" menu @0,121 900×279', '  e4 AXWebArea "Advert" menu @20,200 300×100', 'e5 AXWebArea "Reading list" menu @900,121 340×279']
  assert.deepEqual(await windowWithPage(busy, { inner: [900, 279] }).registry.pageFrame(42), { x: 0, y: 121, width: 900, height: 279, zoom: 1 })
  // Two pages side by side and the same size: the title picks this one, even cut short at 80 characters.
  const long = 'Bakery order form for the harbour kiosk, the ferry terminal cafe and the market stall on Sundays'
  const split = (right: string) => ['e1 AXWebArea "Ferry timetable" menu @0,121 620×469', `e2 AXWebArea "${right}" menu @620,121 620×469`]
  assert.equal((await windowWithPage(split('Bakery order form'), { inner: [620, 469], title: 'Bakery order form' }).registry.pageFrame(42))?.x, 620)
  assert.equal((await windowWithPage(split(`${long.slice(0, 80)}…`), { inner: [620, 469], title: long }).registry.pageFrame(42))?.x, 620)
  assert.equal((await windowWithPage(split('Say \'rye\''), { inner: [620, 469], title: 'Say "rye"' }).registry.pageFrame(42))?.x, 620, 'the tree writes a double quote as a single one')
  assert.equal((await windowWithPage(split('Rye loaf'), { inner: [620, 469], title: 'Rye\u2028loaf' }).registry.pageFrame(42))?.x, 620, 'and a line break as a space')
  // Only a title cut at 80 characters ends in an ellipsis that stands for the rest: a short one that does is another title.
  await assert.rejects(windowWithPage(split('Bakery…'), { inner: [620, 469], title: 'Bakery order form' }).registry.pageFrame(42), lostAs('page_not_found'))
  await assert.rejects(windowWithPage(split('Ferry timetable'), { inner: [620, 469] }).registry.pageFrame(42), lostAs('ambiguous'))
  // The title is the page's, or the area is some other page: a page with no title is not either of two that have one,
  // and a lone area of the right size under another title is not this page.
  await assert.rejects(windowWithPage(split('Bakery order form'), { inner: [620, 469], title: '' }).registry.pageFrame(42), lostAs('page_not_found'))
  await assert.rejects(windowWithPage([toolbar], { title: 'Bakery order form' }).registry.pageFrame(42), (error: unknown) => lostAs('page_not_found')(error) && /has the page's title/.test((error as Error).message))
  assert.deepEqual(await windowWithPage(['e1 AXWebArea "" menu @0,121 1240×469 in Group " - Browser"'], { title: '' }).registry.pageFrame(42), { x: 0, y: 121, width: 1240, height: 469, zoom: 1 })

  // Nothing is placed on a guess: a page that is not showing, a scaled page, no web area of that size, a title that only looks like bounds.
  await assert.rejects(windowWithPage([toolbar], { visibility: 'hidden' }).registry.pageFrame(42), (error: unknown) => lostAs('page_hidden')(error) && /background tab/.test((error as Error).message) && /covered/.test((error as Error).message)
    // Its advice is a way that works there: window events go to what the window shows, and an element found in the page needs no point.
    && !/use method event/.test((error as Error).message) && /\. A point by method event goes to what the window shows, which may not be this page: name an element of this page by its text or a selector instead \(an intent with strategy cdp needs no point\), or show the page first$/.test((error as Error).message))
  await assert.rejects(windowWithPage([toolbar], { scale: 2 }).registry.pageFrame(42), (error: unknown) => lostAs('page_scaled')(error) && /pinch/.test((error as Error).message) && /emulated/.test((error as Error).message) && /; use method event for a point, or name the element$/.test((error as Error).message))
  await assert.rejects(windowWithPage([toolbar], { inner: [390, 844] }).registry.pageFrame(42), lostAs('page_not_found'))
  await assert.rejects(windowWithPage(['e1 AXWebArea "@0,0 1240×469" menu in Group "@0,0 1240×469"']).registry.pageFrame(42), lostAs('page_not_found'))
  await assert.rejects(windowWithPage([]).registry.pageFrame(42), (error: unknown) => lostAs('page_not_found')(error) && /1240x469/.test((error as Error).message) && /method event/.test((error as Error).message))

  // A virtual window is the page itself, and a window with no page has nothing to place: neither asks anything.
  const headless = new CapabilityRegistry()
  const quiet = new FakeSocket()
  assert.equal(await headless.pageFrame(headless.attachCdp(page(quiet))), undefined)
  assert.equal(await plain.registry.pageFrame(7), undefined)
  assert.equal(quiet.sent.length, 0)
  // With no accessibility backend there is no saying where the page is.
  headless.attachCdp(page(new FakeSocket()), { window: 42 })
  await assert.rejects(headless.pageFrame(42), lostAs('no_accessibility'))
})

test('a read of the tree that was cut short is not the whole window: a page is placed only where no other page could be', async () => {
  const left = (title: string) => `e1 AXWebArea "${title}" menu @0,121 620×469 in Group "Left page - Browser"`
  const right = 'e2 AXWebArea "Right page" menu @620,121 620×469 in Group "Left page - Browser"'
  const cut = '… truncated at the 6000-element walk limit; use query, role, ref, or skeleton'
  const unknown = (error: unknown) => lostAs('page_frame_unknown')(error) && /cut short/.test((error as Error).message) && /method event/.test((error as Error).message)
  const half = { inner: [620, 469] as [number, number], title: 'Right page' }
  // Split view, this page on the right, 7000 elements in the left one: the helper's walk ends inside the left page and
  // lists that one alone. It is the right size, and it is not this page.
  await assert.rejects(windowWithPage([left('Left page'), cut], half, { truncated: true }).registry.pageFrame(42), unknown)
  // Not even when the page that was listed has this page's title: another of that size fits beside it, unseen.
  const twin = windowWithPage([left('Right page'), cut], half, { truncated: true })
  await assert.rejects(twin.registry.pageFrame(42), unknown)
  assert.deepEqual(twin.depths(), [2, 'whole'], 'room beside the page sends the read to the whole tree, and that one was cut')
  // The shallow reads list both pages and the title picks this one, but the whole tree, which could show a third, was cut.
  const shallow = windowWithPage(read => read.max_depth ? [left('Left page'), right] : [left('Left page'), cut], half, { truncated: read => !read.max_depth })
  await assert.rejects(shallow.registry.pageFrame(42), unknown)
  // With the whole tree read to its end, the same window is told apart by title.
  assert.equal((await windowWithPage([left('Left page'), right], half).registry.pageFrame(42))?.x, 620)

  // One page across the window, however much it holds: a read two levels deep lists it and never walks into it, so
  // the limit is not reached. No other page of that size has room in the window, so this is the page.
  const page = 'e1 AXWebArea "Ferry timetable" menu @0,121 1240×469 in Group "Ferry timetable - Browser"'
  const heavy = windowWithPage(read => read.max_depth ? [page] : [page, cut], {}, { truncated: read => !read.max_depth })
  assert.deepEqual(await heavy.registry.pageFrame(42), { x: 0, y: 121, width: 1240, height: 469, zoom: 1 })
  assert.deepEqual(heavy.depths(), [2])
  // A browser that keeps its page deeper is found by the whole read. Cut short after the page, that read is still
  // enough here, for the same reason: nothing of that size fits beside it.
  const deep = windowWithPage(read => read.max_depth ? [] : [page, cut], {}, { truncated: read => !read.max_depth })
  assert.deepEqual(await deep.registry.pageFrame(42), { x: 0, y: 121, width: 1240, height: 469, zoom: 1 })
  assert.deepEqual(deep.depths(), [2, 3, 4, 'whole'])
  // In a window twice as wide a second such page would fit, so the cut read settles nothing.
  await assert.rejects(windowWithPage(read => read.max_depth ? [] : [page, cut], {}, { truncated: read => !read.max_depth, size: [2480, 590] }).registry.pageFrame(42), unknown)
  // A helper that cannot say how large the window is leaves that to the caller, and with neither nothing is assumed.
  const old = () => windowWithPage(read => read.max_depth ? [] : [page, cut], {}, { truncated: read => !read.max_depth, size: null })
  await assert.rejects(old().registry.pageFrame(42), unknown)
  assert.deepEqual(await old().registry.pageFrame(42, { width: 1240, height: 590 }), { x: 0, y: 121, width: 1240, height: 469, zoom: 1 })
})

test('a page found once is read again by itself, and found afresh when it is no longer that element', async () => {
  const view = { inner: [1240, 469] as [number, number], visibility: 'visible' }
  let lines = ['e7 AXWebArea "Ferry timetable" menu @0,121 1240×469 in Group "Ferry timetable - Browser"']
  const w = windowWithPage(() => lines, view)
  assert.deepEqual(await w.registry.pageFrame(42), { x: 0, y: 121, width: 1240, height: 469, zoom: 1 })
  assert.deepEqual(await w.registry.pageFrame(42), { x: 0, y: 121, width: 1240, height: 469, zoom: 1 })
  assert.deepEqual(w.depths(), [2, 2], 'one read for each, two levels deep')
  assert.equal(w.helper.of('window_info').length, 1, 'whether another page could be there is settled when the page is found')
  // Still measured every time: a bookmarks bar moves the page, and the same element says where to.
  lines = ['e7 AXWebArea "Ferry timetable" menu @0,149 1240×441 in Group "Ferry timetable - Browser"']
  view.inner = [1240, 441]
  assert.deepEqual(await w.registry.pageFrame(42), { x: 0, y: 149, width: 1240, height: 441, zoom: 1 })
  assert.deepEqual(w.depths(), [2, 2, 2])
  // The element is known by its ref, so a new title on it is no reason to look again.
  lines = ['e7 AXWebArea "Ferry timetable 08:10" menu @0,149 1240×441 in Group "Ferry timetable 08:10 - Browser"']
  assert.equal((await w.registry.pageFrame(42))?.y, 149)
  assert.deepEqual(w.depths(), [2, 2, 2, 2])
  // A page load gives the page a new element: the old one is gone from the tree, and the page is found again as it was the first time.
  lines = ['e31 AXWebArea "Ferry timetable" menu @0,149 1240×441 in Group "Ferry timetable - Browser"']
  assert.equal((await w.registry.pageFrame(42))?.y, 149)
  assert.deepEqual(w.depths(), [2, 2, 2, 2, 2, 2])
  assert.equal(w.helper.of('window_info').length, 2)
  // The element is there but is not the page's size any more: not trusted, and nothing else in the tree is the page.
  view.inner = [800, 441]
  await assert.rejects(w.registry.pageFrame(42), lostAs('page_not_found'))
  // A page that is not showing is not looked for at all.
  view.inner = [1240, 441]; view.visibility = 'hidden'
  const reads = w.depths().length
  await assert.rejects(w.registry.pageFrame(42), lostAs('page_hidden'))
  assert.equal(w.depths().length, reads)
  // Attaching another page to the window forgets the element the last one was.
  view.visibility = 'visible'
  assert.equal((await w.registry.pageFrame(42))?.y, 149)
  w.registry.attachCdp(page(w.socket), { window: 42 })
  lines = ['e31 AXWebArea "Tide table" menu @0,149 1240×441 in Group "Tide table - Browser"']
  await assert.rejects(w.registry.pageFrame(42), lostAs('page_not_found'))
})

test('a tree that is a moment behind the page is read once more before the page is given up', async () => {
  // The page has its new title already; the tree gets it after the first look.
  const late = windowWithPage((_read, nth) => [`e1 AXWebArea "${nth < 4 ? 'Ferry timetable' : 'Ferry timetable 08:10'}" menu @0,121 1240×469`], { title: 'Ferry timetable 08:10' })
  assert.deepEqual(await late.registry.pageFrame(42), { x: 0, y: 121, width: 1240, height: 469, zoom: 1 })
  assert.deepEqual(late.depths(), [2, 3, 4, 'whole', 2])
  // So is a tree that does not list the page yet: a browser builds a page's part of it a moment after the page loads.
  const loading = windowWithPage((_read, nth) => nth < 4 ? [] : ['e1 AXWebArea "Ferry timetable" menu @0,121 1240×469'])
  assert.deepEqual(await loading.registry.pageFrame(42), { x: 0, y: 121, width: 1240, height: 469, zoom: 1 })
  // Once more, not for ever: a title the tree never has is another page's.
  const never = windowWithPage(['e1 AXWebArea "Ferry timetable" menu @0,121 1240×469'], { title: 'Tide table' })
  await assert.rejects(never.registry.pageFrame(42), lostAs('page_not_found'))
  assert.deepEqual(never.depths(), [2, 3, 4, 'whole', 2, 3, 4, 'whole'])
  // A window whose pages are simply another size is not waited for.
  const other = windowWithPage(['e1 AXWebArea "Ferry timetable" menu @0,121 1240×469'], { inner: [390, 844] })
  await assert.rejects(other.registry.pageFrame(42), lostAs('page_not_found'))
  assert.deepEqual(other.depths(), [2, 3, 4, 'whole'])
})

test('what is open over the window is in front of the page: a point under it is not sent to the page beneath', async () => {
  const line = 'e1 AXWebArea "Ferry timetable" menu @0,121 1240×469 in Group "Ferry timetable - Browser"'
  const surface = (role: string, label: string, local?: { x: number; y: number; width: number; height: number }, subrole?: string) =>
    ({ ref: 'e40', role, label, ...(subrole ? { subrole } : {}), ...(local ? { frame: { ...local, x: local.x + 100, y: local.y + 50 }, localFrame: local } : {}) })
  const under = (what: RegExp) => (error: unknown) => lostAs('under_surface')(error) && what.test((error as Error).message) && /method event/.test((error as Error).message)
  // A menu the window has open, as the same read of the tree reports it, with its place in window points.
  const menu = windowWithPage([line], {}, { surfaces: [surface('AXMenu', 'Bookmarks', { x: 300, y: 130, width: 200, height: 240 })] })
  const frame = await menu.registry.pageFrame(42)
  assert.deepEqual(frame, { x: 0, y: 121, width: 1240, height: 469, zoom: 1, over: [{ surface: 'menu', label: 'Bookmarks', frame: { x: 300, y: 130, width: 200, height: 240 } }] })
  assert.deepEqual(pagePoint(frame, { x: 100, y: 200 }, 42), { x: 100, y: 79 }, 'a point clear of the menu goes to the page')
  assert.throws(() => pagePoint(frame, { x: 350, y: 200 }, 42), under(/under the window's open menu "Bookmarks"/))
  assert.deepEqual((() => { try { pagePoint(frame, { x: 350, y: 200 }, 42) } catch (error) { return (error as ScreenRefusal).detail } })(),
    { reason: 'under_surface', window: 42, surface: { surface: 'menu', label: 'Bookmarks', frame: { x: 300, y: 130, width: 200, height: 240 } } })
  // The edges of the menu, and a point over the toolbar, which is outside the page whatever is open.
  assert.deepEqual(pagePoint(frame, { x: 299.5, y: 200 }, 42), { x: 299.5, y: 79 })
  assert.throws(() => pagePoint(frame, { x: 300, y: 130 }, 42), under(/menu/))
  assert.deepEqual(pagePoint(frame, { x: 500, y: 370 }, 42), { x: 500, y: 249 })
  assert.throws(() => pagePoint(frame, { x: 350, y: 60 }, 42), lostAs('outside_page'))
  // It is read with the page every time, so a menu that opens later is seen by the next act, and one that closed is gone.
  const later = { surfaces: undefined as unknown[] | undefined }
  const opened = windowWithPage([line], {}, later)
  assert.equal((await opened.registry.pageFrame(42))?.over, undefined)
  later.surfaces = [surface('AXMenu', '', { x: 300, y: 130, width: 200, height: 240 })]
  assert.deepEqual((await opened.registry.pageFrame(42))?.over, [{ surface: 'menu', label: '', frame: { x: 300, y: 130, width: 200, height: 240 } }])
  later.surfaces = undefined
  assert.equal((await opened.registry.pageFrame(42))?.over, undefined)
  // A dialog, a sheet and a popover are named for what they are.
  const kinds = await windowWithPage([line], {}, { surfaces: [
    surface('AXWindow', 'Leave site?', { x: 400, y: 200, width: 440, height: 160 }, 'AXDialog'), surface('AXSheet', 'Save', { x: 320, y: 121, width: 600, height: 300 }), surface('AXPopover', '', { x: 10, y: 130, width: 100, height: 60 }),
  ] }).registry.pageFrame(42)
  assert.deepEqual(kinds?.over?.map(c => c.surface), ['dialog', 'sheet', 'popover'])
  assert.throws(() => pagePoint(kinds, { x: 500, y: 250 }, 42), under(/under the window's open dialog "Leave site\?"/))
  assert.throws(() => pagePoint(kinds, { x: 50, y: 150 }, 42), under(/under the window's open popover;/))
  // One that does not say where it is may be over any point of the page, so none is sent.
  const placeless = await windowWithPage([line], {}, { surfaces: [surface('AXMenu', 'Edit'), { ref: 'e41', role: 'AXMenu', label: 'View', localFrame: { x: 0, y: 0, width: 0, height: 0 } }] }).registry.pageFrame(42)
  assert.deepEqual(placeless?.over, [{ surface: 'menu', label: 'Edit' }, { surface: 'menu', label: 'View' }])
  assert.throws(() => pagePoint(placeless, { x: 900, y: 500 }, 42), under(/not known to be clear of the window's open menu "Edit", which does not say where it is/))
  // Junk in that part of the reply is nothing open.
  assert.equal((await windowWithPage([line], {}, { surfaces: [null, 'menu'] }).registry.pageFrame(42))?.over, undefined)
})

// Registry

test('the registry reports each backend, and a missing pointer model is simply unconfigured', async () => {
  const port = new MemoryHelper(op => op === 'windows' ? { windows: [] } : {})
  const registry = new CapabilityRegistry({ helper: port })
  assert.equal(registry.surface, 'local-macos')
  assert.equal(registry.sharedWithUser, true)
  assert.deepEqual(registry.backends(), ['ax', 'window_event', 'foreground_event'])
  assert.deepEqual(registry.status(), {})
  const health = await registry.health()
  assert.deepEqual(Object.fromEntries(Object.entries(health).map(([id, h]) => [id, h.available ? 'up' : h.reason])), { ax: 'up', window_event: 'up', foreground_event: 'up', cdp: 'unconfigured', vla: 'unconfigured', decision: 'unconfigured' })
  assert.equal(registry.status().ax?.available, true)
  assert.equal(await registry.vlaAvailable(), false)

  // Configured but offline: still fast, and it does not touch the other backends.
  registry.vla = new VlaBackend({ endpoints: ['ws://127.0.0.1:9/ws'], healthTimeoutMs: 500 })
  const t0 = Date.now()
  const again = await registry.health()
  assert.ok(Date.now() - t0 < 1_500)
  assert.deepEqual([again.vla.available, again.vla.reason, again.ax.available], [false, 'unreachable', true])
  assert.equal(await registry.vlaAvailable(), false)
  assert.equal(registry.status().vla?.reason, 'circuit_open')
  assert.deepEqual(registry.backends(), ['ax', 'window_event', 'foreground_event', 'vla'])
})

test('pages attach as windows of their own, and a host with no helper is a headless surface', async () => {
  const socket = new FakeSocket()
  socket.respond = m => m.method === 'Runtime.evaluate' ? { result: { value: m.params.expression.includes('document.title, location.href') ? ['Board', 'https://kanban.example/'] : [1280, 800, 1] } } : {}
  const registry = new CapabilityRegistry()
  assert.equal(registry.surface, 'headless-cdp')
  assert.equal(registry.sharedWithUser, false)
  assert.equal(registry.helper, undefined)
  const first = registry.attachCdp(page(socket, { bundle: 'com.google.Chrome' }))
  const second = registry.attachCdp(page(new FakeSocket()))
  const bound = registry.attachCdp(page(new FakeSocket()), { window: 42 })
  assert.deepEqual([first, second, bound], [-1, -2, 42])
  assert.deepEqual(registry.cdpWindows(), [-1, -2, 42])
  assert.ok(registry.cdpFor(42))
  assert.equal(registry.cdpFor(7), undefined)
  const windows = await registry.virtualWindows()
  assert.deepEqual(windows[0], { window: -1, frame: { x: 0, y: 0, width: 1280, height: 800 }, bundle: 'com.google.Chrome', app: 'CDP page', title: 'Board', onScreen: true })
  assert.deepEqual(windows.map(w => w.window), [-1, -2], 'a page bound to a real window is not listed twice')
  const health = await registry.health()
  assert.deepEqual([health.cdp.available, health.ax.reason, health.vla.reason], [true, 'unconfigured', 'unconfigured'])
  assert.equal((health.cdp.detail?.targets as unknown[]).length, 3)
  registry.detachCdp(-2)
  assert.deepEqual(registry.cdpWindows(), [-1, 42])
})

test('the registry surfaces a blocker from the lock state, the window list, or a page', async () => {
  const windows: unknown[] = [{ window: 11, bundle: 'com.apple.Mail', app: 'Mail', title: 'Inbox', frame: { x: 0, y: 0, width: 1, height: 1 }, onscreen: true }]
  const port = new MemoryHelper(op => op === 'windows' ? { windows } : {})
  const registry = new CapabilityRegistry({ helper: port })
  assert.equal(await registry.detectBlocker(), undefined)
  windows.push({ window: 5, bundle: 'com.apple.UserNotificationCenter', app: 'UserNotificationCenter', title: '', frame: { x: 0, y: 0, width: 1, height: 1 }, onscreen: true })
  assert.deepEqual([(await registry.detectBlocker())?.kind, (await registry.detectBlocker())?.window], ['tcc_modal', 5])
  port.hello = { ...port.hello, locked: true }
  assert.deepEqual(await registry.detectBlocker(), { kind: 'locked', message: 'the screen is locked or asleep', surface: 'local-macos', detectedBy: 'helper.hello' })

  const socket = new FakeSocket()
  socket.respond = () => ({ result: { value: ['Security check', 'Please complete the security check to continue'] } })
  const headless = new CapabilityRegistry()
  const window = headless.attachCdp(page(socket))
  assert.deepEqual([(await headless.detectBlocker(window))?.kind, (await headless.detectBlocker(window))?.window], ['verification_gate', -1])
  assert.equal(await headless.detectBlocker(), undefined)
})

// Which browser serves a page

const HARBOR = '/Applications/Harbor Browser.app'
/** A machine that is not there: who listens on which port, where each process runs from, and which apps have which id. */
const machine = (asked: string[] = []): BrowserProbe => ({
  listeners: async (port, pid) => {
    asked.push(pid === undefined ? `listeners ${port}` : `listeners ${port} of ${pid}`)
    const all = ({ 9222: [4242], 9333: [77], 9444: [50], 9555: [61, 4242] } as Record<number, number[]>)[port] ?? []
    return pid === undefined ? all : all.filter(listening => listening === pid)
  },
  executable: async pid => ({
    4242: `${HARBOR}/Contents/MacOS/Harbor Browser`,
    61: `${HARBOR}/Contents/Frameworks/Harbor Framework.framework/Helpers/Harbor Helper.app/Contents/MacOS/Harbor Helper`,
    77: '/Applications/Tunnel.app/Contents/MacOS/tunnel-helper',
    50: '/opt/tools/headless-shell',
  } as Record<number, string>)[pid],
  bundleId: async app => { asked.push(`bundleId ${app}`); return ({ [HARBOR]: 'com.example.harbor', '/Applications/Tunnel.app': 'com.example.tunnel' } as Record<string, string>)[app] },
  addresses: () => ['127.0.0.1', '::1', 'fe80::1', '192.0.2.10', '2001:db8::10', 'fe80::1c2d:3e4f:5a6b:7c8d'],
  resolve: async name => {
    asked.push(`resolve ${name}`)
    const found = ({
      'harbor-mac.example': ['192.0.2.10', '2001:db8::10'], 'harbor-mac.local.': ['fe80::1c2d:3e4f:5a6b:7c8d%en0'],
      'build-box.example': ['198.51.100.7'], '127.0.0.1.example': ['198.51.100.8'], 'localhost.example': ['198.51.100.9'], 'notlocalhost': ['198.51.100.9'],
      'two-homes.example': ['192.0.2.10', '198.51.100.7'], 'empty.example': [],
    } as Record<string, string[]>)[name]
    if (!found) throw new Error(`getaddrinfo ENOTFOUND ${name}`)
    return found
  },
})
const says = (pid?: number) => async () => pid

test('the browser behind a local DevTools endpoint is the app whose process listens there, once the browser says that process is its own', async () => {
  const endpoint = (host: string, port: number) => `ws://${host}:${port}/devtools/page/A`
  assert.deepEqual(await identifyBrowser(endpoint('127.0.0.1', 9222), says(4242), machine()), { bundle: 'com.example.harbor' })
  assert.deepEqual(await identifyBrowser(endpoint('localhost', 9222), says(4242), machine()), { bundle: 'com.example.harbor' })
  assert.deepEqual(await identifyBrowser(endpoint('[::1]', 9222), says(4242), machine()), { bundle: 'com.example.harbor' })
  // A process inside the app is the app: the outermost bundle, not the helper's own. Only the process the browser
  // names is looked at, which is several times quicker than everything that listens on the port.
  const asked: string[] = []
  assert.deepEqual(await identifyBrowser(endpoint('127.0.0.1', 9555), says(61), machine(asked)), { bundle: 'com.example.harbor' })
  assert.deepEqual(asked, ['listeners 9555 of 61', `bundleId ${HARBOR}`])

  // A port forward listens, and the browser is some other process: its app is no more than a suspect. Everything
  // that listens on the port is looked at only now, when the process the browser named is not one of them.
  asked.length = 0
  assert.deepEqual(await identifyBrowser(endpoint('127.0.0.1', 9333), says(12), machine(asked)), { listeners: ['com.example.tunnel'], reason: 'the process that listens on the port is not the browser' })
  assert.deepEqual(asked, ['listeners 9333 of 12', 'listeners 9333', 'bundleId /Applications/Tunnel.app'])
  asked.length = 0
  assert.deepEqual(await identifyBrowser(endpoint('127.0.0.1', 9222), says(undefined), machine(asked)), { listeners: ['com.example.harbor'], reason: 'the browser did not say which process it is' })
  assert.deepEqual(asked, ['listeners 9222', `bundleId ${HARBOR}`])
  // A browser that will not say is not taken on trust either.
  assert.deepEqual(await identifyBrowser(endpoint('127.0.0.1', 9222), says(undefined), machine()), { listeners: ['com.example.harbor'], reason: 'the browser did not say which process it is' })
  // A browser that is a bare binary has no bundle id to go by, and a forward that is one leaves no suspect.
  assert.deepEqual(await identifyBrowser(endpoint('127.0.0.1', 9444), says(50), machine()), { reason: 'the browser is not an app with a bundle id' })
  assert.deepEqual(await identifyBrowser(endpoint('127.0.0.1', 9444), says(12), machine()), { reason: 'the process that listens on the port is not the browser' })
  assert.deepEqual(await identifyBrowser(endpoint('127.0.0.1', 9666), says(4242), machine()), { reason: 'no process of this user listens on the port' })

  // Another machine: nothing here can say who serves it, so once a name is resolved nothing is asked, the browser included.
  let browserAsked = 0
  asked.length = 0
  for (const remote of ['ws://build-box.example:9222/devtools/page/A', 'ws://192.0.2.7:9222/devtools/page/A', 'wss://127.0.0.1.example/devtools/page/A']) {
    assert.deepEqual(await identifyBrowser(remote, async () => { browserAsked += 1; return 4242 }, machine(asked)), { reason: 'the endpoint is on another machine' })
  }
  assert.deepEqual([asked, browserAsked], [['resolve build-box.example', 'resolve 127.0.0.1.example'], 0])
  assert.deepEqual(await identifyBrowser('not a url', says(4242), machine()), { reason: 'the endpoint is not a URL' })
  // What could not be found out is a reason, never an exception and never an identity. It is not an answer either:
  // `undecided` says to ask again, which none of the settled answers above does.
  const broken = { ...machine(), listeners: async () => { throw new Error('lsof is missing') } }
  assert.deepEqual(await identifyBrowser(endpoint('127.0.0.1', 9222), says(4242), broken), { reason: 'the listening process could not be read: lsof is missing', undecided: true })
  for (const part of ['executable', 'bundleId'] as const) {
    const slow = { ...machine(), [part]: async () => { throw new Error('ps did not answer in time') } }
    assert.deepEqual(await identifyBrowser(endpoint('127.0.0.1', 9222), says(4242), slow), { reason: 'the listening process could not be read: ps did not answer in time', undecided: true })
    assert.deepEqual(await identifyBrowser(endpoint('127.0.0.1', 9333), says(12), slow), { reason: 'the listening process could not be read: ps did not answer in time', undecided: true })
  }
  // A browser that could not be asked may still be the one that listens. What listens was read, and its app is held
  // against the page: an unidentified page for now (`unasked`, which says to ask the browser again), not an open
  // question.
  const unasked = async () => { throw new Error('the DevTools endpoint did not answer (ECONNRESET)') }
  const notAsked = 'the browser could not be asked which process it is: the DevTools endpoint did not answer (ECONNRESET)'
  assert.deepEqual(await identifyBrowser(endpoint('127.0.0.1', 9222), unasked, machine()), { listeners: ['com.example.harbor'], reason: notAsked, unasked: true })
  assert.deepEqual(await identifyBrowser(endpoint('127.0.0.1', 9444), unasked, machine()), { reason: notAsked, unasked: true })
  // Several processes of one app are one app.
  assert.deepEqual(await identifyBrowser(endpoint('127.0.0.1', 9555), unasked, machine()), { listeners: ['com.example.harbor'], reason: notAsked, unasked: true })
  // Two apps on the port: the browser may be either, and their rules may differ. That question is open.
  const shared = { ...machine(), listeners: async () => [4242, 77] }
  assert.deepEqual(await identifyBrowser(endpoint('127.0.0.1', 9222), unasked, shared), { listeners: ['com.example.harbor', 'com.example.tunnel'], reason: notAsked, undecided: true })
  // Every app that listens is held against the page once the lookup has settled, not only the first one listed.
  assert.deepEqual(await identifyBrowser(endpoint('127.0.0.1', 9222), says(undefined), shared), { listeners: ['com.example.harbor', 'com.example.tunnel'], reason: 'the browser did not say which process it is' })
  assert.deepEqual(await identifyBrowser(endpoint('127.0.0.1', 9222), says(12), shared), { listeners: ['com.example.harbor', 'com.example.tunnel'], reason: 'the process that listens on the port is not the browser' })
  assert.deepEqual(await identifyBrowser('ws://two-homes.example:9222/devtools/page/A', says(4242), shared), { listeners: ['com.example.harbor', 'com.example.tunnel'], reason: 'the endpoint\'s name leads to this machine and to another one' })
  assert.deepEqual(await identifyBrowser(endpoint('127.0.0.1', 9666), unasked, machine()), { reason: 'no process of this user listens on the port' })
})

test('an endpoint on this machine is on this machine however its address is written, and a name is judged by every address it leads to', async () => {
  const at = (host: string, port: number) => `ws://${host}:${port}/devtools/page/A`
  const tunnel = { listeners: ['com.example.tunnel'], reason: 'the process that listens on the port is not the browser' }
  const here = [
    // Loopback, all of it, in every notation a URL takes.
    '127.0.0.1', '127.9.8.7', '127.1', '0x7f.0.0.1', '2130706433', '[::1]', '[0:0:0:0:0:0:0:1]',
    // The unspecified address: a connection to it reaches this host.
    '0.0.0.0', '0', '[::]',
    // IPv4 inside IPv6.
    '[::ffff:127.0.0.1]', '[::ffff:7f00:1]', '[::ffff:0.0.0.0]', '[::ffff:192.0.2.10]',
    // localhost and the names under it, with or without the root dot, in any case.
    'localhost', 'LOCALHOST', 'localhost.', 'LocalHost.', 'pier.localhost', 'Pier.Two.Localhost.',
    // The addresses of this machine's own interfaces, and names that lead to nothing else.
    '192.0.2.10', '[2001:db8::10]', '[2001:DB8:0:0:0:0:0:10]', '[fe80::1c2d:3e4f:5a6b:7c8d]', 'harbor-mac.example', 'harbor-mac.local.',
  ]
  for (const host of here) {
    // The app that listens there is held against the page, and the browser that says so is believed.
    assert.deepEqual(await identifyBrowser(at(host, 9333), says(12), machine()), tunnel, `${host}: the listener`)
    assert.deepEqual(await identifyBrowser(at(host, 9222), says(4242), machine()), { bundle: 'com.example.harbor' }, `${host}: the browser`)
  }

  const asked: string[] = []
  let browserAsked = 0
  const browser = async () => { browserAsked += 1; return 4242 }
  for (const host of ['192.0.2.7', '198.51.100.7', '[2001:db8::7]', '[::ffff:192.0.2.7]', '[fe80::2]', '128.0.0.1', '126.255.255.255', 'build-box.example', '127.0.0.1.example', 'localhost.example', 'notlocalhost']) {
    assert.deepEqual(await identifyBrowser(at(host, 9222), browser, machine(asked)), { reason: 'the endpoint is on another machine' }, host)
  }
  assert.deepEqual([asked, browserAsked], [['resolve build-box.example', 'resolve 127.0.0.1.example', 'resolve localhost.example', 'resolve notlocalhost'], 0])

  // A name that leads here and elsewhere may have been followed to the other machine. What listens here counts
  // against the page, and nobody here is taken for its browser.
  assert.deepEqual(await identifyBrowser(at('two-homes.example', 9222), browser, machine()), { listeners: ['com.example.harbor'], reason: 'the endpoint\'s name leads to this machine and to another one' })
  assert.deepEqual(await identifyBrowser(at('two-homes.example', 9666), browser, machine()), { reason: 'no process of this user listens on the port' })
  assert.equal(browserAsked, 0)
  // A name that leads nowhere says nothing about where the endpoint is.
  assert.deepEqual(await identifyBrowser(at('adrift.example', 9222), browser, machine()), { reason: 'where the endpoint is could not be told: getaddrinfo ENOTFOUND adrift.example', undecided: true })
  assert.deepEqual(await identifyBrowser(at('empty.example', 9222), browser, machine()), { reason: 'where the endpoint is could not be told: empty.example has no address', undecided: true })
  assert.equal(browserAsked, 0)
})

test('this machine says who listens on a port, where that process runs from, and which app a bundle is', { skip: process.platform === 'darwin' ? false : 'reads macOS process and bundle metadata' }, async () => {
  const server = createHttpServer((_req, res) => { res.statusCode = 404; res.end() })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as AddressInfo).port
  const dir = mkdtempSync(join(tmpdir(), 'clara-cdp-app-'))
  const app = join(dir, 'Ferry Timetable.app')
  let listener: ChildProcess | undefined
  try {
    assert.deepEqual(await localProbe.listeners(port), [process.pid])
    // One process alone: it listens there, it listens elsewhere, it is not this user's to look at.
    assert.deepEqual([await localProbe.listeners(port, process.pid), await localProbe.listeners(port, process.ppid), await localProbe.listeners(port, 1)], [[process.pid], [], []])
    assert.equal(realpathSync((await localProbe.executable(process.pid))!), realpathSync(process.execPath))
    mkdirSync(join(app, 'Contents'), { recursive: true })
    writeFileSync(join(app, 'Contents/Info.plist'), '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.example.ferry</string></dict></plist>\n')
    assert.equal(await localProbe.bundleId(app), 'com.example.ferry')
    assert.equal(await localProbe.bundleId(join(dir, 'Missing.app')), undefined)
    assert.equal(await localProbe.executable(0x7ffffff0), undefined)
    assert.ok(localProbe.addresses().includes('127.0.0.1'), 'its own interfaces, loopback among them')
    assert.ok((await localProbe.resolve('localhost')).some(address => ['127.0.0.1', '::1'].includes(address)))
    // The whole chain on a real listener: this test process, which says it is the browser and is no app.
    assert.deepEqual(await identifyBrowser(`ws://127.0.0.1:${port}/devtools/page/A`, async () => process.pid), { reason: 'the browser is not an app with a bundle id' })

    // And on a process that runs from inside an app: this Node under the app's own name, listening on a port of
    // its own. Who listens is asked of the machine and not of the address, so every way to write this machine
    // finds the app, as the browser when it says so and as no more than a listener when another process does.
    mkdirSync(join(app, 'Contents/MacOS'))
    symlinkSync(process.execPath, join(app, 'Contents/MacOS/ferry'))
    listener = spawn(join(app, 'Contents/MacOS/ferry'), ['-e', 'const s = require("node:net").createServer(); s.listen(0, "127.0.0.1", () => console.log(s.address().port))'], { stdio: ['ignore', 'pipe', 'ignore'] })
    const running = listener
    const served = Number(await new Promise<string>((resolve, reject) => {
      running.stdout!.once('data', data => resolve(String(data)))
      running.once('error', reject)
      running.once('exit', () => reject(new Error('the scratch app ended before it listened')))
    }))
    const own = Object.values(networkInterfaces()).flat().find(entry => entry?.family === 'IPv4' && !entry.internal)?.address
    for (const host of ['127.0.0.1', '0.0.0.0', '[::ffff:127.0.0.1]', 'localhost.', '[::1]', ...(own ? [own] : [])]) {
      assert.deepEqual(await identifyBrowser(`ws://${host}:${served}/devtools/page/A`, async () => running.pid), { bundle: 'com.example.ferry' }, host)
    }
    for (const host of ['0.0.0.0', 'LOCALHOST.']) {
      assert.deepEqual(await identifyBrowser(`ws://${host}:${served}/devtools/page/A`, async () => process.pid), { listeners: ['com.example.ferry'], reason: 'the process that listens on the port is not the browser' }, host)
    }
  } finally {
    listener?.kill()
    await new Promise(r => server.close(r))
    rmSync(dir, { recursive: true, force: true })
  }
  assert.deepEqual(await localProbe.listeners(port), [], 'nothing listens once it is closed')
})

test('a tool that is missing, slow or broken has not answered, where one that finds nothing has', { skip: process.platform === 'darwin' ? false : 'runs macOS tools' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'clara-cdp-tools-'))
  const tool = (name: string, script: string): string => { const file = join(dir, name); writeFileSync(file, `#!/bin/sh\n${script}\n`, { mode: 0o755 }); return file }
  const real = { lsof: '/usr/sbin/lsof', ps: '/bin/ps', plutil: '/usr/bin/plutil' }
  try {
    // Exit status 1 is how each of the three says there is none, whatever it prints beside.
    const none = machineProbe({ lsof: tool('none-lsof', 'exit 1'), ps: tool('none-ps', 'exit 1'), plutil: tool('none-plutil', 'echo "No value at that key path"; exit 1') })
    assert.deepEqual([await none.listeners(9222), await none.executable(1), await none.bundleId('/Applications/Harbor Browser.app')], [[], undefined, undefined])
    const absent = join(dir, 'absent')
    await assert.rejects(machineProbe({ ...real, lsof: absent }).listeners(9222), { message: `${absent} is missing` })
    await assert.rejects(machineProbe({ ...real, lsof: tool('broken', 'echo p4242; exit 2') }).listeners(9222), { message: `${join(dir, 'broken')} failed with status 2` })
    await assert.rejects(machineProbe({ ...real, ps: tool('slow', 'exec sleep 5') }, 150).executable(1), { message: `${join(dir, 'slow')} did not answer in time` })
    await assert.rejects(machineProbe({ ...real, plutil: absent }).bundleId('/Applications/Harbor Browser.app'), { message: `${absent} is missing` })
    // Through the whole lookup that is "could not tell", to be asked again. It used to be "nobody listens", for good.
    assert.deepEqual(await identifyBrowser('ws://127.0.0.1:9222/devtools/page/A', async () => 4242, machineProbe({ ...real, lsof: absent })), { reason: `the listening process could not be read: ${absent} is missing`, undecided: true })

    // A lookup still running when its page is closed is ended, the tool with it: a command that has answered leaves
    // nothing behind to wait for. That is no answer either.
    const lagging = tool('lagging', 'exec sleep 5')
    const closing = new CdpBackend({
      wsUrl: 'ws://127.0.0.1:9222/devtools/page/A', webSocket: () => new FakeSocket(),
      identify: (endpoint, _browserPid, stop) => identifyBrowser(endpoint, async () => 4242, machineProbe({ ...real, lsof: lagging }, 3_000, stop)),
    })
    const lookup = closing.browser()
    await new Promise(r => setTimeout(r, 100))
    const closedAt = Date.now()
    closing.close()
    assert.deepEqual(await lookup, { reason: `the listening process could not be read: ${lagging} was stopped`, undecided: true })
    assert.ok(Date.now() - closedAt < 1_500, 'at once, not when the tool gives up')
    await assert.rejects(machineProbe(real, 3_000, AbortSignal.abort()).listeners(9222), { message: '/usr/sbin/lsof was stopped' })
    await assert.rejects(machineProbe(real, 3_000, AbortSignal.abort()).resolve('localhost'), { message: 'resolving localhost was stopped' })
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('names are looked up two at a time and one lookup a name, and none begins for a caller that has stopped waiting', async () => {
  // The system's lookup, stood in for: each one is held until the test lets it go, as the system's can be for half
  // a minute. `begun` is every lookup that was started, in order.
  const begun: string[] = []
  const held = new Map<string, { answer(addresses: string[]): void; fail(error: Error): void }>()
  const lookups = nameLookups(name => new Promise<string[]>((answer, fail) => { begun.push(name); held.set(name, { answer, fail }) }))
  const ask = (name: string, waitMs: number, stop?: AbortSignal): Promise<string[] | string> =>
    machineProbe(undefined, undefined, stop, { lookups, waitMs }).resolve(name).then(found => found, error => (error as Error).message)
  const settled = (): Promise<void> => new Promise(done => setImmediate(done))

  // Two names that do not answer. Their callers stop waiting, and the two lookups run on.
  assert.deepEqual(await Promise.all([ask('a.example', 60), ask('b.example', 60)]), ['a.example did not resolve in time', 'b.example did not resolve in time'])
  assert.deepEqual(begun, ['a.example', 'b.example'])
  // A third name finds both places taken. It waits for one as long as its caller waits, and is not looked up.
  assert.equal(await ask('c.example', 60), 'c.example did not resolve in time')
  assert.deepEqual(begun, ['a.example', 'b.example'], 'no third lookup beside the two that run on')

  // A name whose lookup is running is not looked up a second time: a call for it joins the one that runs.
  const joined = ask('a.example', 5_000)
  // Callers in line: two for one name and one for another, then one that stops waiting and one that is stopped.
  const first = ask('d.example', 5_000), second = ask('d.example', 5_000), third = ask('e.example', 5_000)
  const stop = new AbortController()
  const stopped = ask('g.example', 5_000, stop.signal)
  assert.equal(await ask('f.example', 60), 'f.example did not resolve in time')
  stop.abort()
  assert.equal(await stopped, 'resolving g.example was stopped')
  assert.deepEqual(begun, ['a.example', 'b.example'])

  // The first lookup ends at last. The caller that joined it has its answer, and the first name in line begins,
  // once, for both of its callers. The names whose callers left the line are passed over.
  held.get('a.example')!.answer(['192.0.2.1'])
  assert.deepEqual(await joined, ['192.0.2.1'])
  await settled()
  assert.deepEqual(begun, ['a.example', 'b.example', 'd.example'])
  held.get('d.example')!.answer(['192.0.2.4', '2001:db8::4'])
  const [one, other] = await Promise.all([first, second])
  assert.deepEqual([one, other, one !== other], [['192.0.2.4', '2001:db8::4'], ['192.0.2.4', '2001:db8::4'], true], 'each caller has a list of its own')
  await settled()
  assert.deepEqual(begun, ['a.example', 'b.example', 'd.example', 'e.example'])
  // An error is its caller's as the lookup threw it, its code with it: "no such name" is told from "no answer" by that code.
  const nowhere = Object.assign(new Error('getaddrinfo ENOTFOUND e.example'), { code: 'ENOTFOUND' })
  const waiting = machineProbe(undefined, undefined, undefined, { lookups, waitMs: 5_000 }).resolve('e.example')
  held.get('e.example')!.fail(nowhere)
  assert.equal(await third, 'getaddrinfo ENOTFOUND e.example')
  await assert.rejects(waiting, error => error === nowhere)

  // A place is free again, and nothing was kept of the lookup that ended: the name is looked up afresh.
  const afresh = ask('a.example', 5_000)
  await settled()
  assert.deepEqual(begun, ['a.example', 'b.example', 'd.example', 'e.example', 'a.example'])
  held.get('a.example')!.answer([])
  assert.deepEqual(await afresh, [])
  // A probe that is stopped already looks nothing up, though a place is free.
  assert.equal(await ask('h.example', 5_000, AbortSignal.abort()), 'resolving h.example was stopped')
  // A lookup that throws where it should reject has ended too, and gives its place up.
  held.get('b.example')!.fail(new Error('the lookup ended'))
  const thrown = nameLookups(name => { throw new Error(`no lookup for ${name}`) }, 1)
  await assert.rejects(thrown('i.example').found, { message: 'no lookup for i.example' })
  await assert.rejects(thrown('j.example').found, { message: 'no lookup for j.example' })
  await settled()
  assert.deepEqual(begun, ['a.example', 'b.example', 'd.example', 'e.example', 'a.example'], 'and nothing more was looked up')
})

test('a lookup that could not tell is made again a few seconds on, and one that could is kept', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_700_000_000_000 })
  const answers = [
    { reason: 'the listening process could not be read: /usr/sbin/lsof did not answer in time', undecided: true as const },
    { listeners: ['com.example.tunnel'], reason: 'the browser could not be asked which process it is: the DevTools endpoint did not answer (ECONNRESET)', unasked: true as const },
    { bundle: 'com.example.harbor' },
  ]
  let asked = 0
  const cdp = page(new FakeSocket(), { identify: async () => answers[Math.min(asked++, answers.length - 1)]! })
  // One lookup, however many callers wait on it, and however often they ask in the seconds after.
  assert.deepEqual(await Promise.all([cdp.browser(), cdp.browser()]), [answers[0], answers[0]])
  t.mock.timers.tick(2_999)
  assert.deepEqual([await cdp.browser(), asked], [answers[0], 1])
  assert.deepEqual((await cdp.health()).detail, { wsUrl: 'ws://page/1', unidentified: answers[0]!.reason, undecided: true })
  // Then the next call asks again, and again while the browser is one that could not be asked: that answer stands
  // for the page meanwhile, and is shown as what it is, not as an open question.
  t.mock.timers.tick(1)
  assert.deepEqual([await cdp.browser(), asked], [answers[1], 2])
  assert.deepEqual((await cdp.health()).detail, { wsUrl: 'ws://page/1', unidentified: answers[1]!.reason, unasked: true })
  t.mock.timers.tick(2_999)
  assert.deepEqual([await cdp.browser(), asked], [answers[1], 2])
  t.mock.timers.tick(1)
  assert.deepEqual([await cdp.browser(), asked], [answers[2], 3])
  // An answer is an answer: it is not asked for again.
  t.mock.timers.tick(3_600_000)
  assert.deepEqual([await cdp.browser(), asked], [answers[2], 3])
  assert.deepEqual((await cdp.health()).detail, { wsUrl: 'ws://page/1', bundle: 'com.example.harbor' })
  // "Not on this machine" is an answer too, and so is every other settled reason.
  let remote = 0
  const elsewhere = page(new FakeSocket(), { identify: async () => { remote += 1; return { reason: 'the endpoint is on another machine' } } })
  await elsewhere.browser()
  t.mock.timers.tick(3_600_000)
  assert.deepEqual([await elsewhere.browser(), remote, (await elsewhere.health()).detail], [{ reason: 'the endpoint is on another machine' }, 1, { wsUrl: 'ws://page/1', unidentified: 'the endpoint is on another machine' }])
})

test('a call waits for a browser lookup only so long: past that it goes on with what is known so far, and the lookup runs on', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_700_000_000_000 })
  const flush = () => new Promise<void>(r => setImmediate(r))
  const running = { reason: 'the browser lookup has not answered yet', undecided: true as const }
  let asked = 0
  let answer!: (found: BrowserIdentity) => void
  const cdp = page(new FakeSocket(), { identify: () => { asked += 1; return new Promise<BrowserIdentity>(r => { answer = r }) } })
  // Three seconds, counted from the first call that waits: every call in that time waits for the one lookup.
  const seen: BrowserIdentity[] = []
  const first = cdp.browserNow().then(found => { seen.push(found) })
  t.mock.timers.tick(1_300)
  const second = cdp.browserNow().then(found => { seen.push(found) })
  t.mock.timers.tick(1_699)
  await flush()
  assert.deepEqual([seen, asked], [[], 1])
  t.mock.timers.tick(1)
  await Promise.all([first, second])
  assert.deepEqual(seen, [running, running])
  // The lookup has had its time: a later call does not wait for it again, and does not start another.
  assert.deepEqual([await cdp.browserNow(), asked], [running, 1])
  // browser() is the lookup itself, however long it takes, and its answer is there for the next call.
  const whole = cdp.browser()
  answer({ bundle: 'com.example.harbor' })
  assert.deepEqual([await whole, await cdp.browserNow(), asked], [{ bundle: 'com.example.harbor' }, { bundle: 'com.example.harbor' }, 1])

  // A lookup that answers in time is what the call gets, with nothing left running.
  const quick = page(new FakeSocket(), { identify: () => new Promise<BrowserIdentity>(r => setTimeout(() => r({ bundle: 'com.example.ferry' }), 120)) })
  const prompt = quick.browserNow()
  t.mock.timers.tick(120)
  assert.deepEqual(await prompt, { bundle: 'com.example.ferry' })

  // A lookup that is made again and is slow: what the last one found stands until it answers, the app that listens
  // included. A call waits for it as long again when the last one left the question open.
  const open = { listeners: ['com.example.tunnel'], reason: 'the listening process could not be read: /bin/ps did not answer in time', undecided: true as const }
  const answers: ((found: BrowserIdentity) => void)[] = []
  const again = page(new FakeSocket(), { identify: () => new Promise<BrowserIdentity>(r => { answers.push(r) }) })
  const one = again.browserNow()
  answers[0]!(open)
  assert.deepEqual(await one, open)
  t.mock.timers.tick(3_000)
  let waited: BrowserIdentity | undefined
  const two = again.browserNow().then(found => { waited = found })
  t.mock.timers.tick(2_999)
  await flush()
  assert.equal(waited, undefined)
  t.mock.timers.tick(1)
  await two
  assert.deepEqual([waited, answers.length], [open, 2])
  answers[1]!({ bundle: 'com.example.harbor' })
  await flush()
  assert.deepEqual([await again.browserNow(), answers.length], [{ bundle: 'com.example.harbor' }, 2])

  // When the last one was an answer for now, a browser that could not be asked, no call waits while it is asked
  // again: the page is held to that answer already, and the new one is there for the next call.
  const last = { listeners: ['com.example.tunnel'], reason: 'the browser could not be asked which process it is: the DevTools endpoint did not answer (ECONNRESET)', unasked: true as const }
  const replies: ((found: BrowserIdentity) => void)[] = []
  const standing = page(new FakeSocket(), { identify: () => new Promise<BrowserIdentity>(r => { replies.push(r) }) })
  const before = standing.browserNow()
  replies[0]!(last)
  assert.deepEqual(await before, last)
  t.mock.timers.tick(3_000)
  assert.deepEqual([await standing.browserNow(), replies.length], [last, 2])
  replies[1]!({ bundle: 'com.example.harbor' })
  await flush()
  assert.deepEqual([await standing.browserNow(), replies.length], [{ bundle: 'com.example.harbor' }, 2])
})

const titled = (m: { method: string; params: Record<string, any> }) => m.method === 'Runtime.evaluate' ? { result: { value: m.params.expression.includes('document.title, location.href') ? ['Timetable', 'https://ferry.example/'] : [1280, 800, 1] } } : {}

test('a page whose lookup failed is not passed in the meantime: a rule that may be its own refuses the call, and asked again the page comes under that rule', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_700_000_000_000 })
  const socket = new FakeSocket()
  socket.respond = titled
  const failed = { reason: 'the listening process could not be read: /usr/sbin/lsof did not answer in time', undecided: true as const }
  let failing = true
  let asked = 0
  const registry = new CapabilityRegistry({ surface: 'headless-cdp' })
  const window = registry.attachCdp(page(socket, { identify: async () => { asked += 1; return failing ? failed : { listeners: ['com.example.tunnel'], reason: 'the process that listens on the port is not the browser' } } }))
  const session = new DesktopSession({ registry, policy: { bundles: { 'com.example.tunnel': 'hidden' } } })
  const caller = { id: 'agent-1', name: 'Agent One' }
  const raw = () => session.cdp(caller, { window, method: 'Runtime.evaluate', params: { expression: 'document.title' } })
  const again = (e: unknown) => refusal('unavailable')(e) && (e as ScreenRefusal).retryable === true && (e as ScreenRefusal).detail?.undecided === true && (e as ScreenRefusal).detail?.unidentified === failed.reason
  // Nobody could say who listens, and the policy hides an app that may be the one. The page is listed unread, with why,
  // and a call is refused, to be sent again: nothing is asked of the page.
  assert.deepEqual((await session.windows(caller)).map(w => [w.bundle, w.title, w.frame.width, w.detail]), [['org.chromium.Chromium', undefined, 0, { heldAs: 'org.chromium.Chromium', unidentified: failed.reason, undecided: true }]])
  await assert.rejects(raw(), again)
  await assert.rejects(session.ax(caller, { window }), again)
  assert.deepEqual([socket.sent, asked], [[], 1])
  failing = false
  t.mock.timers.tick(3_000)
  assert.deepEqual(await session.windows(caller), [])
  await assert.rejects(raw(), refusal('hidden_app'))
  assert.deepEqual([socket.sent, asked], [[], 2])
})

test('a call on a page whose lookup is still running waits for it three seconds at most: then it is refused, to be sent again, and decided by the rule the answer brings', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_700_000_000_000 })
  const flush = () => new Promise<void>(r => setImmediate(r))
  const running = 'the browser lookup has not answered yet'
  const socket = new FakeSocket()
  socket.respond = titled
  let asked = 0
  let answer!: (found: BrowserIdentity) => void
  const registry = new CapabilityRegistry({ surface: 'headless-cdp' })
  const window = registry.attachCdp(page(socket, { identify: () => { asked += 1; return new Promise<BrowserIdentity>(r => { answer = r }) } }))
  const session = new DesktopSession({ registry, policy: { bundles: { 'com.example.tunnel': 'hidden' } } })
  const caller = { id: 'agent-1', name: 'Agent One' }
  const raw = () => session.cdp(caller, { window, method: 'Runtime.evaluate', params: { expression: 'document.title' } })
  let settled = false
  const early = raw().then(() => 'answered', (e: ScreenRefusal) => { settled = true; return [e.code, e.retryable, e.detail?.unidentified, e.detail?.undecided] })
  await flush()
  t.mock.timers.tick(2_999)
  await flush()
  assert.equal(settled, false, 'the call waits for the lookup')
  t.mock.timers.tick(1)
  assert.deepEqual(await early, ['unavailable', true, running, true])
  // The listing says the same without waiting again, and nothing has been asked of the page.
  assert.deepEqual((await session.windows(caller)).map(w => [w.bundle, w.title, w.detail]), [['org.chromium.Chromium', undefined, { heldAs: 'org.chromium.Chromium', unidentified: running, undecided: true }]])
  assert.deepEqual([socket.sent, asked], [[], 1])
  // The answer comes. The same call, sent again at once, is decided by the rule it would have missed.
  answer({ listeners: ['com.example.tunnel'], reason: 'the process that listens on the port is not the browser' })
  await flush()
  await assert.rejects(raw(), refusal('hidden_app'))
  assert.deepEqual([await session.windows(caller), socket.sent, asked], [[], [], 1])

  // With no rule in the policy file that the answer could bring into play, the wait ends the same way: an app that is
  // hidden by default may be the one that serves the page, so nothing is asked of it until the lookup has told.
  const free = new FakeSocket()
  free.respond = titled
  const open = new CapabilityRegistry({ surface: 'headless-cdp' })
  let told!: (found: BrowserIdentity) => void
  const other = open.attachCdp(page(free, { identify: () => new Promise<BrowserIdentity>(r => { told = r }) }))
  const lenient = new DesktopSession({ registry: open, policy: { bundles: { 'com.google.Chrome': 'drive' } } })
  const evaluate = () => lenient.cdp(caller, { window: other, method: 'Runtime.evaluate', params: { expression: 'document.title' } })
  const held = evaluate().then(() => 'answered', (e: ScreenRefusal) => [e.code, e.retryable, e.detail?.matchedRule, e.detail?.undecided])
  await flush()
  t.mock.timers.tick(3_000)
  assert.deepEqual(await held, ['unavailable', true, 'undecided:default:hidden', true])
  assert.deepEqual((await lenient.windows(caller)).map(w => [w.bundle, w.title, w.detail]), [['org.chromium.Chromium', undefined, { heldAs: 'org.chromium.Chromium', unidentified: running, undecided: true }]])
  assert.equal(free.sent.length, 0)
  // The lookup tells that the page is a browser's own: the same call, sent again, is made.
  told({ bundle: 'com.google.Chrome' })
  await flush()
  await evaluate()
  assert.deepEqual([free.sent.map(m => m.method).includes('Runtime.evaluate'), (await lenient.windows(caller)).map(w => [w.bundle, w.title, w.detail])], [true, [['com.google.Chrome', 'Timetable', undefined]]])

  // Several pages are waited for together: one wait, not one each.
  const many = new CapabilityRegistry({ surface: 'headless-cdp' })
  for (let i = 0; i < 3; i += 1) many.attachCdp(page(new FakeSocket(), { identify: () => new Promise<BrowserIdentity>(() => {}) }))
  let listed: WindowInfo[] | undefined
  const listing = many.virtualWindows(() => ({ bundle: 'org.chromium.Chromium', unread: true })).then(windows => { listed = windows })
  await flush()
  t.mock.timers.tick(3_000)
  await flush()
  assert.deepEqual(listed?.map(w => w.detail), [1, 2, 3].map(() => ({ heldAs: 'org.chromium.Chromium', unidentified: running, undecided: true })))
  await listing
})

test('a page backend asks once who serves it, of the browser target on its own host, and a bundle id from the host needs no asking', async () => {
  const version: { status: number; body: unknown } = { status: 200, body: { Browser: 'Harbor/1.0', webSocketDebuggerUrl: 'ws://elsewhere.example:1/devtools/browser/B' } }
  const server = createHttpServer((req, res) => {
    res.statusCode = req.url === '/json/version' ? version.status : 404
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify(version.body))
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  const wsUrl = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/devtools/page/A`
  const local = { ...machine(), listeners: async () => [4242] }
  const opened: string[] = []
  const sockets: FakeSocket[] = []
  let closed = 0
  const backend = (processInfo: unknown, reply: unknown = { processInfo }) => new CdpBackend({
    wsUrl, identify: (endpoint, browserPid) => identifyBrowser(endpoint, browserPid, local),
    webSocket: url => {
      opened.push(url)
      const socket = new FakeSocket()
      socket.respond = m => m.method === 'SystemInfo.getProcessInfo' ? reply : {}
      const close = socket.close.bind(socket)
      socket.close = () => { closed += 1; close() }
      sockets.push(socket)
      return socket
    },
  })
  try {
    const cdp = backend([{ type: 'renderer', id: 7 }, { type: 'browser', id: 4242 }])
    assert.deepEqual([await cdp.browser(), await cdp.browser()], [{ bundle: 'com.example.harbor' }, { bundle: 'com.example.harbor' }])
    // Its path, on the host we were given: the reply does not choose where this connects. The page is not asked.
    assert.deepEqual(opened, [wsUrl.replace('/page/A', '/browser/B')])
    assert.deepEqual([sockets[0]!.sent.map(m => m.method), closed, cdp.connected], [['SystemInfo.getProcessInfo'], 1, false])
    assert.deepEqual((await cdp.health()).detail, { wsUrl, bundle: 'com.example.harbor' })

    // The browser is another process, it names none, or it has no browser target: nobody is taken on trust.
    assert.deepEqual(await backend([{ type: 'browser', id: 12 }]).browser(), { listeners: ['com.example.harbor'], reason: 'the process that listens on the port is not the browser' })
    assert.deepEqual(await backend([{ type: 'renderer', id: 4242 }]).browser(), { listeners: ['com.example.harbor'], reason: 'the browser did not say which process it is' })
    version.body = { Browser: 'Harbor/1.0' }
    assert.deepEqual(await backend([{ type: 'browser', id: 4242 }]).browser(), { listeners: ['com.example.harbor'], reason: 'the browser did not say which process it is' })
    version.status = 404
    version.body = { webSocketDebuggerUrl: 'ws://127.0.0.1/devtools/browser/B' }
    const silent = backend([{ type: 'browser', id: 4242 }])
    assert.deepEqual((await silent.health()).detail, { wsUrl, unidentified: 'the browser did not say which process it is' })
    // A browser that answers and has nothing to say has answered: no such method, or a reply that is not what was asked for.
    version.status = 200
    version.body = { webSocketDebuggerUrl: 'ws://127.0.0.1/devtools/browser/B' }
    assert.deepEqual(await backend(undefined, { error: { code: -32601, message: "'SystemInfo.getProcessInfo' wasn't found" } }).browser(), { listeners: ['com.example.harbor'], reason: 'the browser did not say which process it is' })
    version.body = 'not what was asked for'
    assert.deepEqual(await backend([{ type: 'browser', id: 4242 }]).browser(), { listeners: ['com.example.harbor'], reason: 'the browser did not say which process it is' })
    // One that could not be reached has not: its socket fails, or nothing answers at its address.
    version.body = { webSocketDebuggerUrl: 'ws://127.0.0.1/devtools/browser/B' }
    const unreachable = new CdpBackend({ wsUrl, identify: (endpoint, browserPid) => identifyBrowser(endpoint, browserPid, local), webSocket: () => { const dead = new FakeSocket(false); queueMicrotask(() => dead.emit('error', { message: 'ECONNRESET' })); return dead } })
    assert.deepEqual(await unreachable.browser(), { listeners: ['com.example.harbor'], reason: `the browser could not be asked which process it is: the DevTools target at ${wsUrl.replace('/page/A', '/browser/B')} is not reachable: ECONNRESET`, unasked: true })
    assert.deepEqual((await unreachable.health()).available, false)
  } finally { await new Promise(r => server.close(r)) }
  const gone = await new CdpBackend({ wsUrl, identify: (endpoint, browserPid) => identifyBrowser(endpoint, browserPid, local), webSocket: () => new FakeSocket() }).browser()
  assert.deepEqual([gone.listeners, gone.unasked, gone.undecided], [['com.example.harbor'], true, undefined])
  assert.match(gone.reason!, /^the browser could not be asked which process it is: the DevTools endpoint did not answer \(\w+\)$/)

  const never = async () => { throw new Error('never asked') }
  assert.deepEqual(await page(new FakeSocket(), { bundle: 'com.example.ferry', identify: never }).browser(), { bundle: 'com.example.ferry' })
  assert.deepEqual(await page(new FakeSocket(), { identify: never }).browser(), { reason: 'never asked', undecided: true })
  // An address that is not this machine's is settled without a single probe.
  assert.deepEqual((await new CdpBackend({ wsUrl: 'ws://192.0.2.7/1', webSocket: () => new FakeSocket() }).health()).detail, { wsUrl: 'ws://192.0.2.7/1', unidentified: 'the endpoint is on another machine' })
})

test('a page is listed under the bundle id of the browser that serves it, with none when that is unknown, and policy can keep it unread', async () => {
  const socket = new FakeSocket()
  socket.respond = m => m.method === 'Runtime.evaluate' ? { result: { value: m.params.expression.includes('document.title, location.href') ? ['Timetable', 'https://ferry.example/'] : [1280, 800, 1] } } : {}
  const registry = new CapabilityRegistry()
  registry.attachCdp(page(socket, { identify: async () => ({ bundle: 'com.example.harbor' }) }))
  registry.attachCdp(page(new FakeSocket(), { title: 'Elsewhere', identify: async () => ({ listeners: ['com.example.tunnel'], reason: 'the process that listens on the port is not the browser' }) }))
  const windows = await registry.virtualWindows()
  assert.deepEqual(windows[0], { window: -1, frame: { x: 0, y: 0, width: 1280, height: 800 }, bundle: 'com.example.harbor', app: 'CDP page', title: 'Timetable', onScreen: true })
  assert.deepEqual([windows[1]!.window, 'bundle' in windows[1]!, windows[1]!.title], [-2, false, 'Elsewhere'], 'a suspect is not an identity')

  // Policy names the bundle each page goes by, and a page it hides is listed without being asked for anything.
  socket.sent = []
  const governed = await registry.virtualWindows(browser => browser.bundle ? { bundle: browser.bundle, unread: true } : { bundle: browser.listeners?.[0] ?? 'org.chromium.Chromium' })
  assert.deepEqual(governed[0], { window: -1, frame: { x: 0, y: 0, width: 0, height: 0 }, bundle: 'com.example.harbor', app: 'CDP page', onScreen: true })
  assert.deepEqual(socket.sent, [])
  // A page held to a rule without being that app says so: whose rule, and why its own browser is not known.
  const held = { heldAs: 'com.example.tunnel', unidentified: 'the process that listens on the port is not the browser' }
  assert.deepEqual([governed[1]!.bundle, governed[1]!.title, governed[1]!.detail], ['com.example.tunnel', 'Elsewhere', held])
  assert.deepEqual((await registry.virtualWindows(() => ({ bundle: 'org.chromium.Chromium', unread: true }))).map(w => [w.bundle, w.title, w.detail]), [
    ['org.chromium.Chromium', undefined, undefined],
    ['org.chromium.Chromium', undefined, { heldAs: 'org.chromium.Chromium', unidentified: held.unidentified }],
  ])
  // One whose browser could not be asked says that too: it is held so for now, until the browser has told.
  const notAsked = 'the browser could not be asked which process it is: the DevTools endpoint did not answer (ECONNRESET)'
  const forNow = new CapabilityRegistry()
  forNow.attachCdp(page(new FakeSocket(), { title: 'Behind a forward', identify: async () => ({ listeners: ['com.example.tunnel'], reason: notAsked, unasked: true as const }) }))
  assert.deepEqual((await forNow.virtualWindows(() => ({ bundle: 'com.example.tunnel', unread: true }))).map(w => w.detail), [{ heldAs: 'com.example.tunnel', unidentified: notAsked, unasked: true }])
})

test('a real headless Chrome is known by the app it runs from, and a look rule on that app keeps every act and raw DevTools call from its page', { skip: installedChrome() ? false : 'no Chrome on this machine' }, async () => {
  const chrome = await headlessChrome()
  let cdp: CdpBackend | undefined
  try {
    cdp = await CdpBackend.discover(`http://127.0.0.1:${chrome.port}`)
    const tab = cdp
    const until = async (expression: string, wanted: unknown): Promise<unknown> => {
      let value: unknown
      for (let i = 0; i < 100 && (value = await tab.evaluate(expression)) !== wanted; i += 1) await new Promise(r => setTimeout(r, 50))
      return value
    }
    const app = /^(.+?\.app)\/Contents\//.exec(installedChrome()!)?.[1]
    const expected = app ? await localProbe.bundleId(app) : undefined
    const found = await cdp.browser()
    // Nobody told it: the port's listener is the process we started, the browser says so too, and that process runs from the app.
    if (expected) assert.deepEqual(found, { bundle: expected })
    else assert.equal(found.bundle, undefined, 'a Chrome that is not an app has no bundle id to go by')
    const bundle = found.bundle ?? 'org.chromium.Chromium'

    await cdp.send('Page.navigate', { url: `data:text/html;base64,${Buffer.from('<!doctype html><title>Ferry timetable</title><button id="book" onclick="document.title=\'Booked\'">Book the 9:40</button>').toString('base64')}` })
    assert.equal(await until('document.title', 'Ferry timetable'), 'Ferry timetable')
    const registry = new CapabilityRegistry()
    const window = registry.attachCdp(cdp)
    const agent = { id: 'agent-a', name: 'Agent A' }

    const strict = new DesktopSession({ registry, policy: { bundles: { [bundle]: 'look' } } })
    assert.deepEqual((await strict.windows(agent)).map(w => [w.window, w.bundle, w.title]), [[window, bundle, 'Ferry timetable']])
    assert.match((await strict.ax(agent, { window })).text, /Book the 9:40/)
    await assert.rejects(strict.cdp(agent, { window, method: 'Runtime.evaluate', params: { expression: 'document.title = "Changed"' } }), refusal('look_only'))
    await assert.rejects(strict.act(agent, { act: 'click', window, target: { point: { x: 20, y: 20 } } }), refusal('look_only'))
    assert.equal((await strict.intent(agent, { verb: 'click', window, target: { selector: '#book' } })).error?.code, 'look_only')
    assert.equal(await cdp.evaluate('document.title'), 'Ferry timetable', 'nothing reached the page')

    // With no rule on it the same page is driven as before.
    const open = new DesktopSession({ registry })
    const click = await open.intent(agent, { verb: 'click', window, target: { selector: '#book' } })
    assert.deepEqual([click.ok, click.backendUsed], [true, 'cdp'])
    assert.equal(await until('document.title', 'Booked'), 'Booked')
    assert.deepEqual(await open.cdp(agent, { window, method: 'Runtime.evaluate', params: { expression: 'document.title = "Changed"', returnByValue: true } }), { result: { type: 'string', value: 'Changed' } })
  } finally {
    cdp?.close()
    await chrome.stop()
  }
})

// System chrome, the foreground handoff, and a person saying no

test('system chrome is on unless switched off, and only then does a request say so', async () => {
  const port = new MemoryHelper(op => op === 'windows' ? { windows: [
    { window: 11, bundle: 'com.apple.Mail', app: 'Mail', title: 'Inbox', frame: { x: 0, y: 0, width: 800, height: 600 }, onscreen: true },
    { window: 3, bundle: 'com.apple.controlcenter', app: 'Control Center', title: 'Wi-Fi', frame: { x: 900, y: 0, width: 30, height: 24 }, onscreen: true, system_chrome: true },
    { window: 4, bundle: 'com.apple.dock', app: 'Dock', title: '', frame: { x: 0, y: 900, width: 800, height: 60 }, onscreen: true, system_chrome: false },
  ] } : { text: '' })
  const client = new HelperClient(port)
  assert.equal(client.systemChrome, true)
  const windows = await client.windows()
  assert.deepEqual(windows.map(w => w.systemChrome), [undefined, true, false], 'the helper says which windows are macOS itself')
  await client.axTree({ window: 3 })
  assert.equal(port.calls.some(c => 'system_chrome' in c.fields), false, 'the default is not sent')

  client.systemChrome = false
  client.hiddenBundles = ['com.1password.1password']
  await client.windows()
  await client.act({ act: 'press', window: 11, target: { ref: 'e1' } })
  assert.deepEqual(port.of('windows').at(-1), { hidden_bundles: ['com.1password.1password'], system_chrome: false })
  assert.equal(port.of('act').at(-1)!.system_chrome, false)

  assert.equal(new HelperClient(port, { systemChrome: false }).systemChrome, false)
  assert.equal(new HelperClient(port, { systemChrome: true }).systemChrome, true)
  assert.equal(new HelperClient(port, {}).systemChrome, true)
})

test('a foreground lease carries why it is wanted and waits long enough for a person to answer', async () => {
  const sent: { op: string; fields: Record<string, unknown>; timeoutMs: number | undefined }[] = []
  const port: HelperPort = {
    request: async (op, fields = {}, timeoutMs) => { sent.push({ op, fields, timeoutMs }); return {} },
    state: () => ({ connected: true, socket: 'memory', hello: {} }),
    onEvent: () => () => {},
  }
  const client = new HelperClient(port)
  const agent = { id: 'a1', name: 'Agent One', colour: '#f80' }
  await client.leaseSet({ lease: 'W', agent, window: 11, reason: 'not for a window prompt', promptForeground: true })
  await client.leaseSet({ lease: 'F', agent, foreground: true, promptForeground: true, reason: ' drag in PhotoCraft ' })
  await client.leaseSet({ lease: 'F', agent, foreground: true, promptForeground: false })
  await client.leaseSet({ lease: 'F', agent, foreground: true })
  assert.deepEqual(sent.map(s => [s.fields, s.timeoutMs]), [
    // A window lease prompts nobody, and keeps the ordinary timeout.
    [{ lease: 'W', agent, window: 11, reason: 'not for a window prompt' }, undefined],
    [{ lease: 'F', agent, foreground: true, prompt_foreground: true, reason: 'drag in PhotoCraft' }, 65_000],
    [{ lease: 'F', agent, foreground: true, prompt_foreground: false }, 65_000],
    [{ lease: 'F', agent, foreground: true }, 65_000],
  ])
})

test('a person refusing the foreground is user_denied, not something to retry', () => {
  const denied = refusalFromHelper({ ok: false, error: 'user_denied', detail: 'The user declined the foreground for drag in PhotoCraft', retryable: false })
  assert.deepEqual([denied.code, denied.retryable, denied.message, denied.detail?.helperCode], ['user_denied', false, 'The user declined the foreground for drag in PhotoCraft', 'user_denied'])
})

// AX ranking

const refs = (text: string, query: { name?: string; text?: string; role?: string }, options: { surfaces?: boolean } = {}) => matchAxNodes(parseAxText(text), query, options).map(n => n.ref)

test('a control is ranked ahead of the structure around it, even when only the structure matches exactly', () => {
  // Spotify: the row is named exactly; the button inside it is what a click means.
  const spotify = [
    'e10 AXRow "Discover Weekly (2)" in Sidebar',
    'e11 AXButton "Discover Weekly (2) Playlist • Listener" press @8,200 240×56 in Sidebar',
    'e12 AXStaticText "Discover Weekly (2)" in Sidebar',
  ].join('\n')
  assert.deepEqual(refs(spotify, { name: 'Discover Weekly (2)' }), ['e11', 'e10', 'e12'], 'the button first, then the exact matches in tree order')

  // PhotoCraft: a window and a pop-up button share a name.
  const brush = ['e1 AXWindow "Brush Preset picker"', '  e2 AXGroup "Brush Preset picker"', '  e7 AXPopUpButton "Brush Preset picker" press,menu'].join('\n')
  assert.deepEqual(refs(brush, { name: 'Brush Preset picker' }), ['e7', 'e1', 'e2'])
  assert.deepEqual(refs(brush, { name: 'brush preset' }), ['e7', 'e1', 'e2'], 'and the same when nothing is exact')

  // Every listed control role outranks every listed container role.
  const controls = ['button', 'popupbutton', 'checkbox', 'radiobutton', 'menuitem', 'link', 'textfield', 'textarea', 'searchfield', 'incrementor', 'slider', 'combobox', 'tab', 'switch', 'segmentedcontrol']
  const containers = ['row', 'group', 'window', 'statictext', 'list', 'table', 'outline', 'scrollarea', 'webarea', 'sheet', 'dialog', 'toolbar', 'unknown']
  for (const control of controls) for (const container of containers) {
    const text = `e1 AX${container} "Volume"\ne2 AX${control} "Volume up"`
    assert.deepEqual(refs(text, { name: 'Volume' }), ['e2', 'e1'], `${control} before ${container}`)
  }
  // Something that is neither (an image, a cell) sits between them.
  assert.deepEqual(refs('e1 AXGroup "Cover"\ne2 AXImage "Cover"\ne3 AXButton "Cover"', { name: 'Cover' }), ['e3', 'e2', 'e1'])
})

test('within one kind an exact label still wins, and the words alone are left out when a control is exact', () => {
  const text = ['e1 AXButton "Save As…" press', 'e2 AXButton "Save" press', 'e3 AXStaticText "Save"', 'e4 AXLink "Save the whales"'].join('\n')
  assert.deepEqual(refs(text, { name: 'Save' }), ['e2', 'e3'], 'the exact button, then the exact text; no partial outranks an exact control')
  assert.deepEqual(refs(text, { text: 'sav' }), ['e1', 'e2', 'e4', 'e3'], 'nothing exact: controls in tree order, then structure')
  // A role pins the kind, so the old rule is all that is left.
  assert.deepEqual(refs(text, { name: 'Save', role: 'AXStaticText' }), ['e3'])
  assert.deepEqual(refs('e1 AXRow "Mix"\ne2 AXRow "Mix tape"', { name: 'Mix' }), ['e1'], 'two containers: exact only')
  // A value matches as a label does.
  assert.deepEqual(refs('e1 AXGroup "Zoom"\ne2 AXSlider "" value="Zoom"', { name: 'Zoom' }), ['e2', 'e1'])
})

test('what is open on top is ranked ahead of the window behind it', () => {
  // ArtCraft Launcher: a query read is flat, and each line ends with where it is.
  const flat = [
    'e20 AXButton "Install" press @40,300 120×32 in Group "PhotoCraft"',
    'e21 AXButton "Install" press @200,300 120×32 in Group "ArtCraft Studio"',
    'e90 AXStaticText "Install PhotoCraft?" in Dialog "Install"',
    'e91 AXButton "Install" press @420,380 90×28 in Dialog "Install"',
    'e92 AXButton "Cancel" press @320,380 90×28 in Dialog "Install"',
  ].join('\n')
  assert.deepEqual(refs(flat, { name: 'Install' }), ['e91', 'e20', 'e21'], 'the dialog button, then the cards behind it')
  assert.deepEqual(parseAxText(flat).map(n => n.surface), [undefined, undefined, 'dialog', 'dialog', 'dialog'])
  // A control in the dialog that only contains the words still beats an exact one behind a modal.
  assert.deepEqual(refs(flat.replace('e91 AXButton "Install"', 'e91 AXButton "Install now"'), { name: 'Install' }), ['e91', 'e20', 'e21'])
  // Text in the dialog does not: a press on it does nothing.
  assert.deepEqual(refs(flat.replace('e91 AXButton', 'e91 AXStaticText'), { name: 'Install' }), ['e20', 'e21', 'e91'])

  // A whole read: the sheet is a subtree, and it is listed first under `open surfaces:`.
  const nested = [
    'open surfaces:',
    'e50 AXSheet "" @100,60 400×200',
    'e1 AXGroup "Library"',
    '  e2 AXButton "Delete" press',
    'e50 AXSheet ""',
    '  e51 AXStaticText "Delete 3 items?"',
    '  e52 AXButton "Delete" press',
    '  e53 AXButton "Cancel" press',
    'e60 AXButton "Delete" press',
  ].join('\n')
  assert.deepEqual(refs(nested, { name: 'Delete' }), ['e52', 'e2', 'e60'])
  assert.deepEqual(parseAxText(nested).filter(n => n.surface).map(n => n.ref), ['e51', 'e52', 'e53'], 'the sheet ends where its indentation does')

  // A dialog is an AXWindow: only the `open surfaces:` list says it is one.
  const dialog = ['open surfaces:', 'e70 AXWindow "Export"', 'e1 AXButton "Export" press', 'e70 AXWindow "Export"', '  e71 AXButton "Export" press'].join('\n')
  assert.deepEqual(refs(dialog, { name: 'Export' }), ['e71', 'e1', 'e70', 'e70'])

  // An open menu is listed after the window, under its own line, and is on top of everything.
  const menu = [
    'e1 AXPopUpButton "2.0" press,menu',
    'e5 AXButton "2.0" press in Popover',
    'e6 AXButton "2.0" press in Sheet',
    'open menu:',
    'e44 AXMenu "1.0" cancel',
    '  e56 AXMenuItem "2.0" cancel,press,pick',
  ].join('\n')
  assert.deepEqual(refs(menu, { name: '2.0' }), ['e56', 'e5', 'e6', 'e1'], 'menu, popover, sheet, window')
  assert.deepEqual(parseAxText(menu).map(n => n.surface), [undefined, 'popover', 'sheet', 'menu', 'menu'])

  // Words inside a label or a value are not a breadcrumb.
  assert.deepEqual(parseAxText('e1 AXButton "Open in Menu" press\ne2 AXTextField "Where" value="look in Dialog"').map(n => n.surface), [undefined, undefined])
})

test('ranking is the same every time, and a menu-bar read is left in tree order', async () => {
  const text = ['e3 AXButton "Go" press in Dialog', 'e1 AXButton "Go" press', 'e4 AXButton "Go" press in Dialog', 'e2 AXButton "Go" press'].join('\n')
  const first = refs(text, { name: 'Go' })
  assert.deepEqual(first, ['e3', 'e4', 'e1', 'e2'], 'ties keep the order of the tree')
  for (let i = 0; i < 5; i++) assert.deepEqual(refs(text, { name: 'Go' }), first)
  assert.deepEqual(refs(text, { role: 'button' }), ['e3', 'e4', 'e1', 'e2'], 'a role alone is ranked the same way')
  assert.deepEqual(refs(text, { name: 'Go' }, { surfaces: false }), ['e3', 'e1', 'e4', 'e2'])

  // In the menu bar every item is in a menu, so the bar's own item must not lose to one inside an open menu.
  const bar = ['m1 AXMenuBarItem "View" press in MenuBar', 'm9 AXMenuItem "View" press in Menu "Window"', 'm2 AXMenuBarItem "View Options" press in MenuBar'].join('\n')
  const port = new MemoryHelper(op => op === 'ax_tree' ? { text: bar, refs: 3, truncated: false, window: 11 } : {})
  const ax = new AxBackend(new HelperClient(port))
  assert.deepEqual((await ax.findAll(11, { name: 'View' }, { menubar: true })).map(n => n.ref), ['m1', 'm9'])
  assert.deepEqual((await ax.findAll(11, { name: 'View' })).map(n => n.ref), ['m9', 'm1'], 'in a window, the open menu is on top')
  assert.equal((await ax.find(11, { name: 'View' }))?.ref, 'm9')

  // A search of a menu bar ends with a line that says the Apple menu was not looked into, and names its ref. It
  // is a note, not an element: nothing is found by it, and a search for its words finds no "Apple menu".
  const closing = '… the Apple menu was not searched; read it with ref m1'
  for (const text of [`m12 AXMenuItem "Export" press in Menu "File"\n${closing}\n`, `${closing}\n`]) {
    const searched = new AxBackend(new HelperClient(new MemoryHelper(op => op === 'ax_tree' ? { text, refs: text.startsWith('m12') ? 1 : 0, truncated: false, window: 11 } : {})))
    assert.deepEqual((await searched.findAll(11, { name: 'Export' }, { menubar: true })).map(n => n.ref), text.startsWith('m12') ? ['m12'] : [])
    assert.deepEqual(await searched.findAll(11, { name: 'Apple menu' }, { menubar: true }), [])
    assert.deepEqual(parseAxText(text).map(n => n.ref), text.startsWith('m12') ? ['m12'] : [])
  }
})

test('a name is taken for a dropdown only where it fits one: a control that holds options, and no other like it', () => {
  const aim = (text: string, query: { name?: string; role?: string }) => choiceTarget(matchAxNodes(parseAxText(text), query), query)
  // The dropdown, before the label that names it and the list it draws while it is open.
  const page = [
    'e1 AXStaticText "Meal plan"',
    'e2 AXPopUpButton "Meal plan None" press',
    'e3 AXList "Meal plan"',
    '  e4 AXStaticText "None"',
    'e5 AXStaticText "Deck"',
    'e6 AXPopUpButton "Deck" value="Main deck" press',
    'e7 AXComboBox "Deck type" value=""',
    'e8 AXTable "Extras"',
  ].join('\n')
  assert.deepEqual(aim(page, { name: 'Meal plan' }), { ref: 'e2' })
  assert.deepEqual(aim(page, { name: 'Deck' }), { ref: 'e6' }, 'the one that is named exactly, not the combo box that only holds the word')
  assert.deepEqual(aim(page, { name: 'Extras' }), { ref: 'e8' }, 'a table an app draws a list as')
  assert.deepEqual(aim(page, { name: 'deck type' }), { ref: 'e7' })
  assert.equal(aim(page, { name: 'Cabin' }), undefined, 'nothing matches: there is nothing to say about it')

  // Two dropdowns that the name fits alike: neither is taken, and both come back as lines that start with a ref.
  const twins = ['e1 AXPopUpButton "Deck" value="Main deck" press 10,90 120x24', 'e2 AXStaticText "Deck"', 'e3 AXPopUpButton "Deck" value="Car deck" press 10,190 120x24'].join('\n')
  assert.deepEqual(aim(twins, { name: 'Deck' }), {
    message: '2 AXPopUpButton elements match "Deck". Aim at one by its ref.',
    detail: { reason: 'target_ambiguous', matches: 2, candidates: ['e1 AXPopUpButton "Deck" value="Main deck" press 10,90 120x24', 'e3 AXPopUpButton "Deck" value="Car deck" press 10,190 120x24'] },
  })
  assert.deepEqual(aim(twins, { role: 'popupbutton' }), {
    message: '2 elements have role AXPopUpButton. Aim at one by its ref, or add a name.',
    detail: { reason: 'target_ambiguous', matches: 2, candidates: ['e1 AXPopUpButton "Deck" value="Main deck" press 10,90 120x24', 'e3 AXPopUpButton "Deck" value="Car deck" press 10,190 120x24'] },
  })
  const many = Array.from({ length: 11 }, (_, i) => `e${i + 1} AXComboBox "Berth"`).join('\n')
  const crowd = aim(many, { name: 'Berth' })
  assert.ok(crowd && !('ref' in crowd))
  assert.deepEqual([crowd.detail.matches, crowd.detail.candidates.length, crowd.detail.candidates[7]], [11, 8, 'e8 AXComboBox "Berth"'], 'all are counted, eight are listed')
  // What differs in kind, in exactness or in where it is open is not alike: the order already chose.
  assert.deepEqual(aim('e1 AXPopUpButton "Deck"\ne2 AXComboBox "Deck"', { name: 'Deck' }), { ref: 'e1' })
  assert.deepEqual(aim('e1 AXPopUpButton "Deck" press\ne2 AXPopUpButton "Deck" press in Sheet', { name: 'Deck' }), { ref: 'e2' }, 'the one in the sheet on top')
  assert.deepEqual(aim('e1 AXPopUpButton "Upper deck"\ne2 AXPopUpButton "Deck"', { name: 'Deck' }), { ref: 'e2' })

  // A name that fits only what holds no options is not a dropdown, whatever comes first.
  const none = ['e1 AXCheckBox "Deck chair" press', 'e2 AXLink "Deck plan" press', 'e3 AXRadioButton "Main deck" press', 'e4 AXStaticText "Deck"', 'e5 AXTextField "Deck" value=""'].join('\n')
  assert.deepEqual(aim(none, { name: 'Deck' }), {
    message: 'Nothing that matches "Deck" holds options: choose acts on a pop-up button, a menu button, a combo box or a list. Aim at the dropdown by its ref.',
    detail: { matches: 2, candidates: ['e5 AXTextField "Deck" value=""', 'e4 AXStaticText "Deck"'] },
  })
  assert.deepEqual(aim(none, { name: 'Deck c' }), {
    message: 'Nothing that matches "Deck c" holds options: choose acts on a pop-up button, a menu button, a combo box or a list. Aim at the dropdown by its ref.',
    detail: { matches: 1, candidates: ['e1 AXCheckBox "Deck chair" press'] },
  })
  assert.match((aim(none, { role: 'AXLink' }) as { message: string }).message, /^Nothing that has role AXLink holds options/)
})

test('an exact label comes before one that only holds the words, whatever the order of the tree', () => {
  // A control, something that is neither, and structure: the three kinds the order knows.
  for (const role of ['AXButton', 'AXLink', 'AXTextField', 'AXImage', 'AXCell', 'AXRow', 'AXStaticText']) {
    assert.deepEqual(refs(`e1 ${role} "Mix tape"\ne2 ${role} "Mix"\ne3 ${role} "Remix"`, { name: 'Mix' }), ['e2'], `${role}: the exact one alone, though it is listed second`)
    assert.deepEqual(refs(`e1 ${role} "Mix"\ne2 ${role} "Mix tape"`, { name: 'Mix' }), ['e1'], role)
    assert.deepEqual(refs(`e1 ${role} "Mix tape"\ne2 ${role} "Remix"`, { name: 'Mix' }), ['e1', 'e2'], `${role}: nothing exact, so the words alone match, in tree order`)
  }
  // Between kinds the kind decides first. This is the one place where the words alone come before an exact label.
  assert.deepEqual(refs('e1 AXRow "Mix"\ne2 AXButton "Mix tape"', { name: 'Mix' }), ['e2', 'e1'])
  assert.deepEqual(refs('e1 AXImage "Mix"\ne2 AXButton "Mix tape"', { name: 'Mix' }), ['e2', 'e1'])
  // Never the other way round: structure that only holds the words is left out beside an exact control.
  assert.deepEqual(refs('e1 AXRow "Mix tape"\ne2 AXButton "Mix"', { name: 'Mix' }), ['e2'])
})

// One element, or the ones a name could mean

const best = (text: string, query: { name?: string; text?: string; role?: string }, options: { surfaces?: boolean; prefer?: readonly string[] } = {}) => bestAxNodes(parseAxText(text), query, options).map(n => n.ref)
const FIELDS = ['textfield', 'textarea', 'searchfield', 'combobox', 'securetextfield']
// A ferry timetable in a browser: a tab for each line, each with a button that closes it, and the window's own.
const TABS = [
  'e1 AXWindow "Timetable"',
  'e10 AXButton "Close" press @328,6 16×16 in Group "Harbour line"',
  'e11 AXButton "Close" press @566,6 16×16 in Group "Island line"',
  'e12 AXButton "close" press titlebar @12,13 14×14',
  'e20 AXButton "Close all tabs" press @700,6 90×16',
].join('\n')

test('the best match stands alone, or comes back with the others like it', () => {
  // Nothing in the order tells the two tabs' buttons apart, so taking the first of them would be a guess. The
  // title bar's own is not a third: it gives way to a match as good as it is.
  assert.deepEqual(best(TABS, { name: 'Close' }), ['e10', 'e11'])
  assert.deepEqual(best(TABS, { name: 'close', role: 'button' }), ['e10', 'e11'], 'the role they share tells nothing more')
  // An exact label is alone beside labels that only hold the words, and so are words that one label holds.
  assert.deepEqual(best('e1 AXButton "Search" press\ne2 AXButton "Search again" press', { name: 'Search' }), ['e1'])
  assert.deepEqual(best(TABS, { name: 'all tabs' }), ['e20'])
  assert.deepEqual(best(TABS, { name: 'Timetable' }), ['e1'])
  // The words alone, held by two of a kind.
  assert.deepEqual(best('e1 AXButton "Book 08:15" press\ne2 AXButton "Book 09:30" press', { name: 'Book' }), ['e1', 'e2'])
  // Two lines that are one thing to press, whichever the read lists first. A label and the control it titles are
  // the control, and a link and the image in it that carries its name are the link.
  for (const [lines, one] of [
    [['e1 AXStaticText "Email"', 'e2 AXTextField "Email" value=""'], 'e2'],
    [['e1 AXStaticText "Remember me"', 'e2 AXCheckBox "Remember me" value="0" press'], 'e2'],
    [['e1 AXImage "Fares"', 'e2 AXLink "Fares" press'], 'e2'],
  ] as const) {
    const name = lines[0].split('"')[1]!
    assert.deepEqual([best(lines.join('\n'), { name }), best([...lines].reverse().join('\n'), { name })], [[one], [one]], name)
  }
  // A role of its own: every element that has it, among those in front.
  const panel = ['e1 AXTextField "Search" value=""', 'e5 AXTextField "Save As:" value="timetable" in Sheet', 'e6 AXTextField "Tags:" value="" in Sheet', 'e7 AXButton "Save" press in Sheet'].join('\n')
  assert.deepEqual(best(panel, { role: 'AXTextField' }), ['e5', 'e6'], 'the two in the sheet, not the one behind it')
  assert.deepEqual(best(panel, { role: 'button' }), ['e7'])
  assert.deepEqual(best(panel, { role: 'AXTextField' }, { surfaces: false }), ['e1', 'e5', 'e6'])

  // The order still chooses between kinds, and between what is on top and what is behind.
  assert.deepEqual(best('e1 AXRow "Book"\ne2 AXButton "Book" press\ne3 AXRow "Book"', { name: 'Book' }), ['e2'], 'the one button, though two rows are named the same')
  const cards = ['e20 AXButton "Install" press in Group "PhotoCraft"', 'e21 AXButton "Install" press in Group "ArtCraft Studio"', 'e91 AXButton "Install" press in Dialog "Install"'].join('\n')
  assert.deepEqual(best(cards, { name: 'Install' }), ['e91'], 'the one in the dialog, though two more are behind it')
  assert.deepEqual(best(cards.split('\n').slice(0, 2).join('\n'), { name: 'Install' }), ['e20', 'e21'])
  // A row and the text in it are one thing to a person, and a flat read cannot say that one is in the other. Only
  // elements of one role are held to be alike, so the row stands, as it did. Two rows are two.
  assert.deepEqual(best('e1 AXRow "Harbour line"\n  e2 AXStaticText "Harbour line"', { name: 'Harbour line' }), ['e1'])
  assert.deepEqual(best('e1 AXRow "Harbour line"\n  e2 AXStaticText "Harbour line"\ne3 AXRow "Harbour line"\n  e4 AXStaticText "Harbour line"', { name: 'Harbour line' }), ['e1', 'e3'])
  assert.deepEqual(best('e1 AXButton "Search" press\ne2 AXSearchField "Search" value=""', { name: 'Search' }), ['e1'], 'a button and a field are not alike')

  // A field is looked among first when a value is what is being set.
  assert.deepEqual(best('e1 AXButton "Search" press\ne2 AXSearchField "Search" value=""', { name: 'Search' }, { prefer: FIELDS }), ['e2'])
  assert.deepEqual(best('e1 AXButton "Name" press\ne2 AXTextField "Name" value=""\ne3 AXTextField "Name" value=""', { name: 'Name' }, { prefer: FIELDS }), ['e2', 'e3'])
  assert.deepEqual(best('e1 AXButton "Search" press\ne2 AXButton "Search" press', { name: 'Search' }, { prefer: FIELDS }), ['e1', 'e2'], 'no field at all: whatever is best')
  // An element a read lists twice is one element.
  const dialog = ['open surfaces:', 'e70 AXWindow "Export"', 'e1 AXButton "Export" press', 'e70 AXWindow "Export"', '  e71 AXButton "Export" press'].join('\n')
  assert.deepEqual(best(dialog, { name: 'Export', role: 'AXWindow' }), ['e70'])
  assert.deepEqual(best(dialog, { name: 'Export' }), ['e71'])
  assert.deepEqual(best(TABS, { name: 'Sailings' }), [])
  assert.deepEqual(best(TABS, {}), [])
  // The first of them is always what matchAxNodes puts first, and asking again of its answer changes nothing.
  for (const [text, query] of [[TABS, { name: 'Close' }], [panel, { role: 'AXTextField' }], [cards, { name: 'Install' }], [dialog, { name: 'Export' }]] as const) {
    const nodes = parseAxText(text), found = matchAxNodes(nodes, query)
    assert.equal(bestAxNodes(nodes, query)[0], found[0])
    assert.deepEqual(bestAxNodes(found, query), bestAxNodes(nodes, query))
  }
})

test('an anonymous group can contain a lowercase close button', () => {
  const controls = ['e1 AXButton "close" press @300,300 60×24', 'e2 AXButton "Close Sidebar" press', 'e3 AXButton "close" press @8,8 14×14']
  assert.deepEqual(best(controls.join('\n'), { name: 'close' }), ['e1', 'e3'])
  controls[2] = 'e3 AXButton "close" press titlebar @8,8 14×14'
  assert.deepEqual(best(controls.join('\n'), { name: 'close' }), ['e1'])
})

test("the title bar's own buttons give way to a match as good as they are, and to nothing less", () => {
  // A small window with one Close button of its own, as the helper lists it: what is in it, then the title bar.
  const about = ['e1 AXStaticText "Version 4"', 'e2 AXButton "Close" press @780,650 80×24', 'e3 AXButton "close" press titlebar @8,8 14×14', 'e4 AXButton "minimize" press titlebar @28,8 14×14', 'e5 AXButton "zoom" press titlebar @48,8 14×14'].join('\n')
  assert.deepEqual(best(about, { name: 'Close' }), ['e2'], 'the one in the window, which is what a press meant before')
  assert.deepEqual(best(about, { name: 'close', role: 'AXButton' }), ['e2'])
  assert.deepEqual(matchAxNodes(parseAxText(about), { name: 'Close' }).map(n => n.ref), ['e2'])
  assert.deepEqual(best(about, { role: 'AXButton' }), ['e2'], 'by role alone the window has one button')
  // They are still found when they are all there is: by their names, and by role in a window that has no other.
  assert.deepEqual([best(about, { name: 'zoom' }), best(about, { name: 'minimize' })], [['e5'], ['e4']])
  const bare = about.split('\n').filter(line => !line.includes('"Close"')).join('\n')
  assert.deepEqual(best(bare, { name: 'Close' }), ['e3'])
  assert.deepEqual(best(bare, { role: 'button' }), ['e3', 'e4', 'e5'])
  // Nothing less than a match as good sets one aside. A button that only holds the word is less than the button of
  // that very name: `Close` beside `Close Tab` is the window's own, with one tab or with two, as it always was.
  const tab = 'e1 AXButton "Close Tab" press in TabGroup "Tab bar"', own = 'e9 AXButton "close" press titlebar @8,8 14×14'
  assert.deepEqual(best([tab, own].join('\n'), { name: 'Close' }), ['e9'])
  assert.deepEqual(best([tab, tab.replace('e1', 'e2'), own].join('\n'), { name: 'Close' }), ['e9'])
  assert.deepEqual(matchAxNodes(parseAxText([tab, own].join('\n')), { name: 'Close' }).map(n => n.ref), ['e9'], 'the label that only holds the word is left out, as beside any exact one')
  // So is a sentence that holds the word, and two buttons that hold it.
  const minimize = 'e9 AXButton "minimize" press titlebar @28,8 14×14', zoom = 'e9 AXButton "zoom" press titlebar @48,8 14×14', full = 'e9 AXButton "full screen" press titlebar @68,8 14×14'
  assert.deepEqual(best(['e1 AXStaticText "We minimize delays on the harbour line" in WebArea "Notices"', minimize].join('\n'), { name: 'minimize' }), ['e9'])
  // A heading and a text of that very name are no controls, and less than the button by the order. They stand beside
  // it all the same: the title bar's button wins no tie, and the three are three. A role tells them apart.
  const named = ['e1 AXHeading "Zoom"', 'e2 AXStaticText "Zoom"', zoom].join('\n')
  assert.deepEqual([best(named, { name: 'Zoom' }), best(named, { name: 'Zoom', role: 'AXButton' }), best(named, { name: 'zoom', role: 'AXHeading' })], [['e9', 'e1', 'e2'], ['e9'], ['e1']])
  assert.deepEqual(best(['e1 AXButton "Zoom in" press in Toolbar', 'e2 AXButton "Zoom out" press in Toolbar', zoom].join('\n'), { name: 'zoom' }), ['e9'])
  assert.deepEqual(best(['e1 AXButton "Leave full screen view" press in Toolbar', full].join('\n'), { name: 'full screen' }), ['e9'])
  // Nor do letters inside another word, a row, a value that holds the word, a link or a checkbox.
  assert.deepEqual(best(`e1 AXStaticText "Enclosed deck"\n${own}`, { name: 'Close' }), ['e9'])
  assert.deepEqual(best(`e1 AXStaticText "Closed on Sundays"\n${own}`, { name: 'Close' }), ['e9'])
  assert.deepEqual(best(`e1 AXRow "Close of sale" press\n${own}`, { name: 'Close' }), ['e9'])
  assert.deepEqual(best(`e1 AXTextArea "" value="Sailings close at nine"\n${own}`, { name: 'close' }), ['e9'])
  assert.deepEqual(best(`e1 AXLink "Close account" press\n${own}`, { name: 'Close' }), ['e9'])
  assert.deepEqual(best(`e1 AXCheckBox "Minimize windows into the Dock" value="0" press\n${minimize}`, { name: 'Minimize' }), ['e9'])
  // A match as good is a control of that very name, of any kind, and one that holds the words where the title bar's
  // own only holds them too.
  assert.deepEqual(best(['e1 AXLink "Minimize" press in WebArea "Notices"', minimize].join('\n'), { name: 'minimize' }), ['e1'])
  assert.deepEqual(best(['e1 AXButton "Full report" press', full].join('\n'), { name: 'full' }), ['e1'])
  // What is open on top comes before the window behind it, as it does for any button there: a sheet's button that
  // holds the word before the title bar's own, and a dialog's own title bar before a Close button behind the dialog.
  assert.deepEqual(best(['e1 AXButton "Close without saving" press in Sheet', own].join('\n'), { name: 'Close' }), ['e1'])
  assert.deepEqual(best(['e1 AXButton "Close" press', `${own} in Dialog "About"`].join('\n'), { name: 'Close' }), ['e9'])
  // A tie is with what is in the same surface as the button, or on top of it: a text of that name behind a dialog
  // is behind the dialog's title bar too, and one inside the dialog stands beside it.
  assert.deepEqual(best(['e1 AXStaticText "Close"', `${own} in Dialog "About"`].join('\n'), { name: 'Close' }), ['e9'])
  assert.deepEqual(best(['e1 AXStaticText "Close" in Dialog "About"', `${own} in Dialog "About"`].join('\n'), { name: 'Close' }), ['e9', 'e1'])
  assert.deepEqual(best(['e1 AXStaticText "Close" in Sheet', own].join('\n'), { name: 'Close' }), ['e9', 'e1'], 'a text of that name in a sheet over the window')
  // A helper from before the mark writes no `titlebar`, and nothing else is taken for one. Its `close` is then a
  // button like any other: beside a Close button of the window's own the two are two, and beside a label that only
  // holds the word the one of that very name is taken.
  const older = (lines: string): string => lines.replaceAll(' titlebar', '')
  assert.deepEqual(best(older(about), { name: 'Close' }), ['e2', 'e3'])
  assert.deepEqual(best(older([tab, own].join('\n')), { name: 'Close' }), ['e9'])
  // A dialog is a window too, and the lines of what is in it say so.
  assert.deepEqual(best('e1 AXButton "Close" press in Dialog "About"\ne2 AXButton "close" press titlebar @8,8 14×14 in Dialog "About"', { name: 'Close' }), ['e1'])
  // In an indented read they are the window's own children.
  assert.deepEqual(best(['e1 AXWindow "About"', '  e2 AXGroup "Notes"', '    e3 AXButton "Close" press', '  e4 AXButton "close" press titlebar @8,8 14×14'].join('\n'), { name: 'Close' }), ['e3'])
  // Only the helper's mark makes a title bar button. The mark is the bare word on a button's line: in a label, a
  // value or the name of what the element is in, the same word is the app's own, and on a link it marks nothing.
  const marked = (text: string): string[] => parseAxText(text).filter(n => n.titleBar).map(n => n.ref)
  assert.deepEqual(marked(about), ['e3', 'e4', 'e5'])
  assert.deepEqual(marked('e1 AXButton "titlebar" press\ne2 AXButton "close" value="titlebar" press in Group "titlebar"\ne3 AXLink "close" press titlebar'), [])
  // With it a button is the title bar's whatever the app calls it, however deep a read lists it, and whatever else
  // its line says.
  assert.deepEqual(marked('e1 AXButton "Close Window" press titlebar\n      e2 AXButton "close" press disabled titlebar offscreen @8,8 14×14 in Dialog "About"'), ['e1', 'e2'])
  assert.deepEqual(best('e1 AXButton "Close Window" press\ne2 AXButton "Close Window" press titlebar', { name: 'Close Window' }), ['e1'])
})

test("a name that only the title bar's button has in view is looked for past it, where the window's own button of that name is the one meant", async () => {
  const own = 'e3 AXButton "close" press titlebar @8,8 14×14', below = 'e9 AXButton "Close" press offscreen @780,1650 80×24'
  const rig = (past: string[], outside = 5, whole = true, mine = own) => {
    // `whole`: the read past the view gets as far as the title bar, which a tree lists last.
    const lines = (f: Record<string, unknown>) => f.offscreen ? [...past, ...(whole ? [mine] : [])] : [mine]
    const port = new MemoryHelper((op, f) => op !== 'ax_tree' ? { method_used: 'ax' }
      : { text: lines(f).join('\n'), refs: lines(f).length, truncated: Boolean(f.offscreen) && !whole, window: 11, ...(f.offscreen ? {} : { offscreen: outside }) })
    port.hello = { ...port.hello, capabilities: { skylight_post: true, ax_offscreen: true } }
    return { port, ax: new AxBackend(new HelperClient(port)) }
  }
  const reads = (port: MemoryHelper) => port.of('ax_tree').map(t => t.offscreen ?? false)
  // A long window whose Close button is below the fold: the title bar's is exact and in view, and it is not the one.
  const a = rig([below])
  assert.deepEqual(await a.ax.only(11, { name: 'Close' }, { offscreen: true }), { ref: 'e9', line: below, offscreen: true })
  assert.deepEqual(reads(a.port), [false, true])
  // One there that only holds the word is less than the button of that very name in view, and does not stand in for
  // it. After a whole look the title bar's own button is the element. A look that was cut before the title bar,
  // which a tree lists last, has not shown that the window holds no button of that name: the title bar's is then a
  // candidate with its ref, and it is not pressed.
  const tab = 'e7 AXButton "Close Tab" press offscreen @20,900 80×24'
  const candidate = (line: string, name: string) => ({
    message: `One AXButton matches ${JSON.stringify(name)} in a read that was cut short, so it is not known to be the only one: aim at it by its ref (${line.split(' ')[0]}) if it is the one meant, or narrow the name, add a role, or read that part of the window.`,
    retryable: false, detail: { reason: 'target_unknown', matches: 1, truncated: true, candidates: [line], ref: line.split(' ')[0] },
  })
  assert.deepEqual(await rig([tab]).ax.only(11, { name: 'Close' }, { offscreen: true }), { ref: 'e3', line: own })
  assert.deepEqual(await rig([tab], 5, false).ax.only(11, { name: 'Close' }, { offscreen: true }), candidate(own, 'Close'))
  // The same for a link there that holds the word, and for the window's minimize button and a link at the foot of a
  // page.
  const account = 'e7 AXLink "Close account" press offscreen @20,1650 120×20', caption = 'e7 AXStaticText "Close" offscreen @20,900 80×18'
  const minimize = 'e4 AXButton "minimize" press titlebar @28,8 14×14', fares = 'e8 AXLink "Minimize fares" press offscreen @20,3100 120×18 in WebArea "Fares"'
  for (const whole of [true, false]) {
    const said = whole ? 'a whole read' : 'a read that was cut'
    assert.deepEqual(await rig([account], 5, whole).ax.only(11, { name: 'Close' }, { offscreen: true }), whole ? { ref: 'e3', line: own } : candidate(own, 'Close'), said)
    assert.deepEqual(await rig([fares], 5, whole, minimize).ax.only(11, { name: 'minimize' }, { offscreen: true }), whole ? { ref: 'e4', line: minimize } : candidate(minimize, 'minimize'), said)
  }
  // A text of that very name there is no control, and the title bar's button wins no tie with it: the two are two,
  // and after a look that was cut two or more. Neither is pressed, and a role says which is meant.
  const tie = (count: string) => `${count} elements have the whole name "Close", the title bar's own button among them, and that button wins no tie. Aim at one by its ref, or add a role.`
  assert.deepEqual(await rig([caption]).ax.only(11, { name: 'Close' }, { offscreen: true }), { message: tie('2'), retryable: false, detail: { reason: 'target_ambiguous', matches: 2, candidates: [own, caption] } })
  assert.deepEqual(await rig([caption], 5, false).ax.only(11, { name: 'Close' }, { offscreen: true }), { message: tie('2 or more'), retryable: false, detail: { reason: 'target_ambiguous', matches: 2, truncated: true, candidates: [own, caption] } })
  assert.deepEqual(await rig([caption]).ax.only(11, { name: 'Close', role: 'AXButton' }, { offscreen: true }), { ref: 'e3', line: own })
  // A control of that very name down there is as good a match, and is the one meant. Where the read that found it
  // was cut it is a candidate, as any one match of a cut look is: another of the name may be in what it left out.
  assert.deepEqual(await rig([below], 5, false).ax.only(11, { name: 'Close' }, { offscreen: true }), {
    message: 'One AXButton matches "Close" in a read that was cut short, so it is not known to be the only one: aim at it by its ref (e9) if it is the one meant, or narrow the name, add a role, or read that part of the window.',
    retryable: false, detail: { reason: 'target_unknown', matches: 1, truncated: true, candidates: [below], ref: 'e9', offscreen: true },
  })
  assert.deepEqual(await rig([fares.replace('Minimize fares', 'Minimize')], 5, true, minimize).ax.only(11, { name: 'minimize' }, { offscreen: true }), { ref: 'e8', line: fares.replace('Minimize fares', 'Minimize'), offscreen: true })
  // A control in a sheet over the window that holds the word comes before the title bar's own button in view, and
  // so it does where the look finds it: the answer is the look's, by the same order.
  const sheet = 'e7 AXButton "Close without saving" press offscreen @20,900 160×24 in Sheet'
  assert.deepEqual(await rig([sheet]).ax.only(11, { name: 'Close' }, { offscreen: true }), { ref: 'e7', line: sheet, offscreen: true })
  // A name that is only a part of the title bar's own label is no name for the button, so nothing in view has it:
  // what holds the words out of view is found there, as for any name. So is one of that very name there.
  const full = 'e5 AXButton "full screen" press titlebar @68,8 14×14', report = 'e7 AXButton "Full report" press offscreen @20,900 80×24'
  assert.deepEqual(await rig([report], 5, true, full).ax.only(11, { name: 'full' }, { offscreen: true }), { ref: 'e7', line: report, offscreen: true })
  assert.deepEqual(await rig([report.replace('Full report', 'Full')], 5, true, full).ax.only(11, { name: 'full' }, { offscreen: true }), { ref: 'e7', line: report.replace('Full report', 'Full'), offscreen: true })
  // Two of them out of view are two, and the title bar's is not pressed in their place.
  const twin = below.replace('e9', 'e10')
  assert.deepEqual(await rig([below, twin]).ax.only(11, { name: 'Close' }, { offscreen: true }), {
    message: '2 AXButton elements match "Close". Aim at one by its ref.', retryable: false, detail: { reason: 'target_ambiguous', matches: 2, candidates: [below, twin], offscreen: true },
  })
  // Nothing else has the name anywhere: the title bar's own button is what it means, as before.
  const b = rig([])
  assert.deepEqual(await b.ax.only(11, { name: 'Close' }, { offscreen: true }), { ref: 'e3', line: own })
  assert.deepEqual(reads(b.port), [false, true])
  // A window with nothing out of view, and a caller that does not look there, read once.
  const c = rig([below], 0)
  assert.deepEqual([await c.ax.only(11, { name: 'Close' }, { offscreen: true }), reads(c.port)], [{ ref: 'e3', line: own }, [false]])
  const d = rig([below])
  assert.deepEqual([await d.ax.only(11, { name: 'Close' }), reads(d.port)], [{ ref: 'e3', line: own }, [false]])
  // A read past the view that was cut before the title bar lists nothing of that name, and has not shown that the
  // window holds no Close button of its own: the title bar's is a candidate, and it is not pressed.
  const e = rig([], 5, false)
  assert.deepEqual([await e.ax.only(11, { name: 'Close' }, { offscreen: true }), reads(e.port)], [candidate(own, 'Close'), [false, true]])
  // The letters of a part of its label, where nothing else in the window holds them: no element has them, and the
  // answer names the button they are in. In a look that fell short that is not known: nothing, and for a caller
  // that asked to be told, not known, in the words any name gets there.
  const none = rig([], 5, true, full)
  assert.deepEqual([await none.ax.only(11, { name: 'Screen' }, { offscreen: true }), reads(none.port)], [{
    message: `No element matches "Screen". The title bar's own button "full screen" (e5) only holds those letters, and it answers to its whole label: aim at it by that label or by its ref if it is the one meant.`,
    retryable: false, detail: { reason: 'target_not_found', matches: 0, candidates: [full] },
  }, [false, true]])
  assert.equal(await rig([], 5, false, full).ax.only(11, { name: 'Screen' }, { offscreen: true }), undefined)
  assert.deepEqual(await rig([], 5, false, full).ax.only(11, { name: 'Screen' }, { offscreen: true, unsure: true }), {
    message: 'No unique AX target: the read was cut short and may not list every match. Read the window and narrow by role or use a ref.', retryable: false, detail: { reason: 'target_unknown', matches: 0, truncated: true },
  })
})

test("letters inside a title bar button's label are no name for it, and its whole label wins no tie with an element of that name", async () => {
  const close = 'e7 AXButton "close" press titlebar @8,8 14×14', minimize = 'e8 AXButton "minimize" press titlebar @28,8 14×14', zoom = 'e9 AXButton "zoom" press titlebar @48,8 14×14'
  const full = 'e6 AXButton "full screen" press titlebar @68,8 14×14', bar = [close, minimize, zoom].join('\n')
  // A fares table with a column for the lowest fare and one for the highest. `Min` is in `minimize`, and a button
  // is a control where a text is none: by the order alone the press would minimize the window.
  assert.deepEqual(best(`e1 AXStaticText "Min"\ne2 AXStaticText "Max"\n${bar}`, { name: 'Min' }), ['e1'])
  assert.deepEqual(best(`${bar}\ne1 AXCell "Min"`, { name: 'min' }), ['e1'], 'wherever the read lists the title bar')
  // `OS` is in `close`: a column in a table of check-in kiosks, and the window stays open.
  assert.deepEqual(best(`e1 AXCell "OS"\n${bar}`, { name: 'OS' }), ['e1'])
  // What only holds the letters sets the button aside as well, a text or a heading: it is no less of a name for them.
  assert.deepEqual(best(`e1 AXStaticText "Harbour zoo"\n${bar}`, { name: 'zoo' }), ['e1'])
  assert.deepEqual(best(`e1 AXHeading "Full"\n${full}`, { name: 'full' }), ['e1'])
  // Two rows that hold them are two, and the window does not go to full screen in their place.
  assert.deepEqual(best(`e1 AXRow "Departures screen"\ne2 AXRow "Arrivals screen"\n${full}`, { name: 'Screen' }), ['e1', 'e2'])
  // The order itself lists no title bar button among such matches.
  assert.deepEqual(matchAxNodes(parseAxText(`e1 AXStaticText "Min"\n${bar}`), { name: 'Min' }).map(n => n.ref), ['e1'])
  // Where nothing else holds the letters there is no match at all: a part of its label presses no title bar button.
  assert.deepEqual([best(`e1 AXStaticText "Sailings today"\n${bar}`, { name: 'Min' }), best(`e1 AXStaticText "Sailings today"\n${bar}`, { name: 'OS' })], [[], []])
  assert.deepEqual(matchAxNodes(parseAxText(`e1 AXStaticText "Sailings today"\n${bar}`), { name: 'Min' }), [])
  // The whole label is the button's name. Beside what only holds the word it is the window's own button, as it
  // was. Beside a text, a row or a cell of that very name it wins no tie: the two are two, the button first.
  assert.deepEqual(best(`e1 AXStaticText "Minimize"\n${bar}`, { name: 'Minimize' }), ['e8', 'e1'])
  assert.deepEqual([best(`e1 AXRow "Zoom"\n${bar}`, { name: 'Zoom' }), best(`e1 AXCell "Close"\n${bar}`, { name: 'Close' })], [['e9', 'e1'], ['e7', 'e1']])
  assert.deepEqual(best(`e1 AXStaticText "Zoom level"\n${bar}`, { name: 'Zoom' }), ['e9'])
  // Each is reached by its role, as by its ref or its exact name.
  assert.deepEqual([best(`e1 AXCell "Close"\n${bar}`, { name: 'Close', role: 'AXCell' }), best(`e1 AXCell "Close"\n${bar}`, { name: 'Close', role: 'AXButton' })], [['e1'], ['e7']])
  // Only the helper's mark makes a title bar button. Without it a button that holds the letters is matched as any is.
  assert.deepEqual(best(`e1 AXStaticText "Min"\n${bar}`.replaceAll(' titlebar', ''), { name: 'Min' }), ['e8'])

  // Below the fold it is the same as for any name that nothing in view has: an element of that very name there is
  // what the letters mean, a heading too, and so is the one element there that holds them.
  const rig = (view: string[], past: string[]) => {
    const lines = (f: Record<string, unknown>) => f.offscreen ? [...past, ...view] : view
    const port = new MemoryHelper((op, f) => op !== 'ax_tree' ? { method_used: 'ax' } : { text: lines(f).join('\n'), refs: lines(f).length, truncated: false, window: 11, ...(f.offscreen ? {} : { offscreen: past.length }) })
    port.hello = { ...port.hello, capabilities: { skylight_post: true, ax_offscreen: true } }
    return new AxBackend(new HelperClient(port))
  }
  const heading = 'e1 AXHeading "Full" offscreen @20,1650 200×24', notice = 'e1 AXStaticText "Full on Sundays" offscreen @20,1650 200×18'
  assert.deepEqual(await rig([full], [heading]).only(11, { name: 'full' }, { offscreen: true }), { ref: 'e1', line: heading, offscreen: true })
  assert.deepEqual(await rig([full], [notice]).only(11, { name: 'full' }, { offscreen: true }), { ref: 'e1', line: notice, offscreen: true })
  // A tie in view is looked for past the view as the button alone is: a control of that very name there is what the
  // name means, and with none there the two stay two.
  const label = 'e1 AXStaticText "Close" @40,80 60×18', button = 'e9 AXButton "Close" press offscreen @780,1650 80×24'
  assert.deepEqual(await rig([label, close], [button]).only(11, { name: 'Close' }, { offscreen: true }), { ref: 'e9', line: button, offscreen: true })
  const two = await rig([label, close], ['e2 AXStaticText "Sailings today" offscreen @40,900 160×18']).only(11, { name: 'Close' }, { offscreen: true })
  assert.deepEqual(two && 'detail' in two ? [two.detail.reason, two.detail.matches, two.detail.candidates] : two, ['target_ambiguous', 2, [close, label]])
  // The letters of a part of a label in a whole read with nothing out of view: none, with the button named. Two
  // buttons that hold them are both listed, and by a role the title bar has no part in, nothing is.
  const lone = await rig(['e1 AXStaticText "Deck plan" @40,80 60×18', close, minimize, zoom], []).only(11, { name: 'o' }, { offscreen: true })
  assert.deepEqual(lone, {
    message: `No element matches "o". 2 of the title bar's own buttons only hold those letters, and each answers to its whole label: aim at one by its label or by its ref if it is the one meant.`,
    retryable: false, detail: { reason: 'target_not_found', matches: 0, candidates: [close, zoom] },
  })
  const roled = await rig([close, minimize, zoom], []).only(11, { name: 'Min', role: 'AXButton' })
  assert.deepEqual(roled && 'detail' in roled ? [roled.message.split('.')[0], roled.detail.candidates] : roled, ['No element matches "Min" with role AXButton', [minimize]])
  assert.equal(await rig([close, minimize, zoom], []).only(11, { name: 'Min', role: 'AXCell' }), undefined)
  // More of them than a refusal lists, as with several dialogs open over a window: the lines stop at the cap, and
  // the count does not.
  const many = Array.from({ length: AX_CANDIDATES + 1 }, (_, i) => `e${20 + i} AXButton "close" press titlebar @8,8 14×14 in Dialog "Notice ${i + 1}"`)
  const capped = await rig(many, []).only(11, { name: 'os' })
  assert.deepEqual(capped && 'detail' in capped ? [capped.message.split('.')[1], capped.detail.candidates] : capped,
    [` ${AX_CANDIDATES + 1} of the title bar's own buttons only hold those letters, and each answers to its whole label: aim at one by its label or by its ref if it is the one meant`, many.slice(0, AX_CANDIDATES)])
  // By a role alone they are buttons like any other: three are three, in the words for a role.
  const three = await rig([close, minimize, zoom], []).only(11, { role: 'AXButton' })
  assert.deepEqual(three && 'detail' in three ? [three.message, three.detail.reason] : three, ['3 elements have role AXButton. Aim at one by its ref, or add a name.', 'target_ambiguous'])
})

test("a write by a name the title bar has is aimed at a field or a dropdown that holds the name, and not at the window's own button", async () => {
  const zoom = 'e9 AXButton "zoom" press titlebar @48,8 14×14', close = 'e7 AXButton "close" press titlebar @8,8 14×14'
  const level = 'e1 AXTextField "Zoom level" value="100"', step = 'e2 AXTextField "Zoom step" value="5"'
  // The window's zoom button takes no value. A field that holds the name is what a value is written to, though the
  // button has the name whole.
  assert.deepEqual(best(`${level}\n${zoom}`, { name: 'Zoom' }, { prefer: FIELDS }), ['e1'])
  assert.deepEqual(best(`${zoom}\n${level}`, { name: 'zoom' }, { prefer: FIELDS }), ['e1'], 'wherever the read lists the title bar')
  assert.deepEqual(best(`e1 AXTextField "Close date" value=""\n${close}`, { name: 'Close' }, { prefer: FIELDS }), ['e1'])
  // Nor does it hold options: a pop-up that holds the name is what an option is chosen from.
  assert.deepEqual(best(`e1 AXPopUpButton "Zoom level" value="100%" press\n${zoom}`, { name: 'Zoom' }, { prefer: [...AX_CHOICE_ROLES] }), ['e1'])
  // Two fields that hold the name are two, and the button is not written to in their place.
  assert.deepEqual(best(`${level}\n${step}\n${zoom}`, { name: 'Zoom' }, { prefer: FIELDS }), ['e1', 'e2'])
  // A field of that very name is the one, as it was, beside one that only holds it.
  assert.deepEqual(best(`e3 AXTextField "Zoom" value="100"\n${level}\n${zoom}`, { name: 'Zoom' }, { prefer: FIELDS }), ['e3'])
  // A press is no write: `Zoom` beside the field is the window's own button, as it was.
  assert.deepEqual(best(`${level}\n${zoom}`, { name: 'Zoom' }), ['e9'])
  // A write that finds no field is still aimed at the best match there is, and the helper refuses what takes no value.
  assert.deepEqual(best(`e1 AXStaticText "Zoom level"\n${zoom}`, { name: 'Zoom' }, { prefer: FIELDS }), ['e9'])
  // Only the title bar's buttons give way so. A control of that very name in the window keeps its place beside a
  // field that holds the name: a slider takes a value too.
  assert.deepEqual(best('e1 AXSlider "Volume" value="40"\ne2 AXTextField "Volume level" value="40"', { name: 'Volume' }, { prefer: FIELDS }), ['e1'])
  // The order is told what the write means. It is the order that leaves out what only holds the words beside an
  // exact match, so without that the field would be gone before anything looked for one.
  const refs = (options: { prefer?: readonly string[] }) => matchAxNodes(parseAxText(`${level}\n${zoom}`), { name: 'Zoom' }, options).map(n => n.ref)
  assert.deepEqual([refs({ prefer: FIELDS }), refs({})], [['e1'], ['e9']])

  // The same through a lookup, which reads the window in view and, where only the title bar matched there, past it.
  const rig = (view: string[], past: string[] = [], cut = false) => {
    const lines = (f: Record<string, unknown>) => f.offscreen ? [...past, ...view] : view
    const port = new MemoryHelper((op, f) => op !== 'ax_tree' ? { method_used: 'ax' } : { text: lines(f).join('\n'), refs: lines(f).length, truncated: cut && !!f.offscreen, window: 11, ...(f.offscreen || !past.length ? {} : { offscreen: past.length }) })
    port.hello = { ...port.hello, capabilities: { skylight_post: true, ax_offscreen: true } }
    return new AxBackend(new HelperClient(port))
  }
  assert.deepEqual(await rig([level, zoom]).only(11, { name: 'Zoom' }, { offscreen: true, prefer: FIELDS }), { ref: 'e1', line: level })
  // A field below the fold that holds the name: the button is all that matched in view, and it is not what is written to.
  const below = 'e1 AXTextField "Zoom level" value="100" offscreen @140,1650 80×24', twin = 'e2 AXTextField "Zoom step" value="5" offscreen @140,1690 80×24'
  assert.deepEqual(await rig([zoom], [below]).only(11, { name: 'Zoom' }, { offscreen: true, prefer: FIELDS }), { ref: 'e1', line: below, offscreen: true })
  const partial = await rig([zoom], [below], true).only(11, { name: 'Zoom' }, { offscreen: true, prefer: FIELDS })
  assert.deepEqual(partial && 'detail' in partial ? [partial.detail.truncated, partial.detail.candidates] : partial, [true, [below]])
  // Two of them there are two.
  const two = await rig([zoom], [below, twin]).only(11, { name: 'Zoom' }, { offscreen: true, prefer: FIELDS })
  assert.deepEqual(two && 'detail' in two ? [two.message, two.detail.matches, two.detail.candidates, two.detail.offscreen] : two, ['2 AXTextField elements match "Zoom". Aim at one by its ref.', 2, [below, twin], true])
  // A press on that name with the same field below the fold stays with the button in view.
  assert.deepEqual(await rig([zoom], [below]).only(11, { name: 'Zoom' }, { offscreen: true }), { ref: 'e9', line: zoom })
  // A field in view that holds the name stands as it did: one below the fold that only holds it too does not join it.
  assert.deepEqual(await rig([level, zoom], [twin]).only(11, { name: 'Zoom' }, { offscreen: true, prefer: FIELDS }), { ref: 'e1', line: level })
})

test('scroll areas asked for by role alone are panes, and the biggest of them is the one, when one is', () => {
  // A list and detail window: the content and the sidebar beside it.
  const split = 'e1 AXScrollArea "" @220,60 680×640\ne2 AXScrollArea "" @0,60 220×640'
  assert.deepEqual(best(split, { role: 'AXScrollArea' }), ['e1'])
  assert.deepEqual(best(split.split('\n').reverse().join('\n'), { role: 'scrollarea' }), ['e1'], 'by its size, wherever it is listed')
  assert.deepEqual(best(`${split}\ne3 AXScrollArea "" @220,700 680×60`, { role: 'AXScrollArea' }), ['e1'])
  // Two of one size are two, and so are panes when one of them has no size on its line.
  assert.deepEqual(best('e1 AXScrollArea "" @0,60 450×640\ne2 AXScrollArea "" @450,60 450×640', { role: 'AXScrollArea' }), ['e1', 'e2'])
  assert.deepEqual(best('e1 AXScrollArea "" @0,60 300×640\ne2 AXScrollArea "" @300,60 300×640\ne3 AXScrollArea "" @600,60 200×640', { role: 'AXScrollArea' }), ['e1', 'e2', 'e3'])
  assert.deepEqual(best('e1 AXScrollArea "" @220,60 680×640\ne2 AXScrollArea ""', { role: 'AXScrollArea' }), ['e1', 'e2'])
  assert.deepEqual(best('e1 AXScrollArea "" value="@0,0 9000×9000"\ne2 AXScrollArea "" @0,60 220×640', { role: 'AXScrollArea' }), ['e1', 'e2'], 'a value that reads like a size is not one')
  // Only panes, and only by role: a name is a name, and two fields of one role are not panes.
  assert.deepEqual(best('e1 AXScrollArea "Lines" @220,60 680×640\ne2 AXScrollArea "Lines" @0,60 220×640', { name: 'Lines' }), ['e1', 'e2'])
  assert.deepEqual(best('e1 AXScrollArea "Lines" @220,60 680×640\ne2 AXScrollArea "Lines" @0,60 220×640', { name: 'Lines', role: 'AXScrollArea' }), ['e1', 'e2'])
  assert.deepEqual(best('e1 AXTextField "From" value="" @20,60 400×24\ne2 AXTextField "To" value="" @20,90 200×24', { role: 'AXTextField' }), ['e1', 'e2'])
  assert.deepEqual(best('e1 AXButton "Book" press @20,60 400×24\ne2 AXButton "Search" press @20,90 200×24', { role: 'AXButton' }), ['e1', 'e2'])
  // The bounds are read where the helper writes them: before a flat result's breadcrumb, and after a pane's state.
  assert.deepEqual(best('e1 AXScrollArea "" @0,60 220×640 in Group "Lines"\ne2 AXScrollArea "" scroll_to @220,60 680×640 in Group "Lines"', { role: 'AXScrollArea' }), ['e2'])
})

test('a name looked for in the web page alone asks the helper for that, in view and past it, and a helper that cannot do it is not asked', async () => {
  const reload = 'e5 AXButton "Reload timetable" press @20,200 120×24', fares = 'e9 AXLink "Fares" press offscreen @20,900 60×18'
  const helper = new MemoryHelper((op, f) => op !== 'ax_tree' ? {}
    : f.exact_name ? { text: f.offscreen ? fares : '', refs: f.offscreen ? 1 : 0, ...(f.offscreen ? { unique_ref: 'e9' } : { offscreen: 4 }), window: 11, generation: 2, truncated: false, cached: false }
      : { text: reload, refs: 1, window: 11, truncated: false })
  helper.hello = { ...helper.hello, capabilities: { skylight_post: true, ax_offscreen: true, ax_web_scope: true } }
  const ax = new AxBackend(new HelperClient(helper))
  assert.deepEqual(await ax.only(11, { name: 'reload' }, { in: 'web' }), { ref: 'e5', line: reload })
  assert.deepEqual(await ax.named(11, 'Fares', undefined, { offscreen: true, in: 'web' }), { ref: 'e9', line: fares, offscreen: true })
  assert.deepEqual(helper.of('ax_tree').map(f => [f.query ?? f.exact_name, f.in, f.offscreen]), [['reload', 'web', undefined], ['Fares', 'web', undefined], ['Fares', 'web', true]])
  // Asked for nowhere in particular, a name is looked for in the whole window, as before.
  await ax.only(11, { name: 'reload' })
  await ax.named(11, 'Fares')
  assert.deepEqual(helper.of('ax_tree').slice(3).map(f => 'in' in f), [false, false])
  // A helper from before a read of the page alone would read the whole window all the same: it is not asked.
  const old = new MemoryHelper(() => ({ text: reload, refs: 1, window: 11 }))
  const before = new AxBackend(new HelperClient(old))
  for (const look of [() => before.only(11, { name: 'reload' }, { in: 'web' }), () => before.named(11, 'Fares', undefined, { in: 'web' })]) {
    await assert.rejects(look(), (e: any) => e.code === 'unavailable' && e.detail.reason === 'in_unsupported')
  }
  assert.equal(old.of('ax_tree').length, 0)
})

test('an exact name is one element in a fresh, whole read, and what is not says whether there are none or several', () => {
  const read = { window: 11, generation: 4, truncated: false, cached: false }
  const back = 'e31 AXButton "Go Back" press @20,52 28×28'
  assert.deepEqual(exactAxTarget({ ...read, text: back, refs: 1, uniqueRef: 'e31' }, { window: 11, exactName: 'Go Back' }), { ref: 'e31', line: back })
  // An older or a scripted helper that sends no text still names the element.
  assert.deepEqual(exactAxTarget({ ...read, text: '', refs: 1, uniqueRef: 'e31' }, { window: 11, exactName: 'Go Back' }), { ref: 'e31' })

  assert.deepEqual(exactAxTarget({ ...read, text: '', refs: 0 }, { window: 11, exactName: 'Back', role: 'AXButton' }), {
    message: 'No element is named "Back" with role AXButton. An exact name is the whole label, in the same case. Read the window for what is there.',
    retryable: false, detail: { reason: 'target_not_found', matches: 0, truncated: false },
  })
  const sailings = Array.from({ length: 12 }, (_, i) => `e${40 + i} AXButton "Book" press @700,${90 + i * 30} 60×22`)
  assert.deepEqual(exactAxTarget({ ...read, text: sailings.join('\n'), refs: 12 }, { window: 11, exactName: 'Book' }), {
    message: '12 elements are named "Book". Aim at one by its ref, or narrow by role.',
    retryable: false, detail: { reason: 'target_ambiguous', matches: 12, truncated: false, candidates: sailings.slice(0, AX_CANDIDATES) },
  })
  assert.equal(AX_CANDIDATES, 8)
  // With a role given there is nothing left to narrow by, and a line that is a note is not a candidate.
  const menu = `${sailings[0]}\nopen menu:\n  e90 AXMenuItem "Book" cancel,press,pick\n… menu truncated; raise maxBytes`
  assert.deepEqual(exactAxTarget({ ...read, text: menu, refs: 2, truncated: true }, { window: 11, exactName: 'Book', role: 'button' }), {
    message: '2 or more elements are named "Book" with role button. Aim at one by its ref.',
    retryable: false, detail: { reason: 'target_ambiguous', matches: 2, truncated: true, candidates: [sailings[0], 'e90 AXMenuItem "Book" cancel,press,pick'] },
  })
  assert.equal((exactAxTarget({ ...read, text: 'e1 AXButton "Say \'when\'"\ne2 AXButton "Say \'when\'"', refs: 2 }, { window: 11, exactName: 'Say "when"' }) as { message: string }).message, '2 elements are named "Say \\"when\\"". Aim at one by its ref, or narrow by role.')

  // A read that cannot say there is only one: cut short, out of time, from the cache, of another window, without a
  // generation to hold the act to, or with a count and no element. None of them is "none", and none is "one".
  // The words are the ones there always were. A read that was cut or ran out of time says so in them: with one
  // match, that is the whole reason it is not the one.
  const unsure = 'No unique AX target. Read the window and narrow by role or use a ref.'
  const short = (how: string) => `No unique AX target: the read ${how} and may not list every match. Read the window and narrow by role or use a ref.`
  for (const [flaw, refs] of [[{ truncated: true }, 1], [{ timedOut: true }, 1], [{ cached: true }, 1], [{ window: 12 }, 1], [{ generation: undefined }, 1], [{ uniqueRef: undefined }, 1], [{ truncated: true }, 0], [{ timedOut: true }, 0]] as const) {
    const text = refs ? back : ''
    assert.deepEqual(exactAxTarget({ ...read, text, refs, uniqueRef: 'e31', ...flaw }, { window: 11, exactName: 'Go Back' }), {
      message: 'truncated' in flaw ? short('was cut short') : 'timedOut' in flaw ? short('ran out of time') : unsure,
      // Which it is cannot be said, and only a read that ran out of time or came from a cache may say it the next time.
      retryable: 'timedOut' in flaw || 'cached' in flaw,
      detail: { reason: 'target_unknown', matches: refs, truncated: 'truncated' in flaw, ...(refs ? { candidates: [back] } : {}) },
    }, JSON.stringify(flaw))
  }
  assert.equal((exactAxTarget({ ...read, text: back, refs: 1, uniqueRef: 'e31', truncated: true, window: 12 }, { window: 11, exactName: 'Go Back' }) as { message: string }).message, unsure, 'a read of another window says nothing of this one')
  // Nor does it say to ask again: what ran out of time there was not a read of this window.
  assert.deepEqual(exactAxTarget({ ...read, text: back, refs: 1, uniqueRef: 'e31', timedOut: true, window: 12 }, { window: 11, exactName: 'Go Back' }), { message: unsure, retryable: false, detail: { reason: 'target_unknown', matches: 1, truncated: false, candidates: [back] } })
  // Several in a read that ran out of time are at least that many. Several in another window are not said to be here.
  const two = { text: sailings.slice(0, 2).join('\n'), refs: 2 }
  assert.equal((exactAxTarget({ ...read, ...two, timedOut: true }, { window: 11, exactName: 'Book' }) as { message: string }).message, '2 or more elements are named "Book". Aim at one by its ref, or narrow by role.')
  assert.deepEqual(exactAxTarget({ ...read, ...two, window: 12 }, { window: 11, exactName: 'Book' }), { message: unsure, retryable: false, detail: { reason: 'target_unknown', matches: 2, truncated: false, candidates: sailings.slice(0, 2) } })
  // A read that counted no element has no candidates, whatever text it holds.
  assert.deepEqual(exactAxTarget({ window: 11, truncated: false, refs: 0, text: 'e1 AXButton "Search"\ne2 AXLink "Fares"' }, { window: 11, exactName: 'Book' }), { message: unsure, retryable: false, detail: { reason: 'target_unknown', matches: 0, truncated: false } })
})

test("an exact name in a read of a browser's window without its page is neither none nor one, and the refusal says why the page is not there", async () => {
  const read = { window: 11, generation: 4, truncated: false, cached: false }
  const asked = { reason: 'page_asked', retryable: true }, hidden = { reason: 'page_hidden', retryable: false, occludedBy: [12, 14] }
  const whyAsked = 'the app had stopped giving its pages to accessibility and was asked for them again, or the window is showing after an earlier look found it without its page, and the page had not come into the tree when the read ended'
  const whyHidden = 'the window is not showing (covered by windows 12, 14), and the app builds no accessibility tree for a page then: show part of the window, or read the page over DevTools'
  // Nothing in what was read has the name: it may be an element of the page.
  assert.deepEqual(exactAxTarget({ ...read, text: '', refs: 0, noPage: asked }, { window: 11, exactName: 'Send order' }), {
    message: `No element is named "Send order" in what was read, and the window's page was not in it: ${whyAsked}. The same call may find it.`,
    detail: { matches: 0, truncated: false, reason: 'page_asked', noPage: asked },
    retryable: true,
  })
  assert.deepEqual(exactAxTarget({ ...read, text: '', refs: 0, noPage: hidden }, { window: 11, exactName: 'Send order', role: 'button' }), {
    message: `No element is named "Send order" with role button in what was read, and the window's page was not in it: ${whyHidden}.`,
    detail: { matches: 0, truncated: false, reason: 'page_hidden', noPage: hidden },
    retryable: false,
  })
  // One has it, in the toolbar. A link of the page may have it too, and the act would go to the wrong one of the two.
  const back = 'e31 AXButton "Back" press @6,46 34×34'
  assert.deepEqual(exactAxTarget({ ...read, text: back, refs: 1, uniqueRef: 'e31', noPage: hidden }, { window: 11, exactName: 'Back' }), {
    message: `One element is named "Back" in what was read, and the window's page was not in it, where another may have the name: ${whyHidden}. If this one is meant, aim at it by its ref.`,
    detail: { matches: 1, truncated: false, candidates: [back], reason: 'page_hidden', noPage: hidden },
    retryable: false,
  })
  // A reason a newer helper gives is named as it came, and a page with nothing over it names no window.
  assert.match((exactAxTarget({ ...read, text: '', refs: 0, noPage: { reason: 'page_asleep', retryable: false } }, { window: 11, exactName: 'Back' }) as { message: string }).message, /was not in it: the helper gives page_asleep as the reason\.$/)
  assert.match((exactAxTarget({ ...read, text: '', refs: 0, noPage: { reason: 'page_hidden', retryable: false } }, { window: 11, exactName: 'Back' }) as { message: string }).message, /was not in it: the window is not showing, and the app builds/)
  // Several are several with the page or without it, and a read that fell short for another reason says that
  // reason, in the words there always were: neither is refused for the page.
  const twins = 'e31 AXButton "Back" press @6,46 34×34\ne40 AXButton "Back" press @6,86 34×34'
  assert.deepEqual(exactAxTarget({ ...read, text: twins, refs: 2, noPage: asked }, { window: 11, exactName: 'Back' }), {
    message: '2 elements are named "Back". Aim at one by its ref, or narrow by role.',
    retryable: false, detail: { reason: 'target_ambiguous', matches: 2, truncated: false, candidates: twins.split('\n') },
  })
  assert.deepEqual(exactAxTarget({ ...read, text: '', refs: 0, truncated: true, noPage: asked }, { window: 11, exactName: 'Back' }), {
    message: 'No unique AX target: the read was cut short and may not list every match. Read the window and narrow by role or use a ref.',
    retryable: false, detail: { reason: 'target_unknown', matches: 0, truncated: true },
  })

  // The backend's lookup passes on what the helper said of the page.
  const port = new MemoryHelper((op, fields) => op !== 'ax_tree' ? { method_used: 'ax' }
    : { text: fields.exact_name === 'Back' ? back : '', refs: fields.exact_name === 'Back' ? 1 : 0, ...(fields.exact_name === 'Back' ? { unique_ref: 'e31' } : {}), generation: 4, truncated: false, window: 11, cached: false, no_page: { reason: 'page_asked', retryable: true } })
  const ax = new AxBackend(new HelperClient(port))
  const none = await ax.named(11, 'Send order') as AxUnresolved
  assert.deepEqual([none.detail.matches, none.detail.reason, none.detail.noPage, none.retryable], [0, 'page_asked', asked, true])
  const one = await ax.named(11, 'Back') as AxUnresolved
  assert.deepEqual(['ref' in one, one.detail.matches, one.detail.candidates, one.retryable], [false, 1, [back], true])

  // Text that named no element, which the helper did not send for the same reason: its refusal carries the same words.
  const unseen = refusalFromHelper({
    error: 'failed', retryable: false, input_sent: false, reason: 'page_hidden', no_page: { reason: 'page_hidden', retryable: false },
    detail: "other windows cover window 7, and Ferry Desk does not build a page's accessibility tree while its window is not showing, so the field that has the keyboard cannot be read, and it may be a password field; nothing was typed. Show part of the window, or act on the page over DevTools",
  })
  assert.deepEqual([unseen.code, unseen.retryable, unseen.sent, unseen.detail?.reason, unseen.detail?.noPage], ['unavailable', false, false, 'page_hidden', { reason: 'page_hidden', retryable: false }])
  assert.match(unseen.message, /^page_hidden: other windows cover window 7, /)
  // The same for a covered window where its look for the page could not finish: a third reason, and the same call
  // would be refused again.
  const unknown = refusalFromHelper({
    error: 'failed', retryable: false, input_sent: false, reason: 'page_unknown', no_page: { reason: 'page_unknown', retryable: false },
    detail: "other windows cover window 7, and whether its page is in the accessibility tree is not known: Ferry Desk builds no page's tree while a window is not showing, and the look for a page could not see all of this window's tree (too many elements beside the page, or one that did not answer) and found none under the middle of it. So the field that has the keyboard may be out of the tree, and it may be a password field; nothing was typed. Show part of the window, or read the window and send the text to the field by its ref",
  })
  assert.deepEqual([unknown.code, unknown.retryable, unknown.sent, unknown.detail?.reason, unknown.detail?.noPage], ['unavailable', false, false, 'page_unknown', { reason: 'page_unknown', retryable: false }])
  assert.match(unknown.message, /^page_unknown: other windows cover window 7, and whether its page is in the accessibility tree is not known: /)
  // A refusal that says nothing of a page has no such field.
  assert.equal('noPage' in refusalFromHelper({ error: 'failed', detail: 'e3 (button "OK") is disabled; nothing was done', retryable: false, reason: 'disabled' }).detail!, false)
})

test('the backend reads an exact name fresh, and takes words or a role to an element only when one is best', async () => {
  const port = new MemoryHelper((op, fields) => {
    if (op !== 'ax_tree') return { method_used: 'ax' }
    if (fields.exact_name === 'close') return { text: 'e12 AXButton "close" press titlebar @12,13 14×14', refs: 1, unique_ref: 'e12', generation: 4, truncated: false, window: 11, cached: false }
    if (fields.exact_name) return { text: '', refs: 0, generation: 4, truncated: false, window: 11, cached: fields.exact_name === 'stale' }
    return { text: TABS, refs: 5, truncated: false, window: 11 }
  })
  const ax = new AxBackend(new HelperClient(port))
  assert.deepEqual(await ax.named(11, 'close', 'button'), { ref: 'e12', line: 'e12 AXButton "close" press titlebar @12,13 14×14' })
  assert.deepEqual(port.of('ax_tree').map(f => [f.window, f.exact_name, f.role, f.fresh, f.query]), [[11, 'close', 'button', true, undefined]])
  assert.match((await ax.named(11, 'Clos') as { message: string }).message, /^No element is named "Clos"\. /)
  assert.match((await ax.named(11, 'stale') as { message: string }).message, /^No unique AX target/)
  assert.equal(port.of('ax_tree').at(-1)!.role, undefined)

  assert.deepEqual(await ax.only(11, { name: 'all tabs' }), { ref: 'e20', line: 'e20 AXButton "Close all tabs" press @700,6 90×16' })
  assert.deepEqual(await ax.only(11, { name: 'Close' }), {
    message: '2 AXButton elements match "Close". Aim at one by its ref.', retryable: false,
    detail: { reason: 'target_ambiguous', matches: 2, candidates: ['e10 AXButton "Close" press @328,6 16×16 in Group "Harbour line"', 'e11 AXButton "Close" press @566,6 16×16 in Group "Island line"'] },
  })
  assert.deepEqual(await ax.only(11, { role: 'button' }), {
    message: '3 elements have role AXButton. Aim at one by its ref, or add a name.', retryable: false,
    detail: { reason: 'target_ambiguous', matches: 3, candidates: TABS.split('\n').slice(1).filter(line => !line.includes('"close"')) },
  })
  assert.equal(await ax.only(11, { name: 'Sailings' }), undefined)
  assert.deepEqual(await ax.only(11, { ref: 'e9', name: 'whatever' }), { ref: 'e9' }, 'a ref is taken as given')
  assert.equal(port.of('act').length, 0)

  // A read cut at its byte budget, or out of time, lists some of what matches. The count is a floor, and says so.
  const sailings = Array.from({ length: 3 }, (_, i) => `e${40 + i} AXButton "Book" press @700,${90 + i * 30} 60×22`)
  for (const flaw of [{ truncated: true }, { truncated: false, timed_out: true }]) {
    const cut = new AxBackend(new HelperClient(new MemoryHelper(op => op === 'ax_tree' ? { text: sailings.join('\n'), refs: 3, window: 11, ...flaw } : {})))
    assert.deepEqual(await cut.only(11, { name: 'Book' }), { message: '3 or more AXButton elements match "Book". Aim at one by its ref.', retryable: false, detail: { reason: 'target_ambiguous', matches: 3, truncated: true, candidates: sailings } }, JSON.stringify(flaw))
    assert.equal((await cut.only(11, { role: 'button' }) as { message: string }).message, '3 or more elements have role AXButton. Aim at one by its ref, or add a name.')
  }
  // No match in a read that fell short is not none. A caller with no other way to the element asks to be told
  // (`unsure`): the answer is unresolved, and only a read that ran out of time may tell the next time. Without
  // it the answer is nothing, as it was, and a whole read with no match is none either way.
  for (const [flaw, how, retryable] of [[{ truncated: true }, 'was cut short', false], [{ truncated: false, timed_out: true }, 'ran out of time', true]] as const) {
    const short = new AxBackend(new HelperClient(new MemoryHelper(op => op === 'ax_tree' ? { text: '', refs: 0, window: 11, ...flaw } : {})))
    assert.equal(await short.only(11, { name: 'Book' }), undefined, JSON.stringify(flaw))
    assert.deepEqual(await short.only(11, { name: 'Book' }, { unsure: true }), {
      message: `No unique AX target: the read ${how} and may not list every match. Read the window and narrow by role or use a ref.`,
      retryable, detail: { reason: 'target_unknown', matches: 0, truncated: true },
    }, JSON.stringify(flaw))
  }
  const whole = new AxBackend(new HelperClient(new MemoryHelper(op => op === 'ax_tree' ? { text: '', refs: 0, window: 11, truncated: false } : {})))
  assert.equal(await whole.only(11, { name: 'Book' }, { unsure: true }), undefined)
  // The read that listed them is the one that says so: whole in view and cut past it, and the other way round.
  const below = sailings.map(line => line.replace(' @', ' offscreen @'))
  for (const [cutInView, cutPast, floor] of [[false, true, true], [true, false, false]] as const) {
    const far = new MemoryHelper((op, f) => op === 'ax_tree' ? { text: f.offscreen ? below.join('\n') : '', refs: f.offscreen ? 3 : 0, window: 11, truncated: f.offscreen ? cutPast : cutInView, ...(f.offscreen ? {} : { offscreen: 5 }) } : {})
    far.hello = { ...far.hello, capabilities: { skylight_post: true, ax_offscreen: true } }
    assert.deepEqual(await new AxBackend(new HelperClient(far)).only(11, { name: 'Book' }, { offscreen: true }), {
      message: `3${floor ? ' or more' : ''} AXButton elements match "Book". Aim at one by its ref.`, retryable: false, detail: { reason: 'target_ambiguous', matches: 3, ...(floor ? { truncated: true } : {}), candidates: below, offscreen: true },
    }, JSON.stringify({ cutInView, cutPast }))
  }

  // The one it takes is the one find() puts first, in a window and in the menu bar, where the order is another.
  const bar = ['m1 AXMenuBarItem "View" press in MenuBar', 'm9 AXMenuItem "View" press in Menu "Window"', 'm2 AXMenuBarItem "View Options" press in MenuBar'].join('\n')
  const menus = new AxBackend(new HelperClient(new MemoryHelper(op => op === 'ax_tree' ? { text: bar, refs: 3, truncated: false, window: 11 } : {})))
  for (const options of [{ menubar: true }, {}]) {
    const only = await menus.only(11, { name: 'View' }, options) as { ref: string }
    assert.equal(only.ref, (await menus.find(11, { name: 'View' }, options))!.ref, JSON.stringify(options))
  }
  assert.deepEqual([(await menus.only(11, { name: 'View' }, { menubar: true }) as { ref: string }).ref, (await menus.only(11, { name: 'View' }) as { ref: string }).ref], ['m1', 'm9'])
})

test('one match of words or a role in a read that fell short is a candidate with its ref, in view as past it, and a whole read is believed', async () => {
  // `inView` is what the read of the visible part lists and `all` what a read past it lists, which is the view too.
  // `view` and `past` are what the helper says of each read: cut at a limit, out of time, or nothing for a whole one.
  const rig = (inView: string[], all: string[], view: Record<string, unknown>, past: Record<string, unknown> = {}, outside = all.length > inView.length ? 5 : 0) => {
    const port = new MemoryHelper((op, f) => {
      if (op !== 'ax_tree') return { method_used: 'ax' }
      const lines = f.offscreen ? all : inView
      return { text: lines.join('\n'), refs: lines.length, truncated: false, window: 11, ...(f.offscreen ? past : { ...(outside ? { offscreen: outside } : {}), ...view }) }
    })
    port.hello = { ...port.hello, capabilities: { skylight_post: true, ax_offscreen: true } }
    return { port, ax: new AxBackend(new HelperClient(port)) }
  }
  const reads = (port: MemoryHelper) => port.of('ax_tree').map(t => t.offscreen ?? false)
  const cutShort = { truncated: true }, outOfTime = { truncated: false, timed_out: true }
  const del = 'e12 AXButton "Delete" press @700,90 60×22', volume = 'e9 AXSlider "Volume" value="4" @20,300 200×20'

  // A walk that stopped at a limit after one Delete button: another may be in what it did not reach. Nothing is
  // the element, and the answer has the one it found, by its line and by its ref. Only a read that ran out of time
  // may be whole the next time.
  for (const [flaw, fell, retryable] of [[cutShort, 'was cut short', false], [outOfTime, 'ran out of time', true], [{ truncated: true, timed_out: true }, 'ran out of time', true]] as const) {
    const a = rig([del, volume], [del, volume], flaw)
    assert.deepEqual(await a.ax.only(11, { name: 'Delete' }, { offscreen: true }), {
      message: `One AXButton matches "Delete" in a read that ${fell}, so it is not known to be the only one: aim at it by its ref (e12) if it is the one meant, or narrow the name, add a role, or read that part of the window.`,
      retryable, detail: { reason: 'target_unknown', matches: 1, truncated: true, candidates: [del], ref: 'e12' },
    }, JSON.stringify(flaw))
    assert.deepEqual([reads(a.port), a.port.of('act').length], [[false], 0], JSON.stringify(flaw))
  }
  // The way on is said for what was asked: beside a role there is none to add, and a role alone can take a name.
  const b = rig([del, volume], [del, volume], cutShort)
  assert.deepEqual(await b.ax.only(11, { name: 'delete', role: 'AXButton' }), {
    message: 'One AXButton matches "delete" in a read that was cut short, so it is not known to be the only one: aim at it by its ref (e12) if it is the one meant, or narrow the name, or read that part of the window.',
    retryable: false, detail: { reason: 'target_unknown', matches: 1, truncated: true, candidates: [del], ref: 'e12' },
  })
  assert.deepEqual(await b.ax.only(11, { role: 'AXSlider' }), {
    message: 'One element has role AXSlider in a read that was cut short, so it is not known to be the only one: aim at it by its ref (e9) if it is the one meant, or add a name, or read that part of the window.',
    retryable: false, detail: { reason: 'target_unknown', matches: 1, truncated: true, candidates: [volume], ref: 'e9' },
  })
  // The same lines in a whole read are believed, as before, and several in a read that fell short are several.
  const whole = rig([del, volume], [del, volume], {})
  assert.deepEqual([await whole.ax.only(11, { name: 'Delete' }), await whole.ax.only(11, { role: 'AXSlider' })], [{ ref: 'e12', line: del }, { ref: 'e9', line: volume }])
  const twin = del.replace('e12', 'e13')
  assert.deepEqual((await rig([del, twin], [del, twin], cutShort).ax.only(11, { name: 'Delete' }) as { detail: Record<string, unknown> }).detail, { reason: 'target_ambiguous', matches: 2, truncated: true, candidates: [del, twin] })

  // A control of that very name in view settles where to look, and not whether its read was whole: nothing is
  // read past the view, and it is a candidate.
  const below = 'e40 AXButton "Delete" press offscreen @700,900 60×22'
  const c = rig([del], [del, below], cutShort)
  const settled = await c.ax.only(11, { name: 'Delete' }, { offscreen: true }) as { detail: Record<string, unknown> }
  assert.deepEqual([settled.detail.reason, settled.detail.ref, 'offscreen' in settled.detail, reads(c.port)], ['target_unknown', 'e12', false, [false]])

  // A whole read past the view lists the view too, so its one control of that very name is the element whatever
  // the read in view was: what only holds the words there does not stand in for it, cut short or not.
  const row = 'e7 AXButton "Delete row" press @700,120 60×22'
  for (const view of [cutShort, outOfTime, {}]) {
    const d = rig([row], [row, below], view)
    assert.deepEqual([await d.ax.only(11, { name: 'Delete' }, { offscreen: true }), reads(d.port)], [{ ref: 'e40', line: below, offscreen: true }, [false, true]], JSON.stringify(view))
  }
  // Where the second read brings nothing better, the answer in view stands as the read in view gave it: one that
  // fell short gave a candidate, and it is said of that read.
  const other = 'e41 AXButton "Delete row 2" press offscreen @700,900 60×22'
  for (const [view, past, fell, retryable] of [[cutShort, {}, 'was cut short', false], [cutShort, outOfTime, 'was cut short', false], [outOfTime, cutShort, 'ran out of time', true]] as const) {
    const e = rig([row], [row, other], view, past)
    assert.deepEqual(await e.ax.only(11, { name: 'Delete' }, { offscreen: true }), {
      message: `One AXButton matches "Delete" in a read that ${fell}, so it is not known to be the only one: aim at it by its ref (e7) if it is the one meant, or narrow the name, add a role, or read that part of the window.`,
      retryable, detail: { reason: 'target_unknown', matches: 1, truncated: true, candidates: [row], ref: 'e7' },
    }, JSON.stringify({ view, past }))
  }
  assert.deepEqual(await rig([row], [row, other], {}, cutShort).ax.only(11, { name: 'Delete' }, { offscreen: true }), { ref: 'e7', line: row }, 'a whole read in view is believed, as before')

  // The title bar's own button is looked for past the view, and that look decides, since it lists the view too.
  // Whole, the button is the element, also where the read in view fell short.
  const own = 'e3 AXButton "close" press titlebar @8,8 14×14'
  for (const view of [cutShort, outOfTime, {}]) {
    const f = rig([own], [own], view, {}, 5)
    assert.deepEqual([await f.ax.only(11, { name: 'Close' }, { offscreen: true }), reads(f.port)], [{ ref: 'e3', line: own }, [false, true]], JSON.stringify(view))
  }
  // Where the look fell short the button is a candidate, whatever the read in view was, and in the words of the
  // look: only a look that ran out of time may be whole the next time. A look that was cut before the title bar,
  // which a tree lists last, lists nothing of the name.
  for (const [view, past, fell, retryable] of [[{}, cutShort, 'was cut short', false], [{}, outOfTime, 'ran out of time', true], [cutShort, cutShort, 'was cut short', false], [outOfTime, cutShort, 'was cut short', false], [cutShort, outOfTime, 'ran out of time', true]] as const) {
    const g = rig([own], [], view, past, 5)
    assert.deepEqual(await g.ax.only(11, { name: 'Close' }, { offscreen: true }), {
      message: `One AXButton matches "Close" in a read that ${fell}, so it is not known to be the only one: aim at it by its ref (e3) if it is the one meant, or narrow the name, add a role, or read that part of the window.`,
      retryable, detail: { reason: 'target_unknown', matches: 1, truncated: true, candidates: [own], ref: 'e3' },
    }, JSON.stringify({ view, past }))
    assert.deepEqual(reads(g.port), [false, true])
  }
  // What a read past the view that was cut short brings is a candidate as it was, in the same words, whatever the
  // read in view was.
  const closeBelow = 'e9 AXButton "Close" press offscreen @780,1650 80×24'
  for (const view of [{}, cutShort]) {
    assert.deepEqual((await rig([own], [closeBelow], view, cutShort, 5).ax.only(11, { name: 'Close' }, { offscreen: true }) as { detail: Record<string, unknown> }).detail,
      { reason: 'target_unknown', matches: 1, truncated: true, candidates: [closeBelow], ref: 'e9', offscreen: true }, JSON.stringify(view))
  }

  // No match is said as it was, in the words of the read that looked last: nothing in a read in view that ran out
  // of time and nothing in a look past it that was cut at a limit.
  assert.deepEqual(await rig([], [], outOfTime, cutShort, 5).ax.only(11, { name: 'Delete' }, { offscreen: true, unsure: true }), {
    message: 'No unique AX target: the read was cut short and may not list every match. Read the window and narrow by role or use a ref.', retryable: false, detail: { reason: 'target_unknown', matches: 0, truncated: true },
  })
  // The same where the letters are only in a title bar button. A read that fell short after listing it has not shown
  // that nothing else has them: nothing, or not known for a caller that asked, and no line. A whole look names the
  // button, also where the read in view was cut before the title bar or ran out of time.
  const full = 'e5 AXButton "full screen" press titlebar @68,8 14×14'
  const named = {
    message: `No element matches "Screen". The title bar's own button "full screen" (e5) only holds those letters, and it answers to its whole label: aim at it by that label or by its ref if it is the one meant.`,
    retryable: false, detail: { reason: 'target_not_found', matches: 0, candidates: [full] },
  }
  assert.equal(await rig([full], [full], {}, cutShort, 5).ax.only(11, { name: 'Screen' }, { offscreen: true }), undefined)
  assert.equal(await rig([full], [full], cutShort).ax.only(11, { name: 'Screen' }, { offscreen: true }), undefined, 'a read in view that was cut, with nothing out of view')
  assert.deepEqual(await rig([full], [full], {}, outOfTime, 5).ax.only(11, { name: 'Screen' }, { offscreen: true, unsure: true }), {
    message: 'No unique AX target: the read ran out of time and may not list every match. Read the window and narrow by role or use a ref.', retryable: true, detail: { reason: 'target_unknown', matches: 0, truncated: true },
  })
  assert.deepEqual(await rig([], [full], cutShort, {}, 5).ax.only(11, { name: 'Screen' }, { offscreen: true }), named)
  assert.deepEqual(await rig([full], [full], outOfTime, {}, 5).ax.only(11, { name: 'Screen' }, { offscreen: true }), named)
})

// Round 4: live foreground pointer

const liveHelper = (capabilities: Record<string, unknown>) => {
  let seq = 0
  const port = new MemoryHelper((op, fields) => {
    if (op === 'stream_start') return { stream: 'S1', window: fields.window, frame: { x: 0, y: 0, width: 640, height: 400 }, width: 1280, height: 800, fps: 30 }
    if (op === 'stream_frame') return { stream: 'S1', seq: ++seq, ts_ms: seq, width: 1280, height: 800, jpeg_base64: Buffer.from([seq]).toString('base64') }
    if (op === 'pointer_step') return { took_focus: fields.left === true && seq > 0, ...(fields.left === false ? { effect: 'changed' } : {}) }
    if (op === 'act') return { method_used: fields.method }
    return {}
  })
  port.hello = { ...port.hello, capabilities }
  return port
}

test('a foreground surface on a helper with pointer_step streams every step, and a release is the act', async () => {
  const port = liveHelper({ pointer_step: true })
  const surface = await HelperVlaSurface.open(new HelperClient(port), { window: 11, lease: 'W1', foregroundLease: 'L1', method: 'foreground' })
  assert.equal(port.of('stream_start')[0]!.quality, 0.5, 'frames are JPEG quality 50, like Dexter\'s own')
  assert.deepEqual([...await surface.applyMouse(200, 100, false, false, 0)], [])
  assert.deepEqual([...await surface.applyMouse(200, 100, true, false, 0)], [])
  await surface.captureJpeg()
  assert.deepEqual([...await surface.applyMouse(400, 300, true, false, 0)], [])
  assert.deepEqual(port.of('pointer_step').map(f => [f.x, f.y, f.left, f.right, f.window, f.lease]), [[100, 50, false, false, 11, 'L1'], [100, 50, true, false, 11, 'L1'], [200, 150, true, false, 11, 'L1']])
  assert.equal(port.of('act').length, 0, 'nothing is buffered into a click or a drag')
  assert.deepEqual(surface.mouse, { x: 400, y: 300, left: true, right: false })
  assert.deepEqual([...await surface.applyMouse(400, 300, false, false, 0)], ['left'])
  assert.deepEqual([surface.lastAct?.methodUsed, surface.lastAct?.effect, surface.tookFocus, surface.lastAct?.tookFocus], ['foreground', 'changed', true, true])
  // A right button and a scroll go through the same step.
  await surface.applyMouse(400, 300, false, true, 2)
  assert.deepEqual([...await surface.applyMouse(400, 300, false, false, 0)], ['right'])
  const scrolled = port.of('pointer_step').find(f => f.scroll_dy !== undefined)!
  assert.deepEqual([scrolled.scroll_dy, scrolled.scroll_unit, scrolled.right], [-6, 'line', true], 'lines, positive down, like act scroll')

  // Frames are the newest one: the 250 ms wait for a repaint is not spent on every step of a drag.
  const reads = port.of('stream_frame')
  assert.deepEqual(reads.map(r => r.after_seq), [0], 'no after_seq: a live pointer does not wait on a repaint')
  // The pointer is lifted before the stream stops.
  await surface.close()
  const ops = port.calls.map(c => c.op)
  assert.equal(port.of('pointer_release')[0]!.lease, 'L1')
  assert.ok(ops.indexOf('pointer_release') < ops.indexOf('stream_stop'))
})

test('a live surface lifts the pointer on close even when no button was released, and a failing release cannot stop the stream ending', async () => {
  const port = liveHelper({ pointer_step: true })
  const failing = new MemoryHelper((op, fields) => { if (op === 'pointer_release') throw new ScreenRefusal('unavailable', 'gone'); return port.hello && (op === 'stream_start' ? { stream: 'S1', window: fields.window, frame: { x: 0, y: 0, width: 640, height: 400 }, width: 1280, height: 800, fps: 30 } : {}) })
  failing.hello = port.hello
  const surface = await HelperVlaSurface.open(new HelperClient(failing), { window: 11, lease: 'W9', foregroundLease: 'L9', method: 'foreground' })
  await surface.close()
  assert.deepEqual(failing.calls.map(c => c.op).filter(o => o.startsWith('pointer') || o === 'stream_stop'), ['pointer_release', 'stream_stop'])
})

test('without pointer_step, in the background or with no lease, the buffered click and the needs_foreground drag refusal stay', async () => {
  const old = liveHelper({ skylight_post: true })
  const fg = await HelperVlaSurface.open(new HelperClient(old), { window: 11, lease: 'L1', method: 'foreground' })
  await fg.captureJpeg()
  await fg.applyMouse(10, 10, true, false, 0)
  assert.equal(old.of('pointer_step').length, 0)
  await fg.applyMouse(10, 10, false, false, 0)
  assert.equal(old.of('act')[0]!.act, 'click')
  await fg.captureJpeg()
  assert.equal(old.of('stream_frame')[1]!.after_seq, 1, 'the repaint wait after an act is kept')
  await fg.close()
  assert.equal(old.of('pointer_release').length, 0, 'nothing live to lift')

  const capable = liveHelper({ pointer_step: true })
  const bg = await HelperVlaSurface.open(new HelperClient(capable), { window: 11, lease: 'L1', method: 'event' })
  await bg.applyMouse(100, 100, true, false, 0)
  await assert.rejects(bg.applyMouse(800, 600, false, false, 0), (e: unknown) => e instanceof ScreenRefusal && e.code === 'needs_foreground')
  assert.equal(capable.of('pointer_step').length, 0, 'a background surface never takes the real pointer')
  const noLease = await HelperVlaSurface.open(new HelperClient(capable), { window: 11, method: 'foreground' })
  await noLease.applyMouse(10, 10, true, false, 0)
  assert.equal(capable.of('pointer_step').length, 0)
  // A window lease alone is not enough: the helper keys a live pointer by the foreground lease and refuses any other.
  const windowLeaseOnly = await HelperVlaSurface.open(new HelperClient(capable), { window: 11, lease: 'W1', method: 'foreground' })
  await windowLeaseOnly.applyMouse(10, 10, true, false, 0)
  assert.equal(capable.of('pointer_step').length, 0)

  // The option decides when the hello does not say, and can switch it off.
  const forced = await HelperVlaSurface.open(new HelperClient(old), { window: 11, lease: 'W1', foregroundLease: 'L1', method: 'foreground', livePointer: true })
  await forced.applyMouse(10, 10, true, false, 0)
  assert.deepEqual(old.of('pointer_step').map(f => f.lease), ['L1'])
  const off = await HelperVlaSurface.open(new HelperClient(capable), { window: 11, lease: 'W1', foregroundLease: 'L1', method: 'foreground', livePointer: false })
  await off.applyMouse(10, 10, true, false, 0)
  assert.equal(capable.of('pointer_step').length, 0)
})

test('a stream maps ROI pixels to window points on either display, using the confirmed clipped region', async () => {
  const requested = { x: 240, y: 100, width: 800, height: 240 }
  const roi = { ...requested, width: 640 }
  for (const origin of [{ x: -2050, y: 75 }, { x: 423, y: -200 }]) {
    const port = new MemoryHelper(op => {
      if (op === 'stream_start') return { stream: 'S', frame: { ...origin, width: 880, height: 600 }, roi, width: 1280, height: 480 }
      if (op === 'stream_frame') return { seq: 78, source_seq: 21, frame_age_ms: 51.3, jpeg_base64: 'AQ==' }
      return {}
    })
    const surface = await HelperVlaSurface.open(new HelperClient(port), {
      window: 11, method: 'foreground', foregroundLease: 'fg', livePointer: true, roi: requested,
    })
    assert.deepEqual(port.of('stream_start')[0]!.roi, requested)
    assert.deepEqual(surface.view.requestedRoi, requested)
    assert.deepEqual(surface.view.effectiveRoi, roi)
    for (const [x, y, px, py] of [[0, 0, 240, 100], [640.5, 100.5, 560.25, 150.25], [-4, 500, 240, 339.5], [1280, -5, 879.5, 100]]) {
      await surface.applyMouse(x, y, false, false, 0)
      await surface.captureJpeg()
      assert.deepEqual(port.of('stream_frame').at(-1)!.cursor, { x: px, y: py })
      const step = port.of('pointer_step').at(-1)!
      assert.deepEqual([step.x, step.y], [px, py])
      assert.deepEqual(surface.lastFrame, { sourceSeq: 21, frameAgeMs: 51.3 })
    }
    await surface.close()
  }
})

test('a helper that ignores roi is stopped before the whole window can be sent', async () => {
  const port = streamingHelper(() => ({}))
  await assert.rejects(HelperVlaSurface.open(new HelperClient(port), {
    window: 11, roi: { x: 100, y: 100, width: 100, height: 100 },
  }), (e: unknown) => (e as ScreenRefusal).detail?.reason === 'roi_unsupported')
  assert.deepEqual(port.calls.map(c => c.op), ['stream_start', 'stream_stop'])
})

test('model crop and ROI compose in both directions, with source accounting across cursor-only observations', async () => {
  const crop = { x: 40, y: 20, w: 1200, h: 560 }
  const roi = { x: 2667, y: 415, width: 320, height: 160 }
  const port = new MemoryHelper(op => {
    if (op === 'stream_start') return { stream: 'R', frame: { x: -3080, y: 100, width: 3008, height: 1662 }, width: 1280, height: 640, roi }
    if (op === 'stream_frame') {
      const seq: number = port.of('stream_frame').length
      return { seq, source_seq: [3, 15, 15, 19][seq - 1], frame_age_ms: seq * 10, jpeg_base64: 'AQ==' }
    }
    return {}
  })
  const surface = await HelperVlaSurface.open(new HelperClient(port), {
    window: 11, method: 'foreground', foregroundLease: 'fg', livePointer: true, roi,
  })
  const { model, vla } = pointerModel([[-1, 2, 0, 0, 0], [0.5, 0.75, 1, 0, 0], [0.4, 0.4, 0, 0, 0]], crop)
  const result = await vla.run(surface, 'Click', { trace: true })
  assert.deepEqual(result.view, {
    windowFrame: { x: -3080, y: 100, width: 3008, height: 1662 }, requestedRoi: roi, effectiveRoi: roi,
    fullStreamSize: { width: 1280, height: 707 }, fullStreamSizeEstimated: true,
    surfaceSize: { width: 1280, height: 640 }, capture: crop, streamSize: { width: 1200, height: 560 }, jpegSize: { width: 1200, height: 560 },
    contentInJpeg: { x: 0, y: 0, width: 1200, height: 560 }, padded: false, endJpeg: { x: 600, y: 420 },
    magnification: 3008 / 320,
  })
  assert.deepEqual(result.endJpeg, result.view.endJpeg)
  assert.deepEqual(result.end, { x: 640, y: 440 })
  assert.equal(result.releasedByCleanup, undefined)
  assert.deepEqual(result.endWindow, { x: 2827, y: 525 })
  assert.deepEqual(port.of('pointer_step').map(step => [step.x, step.y, step.left]), [
    [2677, 559.75, false], [2827, 525, true], [2827, 525, false],
  ])
  assert.deepEqual(port.of('stream_frame').at(-1)!.cursor, { x: 2827, y: 525 })
  assert.deepEqual(port.of('stream_frame').at(-1)!.crop, crop)
  assert.deepEqual(model.observations.map(o => o.state.slice(0, 2)), [[0.5, 300 / 560], [0, 559 / 560], [0.5, 0.75]])
  const t = result.telemetry
  assert.deepEqual([t.observationsSent, t.distinctSourceFrames, t.reusedFrames, t.untrackedFrames], [3, 2, 1, 0])
  assert.deepEqual(result.trace?.map(o => [o.sourceSeq, o.frameAgeMs]), [[15, 20], [15, 30], [19, 40]])
  assert.equal(result.partialDelivery, undefined)
  await surface.close()
})

test('drag timeout releases live input and reports window displacement, while buffered gestures are discarded', async () => {
  const roi = { x: 120, y: 50, width: 400, height: 200 }
  for (const [livePointer, held] of [[true, true], [true, false], [false, false]]) {
    const port = new MemoryHelper(op => {
      if (op === 'pointer_release') return { released: true, left: held, right: false }
      if (op === 'stream_start') return { stream: 'R', frame: { x: -1500, y: -100, width: 900, height: 600 }, width: 800, height: 400, roi }
      if (op === 'stream_frame') return { seq: 5, jpeg_base64: 'AQ==' }
      return {}
    })
    const surface = await HelperVlaSurface.open(new HelperClient(port), {
      window: 11, method: 'foreground', foregroundLease: 'fg', livePointer, roi,
    })
    // Both axes of the 800x400 stream are expressed as fractions of an 800x608 JPEG.
    const { connect } = pointerModel([[0.25, 300 / 608, 1, 0, 0], [0.75, 100 / 608, 1, 0, 0], [0.75, 100 / 608, 1, 0, 0]])
    let now = 0
    const vla = new VlaBackend({
      endpoints: ['ws://test/ws'], connect, now: () => now,
      sleep: async ms => { now += ms; await new Promise<void>(resolve => setImmediate(resolve)) },
    })
    const result = await vla.run(surface, 'Drag', { timeoutMs: 4 })
    assert.deepEqual([result.ok, result.outcome, surface.mouse.left], [false, 'timeout', false])
    assert.equal(result.releasedByCleanup, held || undefined)
    assert.deepEqual(port.of('act'), [])
    assert.deepEqual([result.telemetry.distinctSourceFrames, result.telemetry.reusedFrames], [1, 3], 'legacy seq is still source identity')
    if (livePointer) {
      assert.deepEqual(port.of('pointer_release'), [{ lease: 'fg' }])
      assert.equal(result.partialDelivery, true)
      assert.deepEqual(result.dragStart, { x: 220, y: 200 })
      assert.deepEqual(result.dragEnd, { x: 420, y: 100 })
      assert.deepEqual(result.displacement, { dx: 200, dy: -100 })
    } else {
      assert.deepEqual(port.of('pointer_step'), [])
      assert.equal(result.partialDelivery, undefined)
    }
    await surface.close()
  }
})

test('a refused live button-up still requests release and reports the last confirmed window point', async () => {
  const port = new MemoryHelper((op, fields) => {
    if (op === 'stream_start') return { stream: 'S', frame: { x: -1000, y: 30, width: 640, height: 400 }, width: 1280, height: 800 }
    if (op === 'stream_frame') return { seq: 3, jpeg_base64: 'AQ==' }
    if (op === 'pointer_step' && !fields.left) throw new ScreenRefusal('user_active', 'Person took over')
    return {}
  })
  const surface = await HelperVlaSurface.open(new HelperClient(port), {
    window: 11, method: 'foreground', foregroundLease: 'fg', livePointer: true,
  })
  const { vla } = pointerModel([[0.25, 0.25, 1, 0, 0], [0.75, 0.5, 1, 0, 0], [0.9, 0.5, 0, 0, 0]])
  await assert.rejects(vla.run(surface, 'Drag'), (e: ScreenRefusal) => {
    assert.deepEqual([e.code, e.retryable, e.detail?.partialDelivery], ['user_active', false, true])
    assert.equal(e.detail?.releasedByCleanup, true)
    assert.deepEqual(e.detail?.dragEnd, { x: 480, y: 200 })
    assert.deepEqual(e.detail?.displacement, { dx: 320, dy: 100 })
    return true
  })
  assert.deepEqual(port.of('pointer_release'), [{ lease: 'fg' }])
  assert.equal(surface.mouse.left, false)
  await surface.close()
})

test('VLA records the requested and effective region, actual JPEG and native full-window scale', async () => {
  const frame = { x: -2090, y: 70, width: 1058, height: 800 }
  const fullStreamSize = { width: 1058, height: 800 } // native 1x display, below the 1280 cap
  const wide = { x: 90, y: 492, width: 410, height: 145 }
  const tall = { x: 600, y: 120, width: 40, height: 400 }
  const ordinary = { x: 403, y: 0, width: 465, height: 255 }
  for (const [requested, effective, width, height, w, h] of [
    [wide, wide, 1280, 453, 1280, 512],
    [{ ...wide, y: 0 }, { ...wide, y: 0 }, 1280, 453, 1280, 512],
    [{ ...wide, y: 740 }, { ...wide, y: 740, height: 60 }, 1280, 187, 1280, 512],
    [tall, tall, 128, 1280, 800, 1280],
    [{ ...tall, x: -5 }, { ...tall, x: 0, width: 35 }, 112, 1280, 800, 1280],
    [{ ...tall, x: 1040 }, { ...tall, x: 1040, width: 18 }, 58, 1280, 800, 1280],
    [ordinary, ordinary, 1280, 702, 1280, 702],
    [undefined, undefined, 1058, 800, 1058, 800],
  ] as const) {
    const port = new MemoryHelper((op, fields) => {
      if (op === 'window_info') return { window: { window: 11, frame } }
      if (op === 'stream_start') {
        assert.deepEqual(fields.roi, effective)
        return { stream: 'R', frame, roi: fields.roi, width, height, full_stream_size: fullStreamSize }
      }
      if (op === 'stream_frame') return { seq: 1, width: fields.crop?.w ?? width, height: fields.crop?.h ?? height, jpeg_base64: 'AQ==' }
      return {}
    })
    port.hello.capabilities = { window_info: true, pointer_step: true }
    const helper = new HelperClient(port)
    helper.hello = async () => assert.fail('open should use the connected port hello')
    const surface = await HelperVlaSurface.open(helper, {
      window: 11, method: 'foreground', foregroundLease: 'fg', roi: requested,
    })
    const u = width * 0.25 / w, v = height * 0.75 / h
    const { model, vla } = pointerModel([[u, v, 1, 0, 0], [u, v, 0, 0, 0]])
    const run = await vla.run(surface, 'Click', { timeoutMs: 500 })
    const rect = effective ?? { ...frame, x: 0, y: 0 }
    const jpegSize = { width: w, height: h }
    const capture = { x: 0, y: 0, w, h }
    assert.deepEqual(model.views, [capture])
    assert.deepEqual(run.view, {
      windowFrame: frame, requestedRoi: requested ?? null, effectiveRoi: rect, streamSize: jpegSize, jpegSize, fullStreamSize,
      magnification: Math.max(width, height) / Math.max(rect.width, rect.height),
      surfaceSize: { width, height }, capture, contentInJpeg: { x: 0, y: 0, width, height },
      padded: width !== w || height !== h, endJpeg: { x: u * w, y: v * h },
    })
    const expected = run.endWindow!
    assert.ok(Math.abs(expected.x - (rect.x + rect.width * 0.25)) < 1e-9)
    assert.ok(Math.abs(expected.y - (rect.y + rect.height * 0.75)) < 1e-9)
    assert.deepEqual(port.of('stream_frame').at(-1)!.cursor, expected)
    assert.deepEqual(port.of('pointer_step').map(({ x, y }) => ({ x, y })), [expected, expected])
    const state = model.observations.at(-1)!.state
    assert.ok(Math.abs(state[0] - u) < 1e-9 && Math.abs(state[1] - v) < 1e-9)
    await surface.close()
  }
})

const toolbar = { x: 442, y: 0, width: 618, height: 118 }

async function toolbarSurface(livePointer: boolean) {
  const frame = { x: -1800, y: 80, width: 1280, height: 800 }
  const port = new MemoryHelper((op, fields) => {
    if (op === 'window_info') return { window: { frame } }
    if (op === 'stream_start') return { stream: 'R', frame, roi: fields.roi, width: 1280, height: 244 }
    if (op === 'stream_frame') return { seq: 1, width: fields.crop.w, height: fields.crop.h, jpeg_base64: 'AQ==' }
    return {}
  })
  port.hello.capabilities = { window_info: true, pointer_step: true }
  const surface = await HelperVlaSurface.open(new HelperClient(port), {
    window: 11, method: 'foreground', foregroundLease: 'fg', roi: toolbar, livePointer,
  })
  assert.deepEqual(port.of('stream_start')[0]!.roi, toolbar)
  return { port, surface }
}

test('toolbar padding never becomes a left or right press, even on re-entry while held', async () => {
  for (const live of [true, false]) {
    const { port, surface } = await toolbarSurface(live)
    const { connect } = pointerModel([
      [0.25, 0.75, 1, 0, 0], [0.25, 0.125, 1, 0, 0], [0.25, 0.125, 0, 0, 0],
      [0.5, 244 / 512, 0, 1, 0], [0.5, 0.125, 0, 1, 0], [0.5, 0.125, 0, 0, 0],
    ])
    let now = 0
    const vla = new VlaBackend({ endpoints: ['ws://test/ws'], connect, now: () => now,
      sleep: async ms => { now += ms; await new Promise<void>(resolve => setImmediate(resolve)) } })
    const run = await vla.run(surface, 'Click', { timeoutMs: 10, trace: true })
    assert.deepEqual([run.outcome, run.suppressedOutOfRoiPresses, run.partialDelivery, run.releasedByCleanup],
      ['timeout', 2, undefined, undefined])
    assert.deepEqual(run.view.effectiveRoi, toolbar)
    assert.deepEqual(run.view.contentInJpeg, { x: 0, y: 0, width: 1280, height: 244 })
    assert.equal(run.view.padded, true)
    assert.deepEqual(port.of('stream_frame')[0]!.crop, { x: 0, y: 0, w: 1280, h: 512 })
    assert.deepEqual(port.of('act'), [])
    assert.ok(run.trace!.every(({ pointer }) => !pointer.left && !pointer.right && pointer.y < 118))
    assert.ok(port.of('pointer_step').every(p => !p.left && !p.right && p.y < 118))
    await surface.close()
  }
})

test('direct helper input blocks outside downs on every side and confines drag moves and releases', async () => {
  for (const live of [true, false]) {
    const { port, surface } = await toolbarSurface(live)
    for (const [x, y] of [[0, -1], [-1, 0], [1280, 0], [0, 244]]) {
      await surface.applyMouse(x, y, true, true, 0)
      await surface.applyMouse(0, 0, true, true, 0)
      assert.equal((await surface.applyMouse(0, 0, false, false, 0)).size, 0)
    }
    assert.deepEqual(port.of('act'), [])
    assert.ok(port.of('pointer_step').every(p => !p.left && !p.right))
    await surface.applyMouse(0, 0, true, false, 0)
    await surface.applyMouse(1400, 400, true, true, 0)
    assert.deepEqual([...await surface.applyMouse(1400, 400, false, false, 0)], ['left'])
    const end = { x: 442 + 1279 * 618 / 1280, y: 243 * 118 / 244 }
    if (live) {
      assert.deepEqual(port.of('pointer_step').slice(-3).map(p => [p.x, p.y, p.left, p.right]),
        [[442, 0, true, false], [end.x, end.y, true, false], [end.x, end.y, false, false]])
    } else {
      assert.deepEqual(port.of('act').map(a => [a.act, a.target.point, a.path.map((p: any) => p.point)]),
        [['drag', { x: 442, y: 0 }, [end, end]]])
    }
    await surface.close()
  }
})

test('a center crop of a padded toolbar keeps the horizontal offset and blocks the bottom margin', async () => {
  const { port, surface } = await toolbarSurface(false)
  const crop = { x: 152, y: 0, w: 976, h: 512 }
  const { vla } = pointerModel([
    [0.5, 0.75, 0, 1, 0], [0.5, 0.75, 0, 0, 0],
    [0.5, 122 / 512, 0, 1, 0], [0.5, 122 / 512, 0, 0, 0],
  ], crop)
  const run = await vla.run(surface, 'Right click', { timeoutMs: 500 })
  assert.equal(run.suppressedOutOfRoiPresses, 1)
  assert.equal(run.outcome, 'released:right')
  assert.deepEqual(run.view.contentInJpeg, { x: 0, y: 0, width: 976, height: 244 })
  assert.equal(run.view.padded, true)
  assert.equal(run.view.magnification, 1280 / 618)
  assert.deepEqual(run.endJpeg, { x: 488, y: 122 })
  assert.deepEqual(run.end, { x: 640, y: 122 })
  assert.deepEqual(run.endWindow, { x: 751, y: 59 })
  assert.deepEqual(port.of('act').map(a => [a.act, a.button, a.target.point]), [['click', 'right', run.endWindow]])
  await surface.close()
})

test('an unusual grid gets another padded offer with the same source after view_refused', async () => {
  const { port, surface } = await toolbarSurface(true)
  const { model, vla } = pointerModel([[0.25, 0.125, 1, 0, 0], [0.25, 0.125, 0, 0, 0]], undefined, 640)
  const run = await vla.run(surface, 'Click', { timeoutMs: 500 })
  assert.deepEqual(model.views.map(v => v.h), [512, 960])
  assert.deepEqual(run.view.effectiveRoi, toolbar)
  assert.deepEqual(run.view.jpegSize, { width: 1280, height: 960 })
  assert.deepEqual(run.endWindow, { x: 442 + 618 / 4, y: 120 * 118 / 244 })
  assert.equal(port.of('stream_start').length, 1)
  await surface.close()
})

test('an offset JPEG maps the exact final pixel through the surface to window points', async () => {
  const frame = { x: -3080, y: 70, width: 3008, height: 2221 }
  const crop = { x: 9, y: 0, w: 1261, h: 945 }
  const port = new MemoryHelper(op => {
    if (op === 'stream_start') return { stream: 'R', frame, width: 1280, height: 945 }
    if (op === 'stream_frame') return { seq: 1, width: crop.w, height: crop.h, jpeg_base64: 'AQ==' }
    return {}
  })
  const surface = await HelperVlaSurface.open(new HelperClient(port), { window: 11 })
  const { vla } = pointerModel([[1216.349 / 1261, 582.449 / 945, 1, 0, 0], [0, 0, 0, 0, 0]], crop)
  const run = await vla.run(surface, 'Click')
  assert.deepEqual(run.view.contentInJpeg, { x: 0, y: 0, width: 1261, height: 945 })
  assert.equal(run.view.padded, false)
  assert.deepEqual(run.endJpeg, { x: run.end.x - 9, y: run.end.y })
  assert.deepEqual(run.view.endJpeg, run.endJpeg)
  const point = port.of('act')[0]!.target.point
  assert.deepEqual(run.endWindow, point)
  assert.ok(Math.abs(point.x - (run.endJpeg.x + crop.x) * frame.width / 1280) < 0.1)
  assert.ok(Math.abs(point.y - run.endJpeg.y * frame.height / 945) < 0.1)
  await surface.close()
})

test('a helper that widens the toolbar is stopped before sending a single frame', async () => {
  const port = new MemoryHelper(op => op === 'stream_start' ? {
    stream: 'R', frame: { width: 1280, height: 800 }, roi: { ...toolbar, height: 329.6 }, width: 1280, height: 683,
  } : {})
  await assert.rejects(HelperVlaSurface.open(new HelperClient(port), { window: 11, roi: toolbar }),
    (e: ScreenRefusal) => e.detail?.reason === 'roi_unsupported')
  assert.deepEqual(port.calls.map(c => c.op), ['stream_start', 'stream_stop'])
})

test('foreground no_progress and timeout preserve a take and real lease handback, or explicitly report no take', async () => {
  const caller = { id: 'agent-a', name: 'Agent A', colour: '#e55' }
  for (const stalled of [true, false]) for (const restored of [true, false, undefined]) {
    const port: MemoryHelper = new MemoryHelper(op => {
      if (op === 'windows') return { windows: [mail] }
      if (op === 'stream_start') return { stream: 'S', frame: mail.frame, width: 800, height: 600 }
      if (op === 'stream_frame') return { seq: 1, jpeg_base64: 'AQ==' }
      if (op === 'pointer_step') return { took_focus: restored !== undefined && port.of(op).length === 1 }
      if (op === 'lease_clear') return { focus_restored: restored }
      return {}
    })
    port.hello.capabilities = { pointer_step: true, foreground_restore: true }
    const { connect } = pointerModel([[0.5, 0.5, 0, 0, 0]])
    let now = 0
    const vla = new VlaBackend({ endpoints: ['ws://test/ws'], connect, now: () => now,
      sleep: async ms => { now += ms; await new Promise<void>(resolve => setImmediate(resolve)) } })
    const session = new DesktopSession({ registry: new CapabilityRegistry({ helper: port, vla }), userActive: () => false })
    try {
      const [run] = await session.vla(caller, { window: 11, instruction: 'Click', foreground: true, timeoutMs: 20,
        noProgress: stalled ? { windowMs: 2, minCalls: 2 } : false })
      assert.deepEqual([run.outcome, run.tookFocus, run.focusRestored], [stalled ? 'no_progress' : 'timeout', restored !== undefined, restored ?? null])
      assert.equal(port.of('lease_clear').length, 1)
    } finally { await session.close() }
  }
})

test('a missing live press reply stops routing and preserves the first take and failed restoration', async () => {
  const caller = { id: 'agent-a', name: 'Agent A', colour: '#e55' }
  const port = new MemoryHelper((op, fields) => {
    if (op === 'windows') return { windows: [mail] }
    if (op === 'stream_start') return { stream: 'S', frame: mail.frame, width: 800, height: 600 }
    if (op === 'stream_frame') return { seq: 1, jpeg_base64: 'AQ==' }
    if (op === 'pointer_step') {
      if (fields.left) throw new ScreenRefusal('timeout', 'Lost press reply', { retryable: true })
      return { took_focus: true }
    }
    if (op === 'lease_clear') return { focus_restored: false }
    return {}
  })
  port.hello.capabilities = { pointer_step: true, foreground_restore: true }
  const { vla } = pointerModel([[0.5, 0.5, 0, 0, 0], [0.25, 0.75, 1, 0, 0]])
  const session = new DesktopSession({ registry: new CapabilityRegistry({ helper: port, vla }), userActive: () => false })
  try {
    const routed = await session.intent(caller, { window: 11, verb: 'drag', from: { point: { x: 200, y: 450 } },
      to: { point: { x: 600, y: 100 } }, hint: 'Drag card' })
    assert.deepEqual([routed.ok, routed.triedBackends, routed.error?.retryable], [false, ['vla+foreground'], false])
    const detail = routed.error!.detail!
    assert.deepEqual([detail.partialDelivery, detail.tookFocus, detail.focusRestored], [true, true, false])
    assert.deepEqual([detail.dragStart, detail.dragEnd, detail.displacement], [{ x: 200, y: 450 }, { x: 200, y: 450 }, { dx: 0, dy: 0 }])
    assert.equal(port.of('act').length, 0)
    assert.ok(port.of('pointer_release').length)
    await assert.rejects(session.vla(caller, { window: 11, instruction: 'Drag', foreground: true }), (e: ScreenRefusal) => {
      assert.deepEqual([e.code, e.detail?.partialDelivery, e.detail?.tookFocus, e.detail?.focusRestored], ['timeout', true, true, false])
      return true
    })
  } finally { await session.close() }
})

test('foreground stream refusal, missing first reply and a later error preserve distinct focus evidence', async () => {
  for (const failure of ['open', 'first', 'later']) {
    let steps = 0
    const port = new MemoryHelper(op => {
      if (op === 'stream_start') {
        if (failure === 'open') throw new ScreenRefusal('no_grant', 'Screen recording denied')
        return { stream: 'S', frame: mail.frame, width: 800, height: 600 }
      }
      if (op === 'stream_frame') return { seq: 1, jpeg_base64: 'AQ==' }
      if (op === 'pointer_step') {
        if (++steps === 1 && failure === 'later') return { took_focus: true, focus_restored: false }
        throw new ScreenRefusal('timeout', 'Missing reply')
      }
      return {}
    })
    const { vla } = pointerModel([[0.5, 0.5, 0, 0, 0], [0.25, 0.25, 0, 0, 0]])
    await assert.rejects(async () => {
      const surface = await HelperVlaSurface.open(new HelperClient(port), {
        window: 11, method: 'foreground', foregroundLease: 'fg', livePointer: true,
      })
      try { await vla.run(surface, 'Click') } finally { await surface.close() }
    }, (error: ScreenRefusal) => {
      assert.equal(error.code, failure === 'open' ? 'no_grant' : 'timeout')
      assert.deepEqual([error.detail?.tookFocus, error.detail?.focusRestored],
        failure === 'open' ? [false, null] : failure === 'first' ? [null, null] : [true, false])
      assert.equal(error.detail?.partialDelivery, undefined)
      return true
    })
  }
})

test('grid fitting cannot bring an off-window region into view or certify mismatched JPEG sizes', async () => {
  const port = new MemoryHelper(op => {
    if (op === 'window_info') return { window: mail }
    if (op === 'stream_start') return { stream: 'S', frame: mail.frame, width: 800, height: 600 }
    if (op === 'stream_frame') return { seq: 1, width: 800, height: 601, jpeg_base64: 'AQ==' }
    return {}
  })
  port.hello.capabilities = { window_info: true }
  const helper = new HelperClient(port)
  await assert.rejects(HelperVlaSurface.open(helper, {
    window: 11, roi: { x: 0, y: 605, width: 600, height: 10 },
  }), refusal('bad_request'))
  assert.deepEqual(port.of('stream_start'), [])
  const surface = await HelperVlaSurface.open(helper, { window: 11 })
  await assert.rejects(surface.captureJpeg(), (e: ScreenRefusal) => e.detail?.reason === 'stream_size_mismatch')
  await surface.close()
})

test('oversized clipboard write stays off the socket and a subsequent request succeeds', async () => {
  const seen: string[] = []
  const helper = await socketHelper(message => {
    seen.push(message.op)
    return { ok: true, restoration: 'notRequested' }
  })
  const port = new SocketHelperPort({ path: helper.path })
  try {
    // JSON escaping and multibyte UTF-8 both count against the native line budget.
    await assert.rejects(port.request('clipboard', { action: 'write', text: 'é\n'.repeat(1024 * 1024) }),
      e => e instanceof ScreenRefusal && e.code === 'bad_request' && e.detail?.clipboardCode === 'tooLarge')
    assert.equal((await port.request('clipboard', { action: 'read' })).restoration, 'notRequested')
    assert.deepEqual(seen, ['hello', 'clipboard'])
  } finally {
    port.close()
    await helper.close()
  }
})

test('refusalFromHelper propagates expected and isExpectedRefusal classifies contract refusals', () => {
  const fromWireExpected = refusalFromHelper({ error: 'user_active', detail: 'The user is using this window', expected: true })
  assert.equal(fromWireExpected.expected, true)
  assert.equal(fromWireExpected.toJSON().expected, true)
  assert.equal(isExpectedRefusal(fromWireExpected), true)

  const fromWireUnexpected = refusalFromHelper({ error: 'failed', detail: 'open failed (AXError -25205)' })
  assert.equal(fromWireUnexpected.expected, undefined)
  assert.equal('expected' in fromWireUnexpected.toJSON(), false)
  assert.equal(isExpectedRefusal(fromWireUnexpected), false)

  const disabled = refusalFromHelper({ error: 'failed', detail: 'e101 (button "Upload") is disabled', reason: 'disabled', expected: true })
  assert.equal(disabled.expected, true)
  assert.equal(isExpectedRefusal(disabled), true)

  const coreGuard = new ScreenRefusal('unavailable', 'disabled target', { detail: { reason: 'disabled' } })
  assert.equal(isExpectedRefusal(coreGuard), true)

  const coreUnexpected = new ScreenRefusal('needs_foreground', 'takes front', { detail: { reason: 'takes_front' } })
  assert.equal(isExpectedRefusal(coreUnexpected), false)

  const explicitFalse = new ScreenRefusal('user_active', 'override', { expected: false })
  assert.equal(isExpectedRefusal(explicitFalse), false)
  assert.equal(explicitFalse.toJSON().expected, false)
})
