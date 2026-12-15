import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AxBackend, CapabilityRegistry, HelperClient, refusalFromHelper } from '../src/capabilities/index.ts'
import type { HelperEvent, HelperPort, HelperReply, HelperState } from '../src/capabilities/index.ts'
import { PolicyEngine } from '../src/policy/index.ts'
import { DesktopSession } from '../src/router/index.ts'
import { ScreenRefusal } from '../src/types.ts'
import type { Caller } from '../src/types.ts'
import { describeMenuItem, readMenuBar } from './menu-bar.ts'

// A menu of the menu bar that a menu path opened, and who closes it. The helper keeps a record of such a menu and
// closes it itself at a stop, at the person's own input, when the lease ends and when the screen locks. The walk
// asks the helper to let go (`menu_release`) where it used to send a cancel as an act, and its answer says what
// the helper had done by then. The helper speaks of the menus on its record. Whether the menu under the menu bar
// item is shut is read by the walk itself after that, and `closed` is said only of a menu that read shut.

type Cause = 'stopped' | 'user_input' | 'lease_ended' | 'locked'
/** What the helper refuses an act with after each cause, in its own words. */
const REFUSED: Record<Cause, HelperReply> = {
  stopped: { ok: false, error: 'stopped', detail: 'Screen control is stopped. The user can re-arm it', retryable: true, input_sent: false },
  user_input: { ok: false, error: 'user_active', detail: 'The user is using this window. Try again after 5 seconds without user input', retryable: true, input_sent: false },
  lease_ended: { ok: false, error: 'not_leased', detail: 'window 11 is not leased to this caller', retryable: true, input_sent: false },
  locked: { ok: false, error: 'locked', detail: 'the screen is locked or asleep', retryable: true, input_sent: false },
}
/** What it refuses a read with while the screen is locked. A read is no act, so it says nothing of input. */
const LOCKED_READ: HelperReply = { ok: false, error: 'locked', detail: 'the screen is locked or asleep' }
const WINDOW = { window: 11, pid: 1, bundle: 'com.example.timetable', app: 'Timetable', title: 'Sailings', frame: { x: 0, y: 0, width: 800, height: 600 }, onscreen: true }
/** The window the person is in: it is in front, and the timetable is behind it. */
const NOTES = { window: 12, pid: 2, bundle: 'com.example.notes', app: 'Notes', title: 'Harbour notes', frame: { x: 100, y: 100, width: 600, height: 400 }, onscreen: true, front: true }
const caller: Caller = { id: 'agent-a', name: 'Agent A', colour: '#e55' }

/** A line of the helper's record: the lease a press went out under, and the item whose menu it brought up outermost. */
interface Written { lease: string; item: string; seen: boolean; live: boolean; cause?: Cause; kind?: string }

/**
 * A helper that is not there, with the part of the real one this is about. Its menu bar starts as an app's does,
 * with the Apple menu and the app's own menu, and File stands after them. File > Open Recent lists nothing until
 * it has been open, and File > Duplicate reads disabled until File has been open. A press on an item with a menu
 * under it opens that menu, and the menu the item stands in as well where that one is shut. Before the press goes
 * out the helper writes down the outermost item whose menu the press brings up, under the lease of the press
 * (open). At a cause the helper writes the cause on what is on its record, closes it where the app answers, and
 * refuses acts from then on. Closing is a cancel on the menu under the item that was written down, and whether it
 * closed is read from that menu. `menu_release` is answered as the real helper answers it: nothing on the record
 * for the lease, or what became of its menus, told once for a menu that is closed. A read is refused while the
 * screen is locked, as the real helper refuses it.
 */
class MenuHelper implements HelperPort {
  calls: { op: string; fields: Record<string, any> }[] = []
  /** The refs of the menus that are up: an open menu has a size, and a closed one has none. */
  up = new Set<string>()
  /** The record. */
  record: Written[] = []
  /** Every line that was written, as the lease and the item. */
  wrote: [string, string][] = []
  /** Whether hello says `menu_release`. A helper from before it keeps no record and closes nothing itself. */
  releases = true
  /** The app does not answer a cancel: its menu stays up, whoever sends it. */
  deaf = false
  /**
   * Whether a cancel on a submenu's menu takes the menus above it along. An app decides that, so what holds under
   * one answer is held under the other as well. A cancel on a menu always takes the menus under it.
   */
  cancelTakesTheChain = false
  /** The refs whose read is not answered in time. */
  silent = new Set<string>()
  /** The menus that do not say where they are, open or closed. */
  sizeless = new Set<string>()
  /** Why the helper refuses every act now. What it asks first is what it says: the lock, the stop, the lease, the person's input. */
  refusals = new Set<Cause>()
  armed = true
  /** Called after each act that was let through: a test brings a cause about from here. */
  after: (fields: Record<string, any>) => void = () => {}
  /** What `menu_release` does in place of answering, for a helper that does not answer it. */
  failing: ScreenRefusal | undefined
  private filled = false
  private decided = false
  private listeners = new Set<(e: HelperEvent) => void>()
  /** The menu under each item that has one. */
  private static under: Record<string, string> = { m1: 'm2', m3: 'm4' }
  /** For an item of a menu: the menu it stands in, and the item that menu is under. */
  private static above: Record<string, { menu: string; item: string }> = { m3: { menu: 'm2', item: 'm1' } }

  bar(): string {
    return [
      // The Apple menu stands first in every app's menu bar, and the app's own menu after it. No path goes into either.
      'a1 AXMenuBarItem "Apple" cancel,press,pick',
      'a2 AXMenuBarItem "Timetable" cancel,press,pick',
      'm1 AXMenuBarItem "File" cancel,press,pick',
      '  m2 AXMenu "File" cancel',
      '    m3 AXMenuItem "Open Recent" cancel,press,pick',
      '      m4 AXMenu "Open Recent" cancel',
      ...(this.filled ? ['        m5 AXMenuItem "timetable.txt" cancel,press,pick', '        m6 AXMenuItem "Clear Menu" cancel,press,pick'] : []),
      `    m7 AXMenuItem "Duplicate" [cmd+d] cancel,press,pick${this.decided ? '' : ' disabled'}`,
    ].join('\n')
  }
  private hello(): Record<string, unknown> {
    return { helper_version: '1.0.0', grants: { ax: true, screen: true }, armed: this.armed, locked: false,
      capabilities: { act_no_paste: true, ax_menubar_dialog: true, ...(this.releases ? { menu_release: true } : {}) } }
  }
  /**
   * A press on an item with a menu under it. What is written down before it goes out is the item of the menu bar,
   * since the press brings that item's menu up as well where it is shut, and since a menu under an item that is on
   * the record already is the caller's own. Only where the menu the pressed item stands in is up and on no record,
   * as one that the person opened is, the press opens nothing above the item, and the item is written down alone.
   */
  private open(ref: string, lease: unknown): void {
    const above = MenuHelper.above[ref]
    const others = above !== undefined && this.up.has(above.menu) && !this.record.some(line => line.live && line.item === above.item)
    const item = above && !others ? above.item : ref
    if (this.releases && typeof lease === 'string') {
      // What became of the menus the lease had before is no news of the one it opens now.
      this.record = this.record.filter(line => line.live || line.lease !== lease)
      const written = this.record.find(line => line.lease === lease && line.item === item)
      if (written) { written.seen = true; delete written.cause; delete written.kind }
      else { this.record.push({ lease, item, seen: true, live: true }); this.wrote.push([lease, item]) }
    }
    if (above) this.up.add(above.menu)
    this.up.add(MenuHelper.under[ref]!)
    if (ref === 'm3') this.filled = true
    if (ref === 'm1') this.decided = true
  }
  /** A cancel on the menu `menu`, where the app answers it: it closes with the menus under it. */
  private cancel(menu: string): void {
    if (this.deaf) return
    this.up.delete(menu)
    for (const [item, under] of Object.entries(MenuHelper.under)) {
      const above = MenuHelper.above[item]
      if (above?.menu === menu) this.up.delete(under)
      if (above && under === menu && this.cancelTakesTheChain) this.up.delete(above.menu)
    }
  }
  /** The helper's close of a line of its record: a cancel on the menu under the item, which is then read. */
  private letGo(line: Written): void {
    this.cancel(MenuHelper.under[line.item]!)
    if (!this.up.has(MenuHelper.under[line.item]!)) line.live = false
  }
  /** The look that follows an act: a menu that reads shut, and that nothing is being done with, is off the record. */
  private look(): void {
    this.record = this.record.filter(line => !line.live || line.cause !== undefined || this.up.has(MenuHelper.under[line.item]!))
  }
  /** What the helper does at a cause, to the menus of one lease or of all. */
  cause(why: Cause, kind?: string, lease?: string): void {
    for (const line of this.record) {
      if ((lease !== undefined && line.lease !== lease) || !line.live) continue
      if (line.cause === undefined) { line.cause = why; if (kind) line.kind = kind }
      this.letGo(line)
    }
    this.refusals.add(why)
  }
  private refusing(): Cause | undefined { return (['locked', 'stopped', 'lease_ended', 'user_input'] as const).find(cause => this.refusals.has(cause)) }
  async request(op: string, fields: Record<string, unknown> = {}): Promise<HelperReply> {
    const f = fields as Record<string, any>
    this.calls.push({ op, fields: f })
    switch (op) {
      case 'hello': return this.hello()
      case 'windows': return { windows: [WINDOW, NOTES] }
      case 'window_info': return { window: f.window === NOTES.window ? NOTES : WINDOW }
      case 'ax_tree': {
        if (this.refusals.has('locked')) throw refusalFromHelper(LOCKED_READ)
        if (this.silent.has(f.ref)) throw new ScreenRefusal('timeout', 'the helper did not answer in time')
        const read = readMenuBar(this.bar(), f, this.up)
        if (this.sizeless.has(f.ref)) delete read.element?.frame
        return { ...read, generation: 1 }
      }
      case 'describe': return { window: 11, pid: 1, bundle: WINDOW.bundle, generation: 1, title: WINDOW.title, secure: false, ...describeMenuItem(this.bar(), f.target.ref), ref: f.target.ref }
      // The helper ends what ran under a lease it is told to forget, and closes the menus opened under it.
      case 'lease_clear': this.cause('lease_ended', undefined, f.lease); return {}
      case 'act': {
        const refusing = this.refusing()
        if (refusing) throw refusalFromHelper(REFUSED[refusing])
        // A window brought forward, for a path that is walked in front.
        if (f.act === 'focus') { this.after(f); return { method_used: 'foreground', took_focus: true, input_sent: false } }
        const ref = f.target?.ref
        if (f.act === 'press' && MenuHelper.under[ref]) this.open(ref, f.lease)
        else if (f.act === 'press' || (f.act === 'action' && f.name === 'cancel')) {
          // A command closes the menus, and a cancel closes what the app lets it. The look that follows the act
          // takes what reads shut off the record.
          if (f.act === 'press') this.up.clear()
          else this.cancel(ref)
          this.look()
        }
        this.after(f)
        return { method_used: 'ax', input_sent: true }
      }
      case 'menu_release': {
        if (this.failing) throw this.failing
        if (!this.releases) throw refusalFromHelper({ ok: false, error: 'bad_request', detail: 'unknown op: menu_release' })
        const mine = this.record.filter(line => line.lease === f.lease)
        if (!mine.length) return { released: false }
        for (const line of mine) if (line.live) this.letGo(line)
        this.record = this.record.filter(line => line.live || line.lease !== f.lease)
        const first = mine.find(line => line.cause !== undefined)
        return { released: true, seen: mine.some(line => line.seen), closed: mine.every(line => !line.live),
          ...(first?.cause ? { cause: first.cause, ...(first.kind ? { kind: first.kind } : {}) } : {}) }
      }
      default: return {}
    }
  }
  state(): HelperState { return { connected: true, socket: 'memory', hello: this.hello() } }
  onEvent(listener: (e: HelperEvent) => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  emit(event: HelperEvent): void { for (const listener of this.listeners) listener(event) }
  of(op: string): Record<string, any>[] { return this.calls.filter(c => c.op === op).map(c => c.fields) }
  acts(): string[] { return this.of('act').map(a => `${a.act}${a.name ? `(${a.name})` : ''}:${a.target?.ref ?? a.window}`) }
}

/** The walk without its pauses, over a helper as `script` sets it up. */
function scene(script: (helper: MenuHelper) => void = () => {}) {
  const helper = new MenuHelper()
  script(helper)
  return { helper, ax: Object.assign(new AxBackend(new HelperClient(helper)), { menuSettleMs: 0 }) }
}
/** Brings `cause` about once the press on `ref` has gone out: the menu it opened is up by then. */
const when = (ref: string, cause: Cause, kind?: string) => (helper: MenuHelper) => {
  helper.after = f => { if (f.act === 'press' && f.target.ref === ref) helper.cause(cause, kind) }
}
const refused = async (run: Promise<unknown>): Promise<ScreenRefusal> => {
  try { await run } catch (thrown) { assert.ok(thrown instanceof ScreenRefusal, String(thrown)); return thrown }
  throw new assert.AssertionError({ message: 'the path was not refused' })
}

const missing = ['File', 'Open Recent', 'fares.txt'], there = ['File', 'Open Recent', 'timetable.txt'], off = ['File', 'Duplicate']
const WORDS: Record<Cause, string> = {
  stopped: 'screen control was stopped', user_input: 'the person\'s own input (key) was seen',
  lease_ended: 'the lease the menu was opened under ended', locked: 'the screen locked',
}
const CODE: Record<Cause, string> = { stopped: 'stopped', user_input: 'user_active', lease_ended: 'not_leased', locked: 'locked' }
/** What a path says the helper did with the menu at each cause, where the app answered the helper's cancel. */
const UNREAD = 'said it had closed it, but the menu under File could not be read to confirm that (locked), so it may still be open'
const HELPER: Record<Cause, string> = { stopped: 'closed it', user_input: 'closed it', lease_ended: 'closed it', locked: UNREAD }
const CAUSES: Cause[] = ['stopped', 'user_input', 'lease_ended', 'locked']

test('a menu that a path opened to read is closed by asking the helper to let go, and no act is sent for it', async () => {
  // Whatever a cancel on a submenu takes along: the press went out while File was shut and brought File up as
  // well, so the helper had written down File's item of the menu bar, and its cancel went to the menu under that.
  for (const chain of [false, true]) {
    const { helper, ax } = scene(h => { h.cancelTakesTheChain = chain })
    const stop = await refused(ax.menu(11, missing, { lease: 'L1' }))
    assert.equal(stop.code, 'stale_ref')
    assert.deepEqual([stop.detail?.reason, stop.detail?.opened, stop.detail?.closed], ['missing', ['File > Open Recent'], true])
    assert.equal('closedBy' in stop.detail!, false, 'the helper had not closed it for a cause of its own')
    assert.match(stop.message, /No command was pressed\. File > Open Recent was opened to be read and is closed again\.$/)
    assert.deepEqual(helper.acts(), ['press:m3'], 'the cancel is not sent as an act')
    assert.deepEqual(helper.of('menu_release'), [{ lease: 'L1' }])
    assert.deepEqual(helper.wrote, [['L1', 'm1']])
    assert.equal(helper.up.size, 0, 'File is shut as well, which the press had brought up')
    // `closed` is said of the menu under File, which the walk read itself once the helper had answered.
    const after = helper.calls.slice(helper.calls.findIndex(call => call.op === 'menu_release') + 1)
    assert.deepEqual(after.map(call => [call.op, call.fields.ref]), [['ax_tree', undefined], ['ax_tree', 'm1'], ['ax_tree', 'm2']])
  }

  // The path that is there is chosen as before: its command closes the menus, and nothing is asked of the helper.
  const chosen = scene()
  assert.equal((await chosen.ax.menu(11, there, { lease: 'L1' })).methodUsed, 'ax')
  assert.deepEqual(chosen.helper.acts(), ['press:m3', 'press:m5'])
  assert.deepEqual(chosen.helper.of('menu_release'), [])
})

test('a path whose menu the helper closed for a cause of its own ends as that cause', async () => {
  for (const cause of CAUSES) {
    // The cause comes while File > Open Recent is up to be read. The walk reads on, and its own end follows from it.
    const { helper, ax } = scene(when('m3', cause, cause === 'user_input' ? 'key' : undefined))
    const stop = await refused(ax.menu(11, missing, { lease: 'L1' }))
    assert.equal(stop.code, CODE[cause], cause)
    assert.equal(stop.retryable, false, cause)
    // Under a lock the helper answers no read, so the menu was not read shut: the path says so, with the helper's word.
    assert.deepEqual(stop.detail, { path: missing, pressed: false, opened: ['File > Open Recent'], closed: cause !== 'locked', closedBy: cause })
    const said = `"File > Open Recent > fares.txt" was not pressed: ${WORDS[cause]} while File > Open Recent was open, and the helper ${HELPER[cause]}.`
    assert.equal(stop.message, cause === 'user_input' ? `${said} That input may have gone into the menu: read the window before choosing the path again.` : said)
    assert.deepEqual(helper.acts(), ['press:m3'], `${cause}: nothing more is pressed, and no cancel is sent as an act`)
    assert.deepEqual(helper.of('menu_release'), [{ lease: 'L1' }], `${cause}: the helper says it once`)
    assert.equal(helper.up.size, 0)
  }
})

test('a command the helper refused after it had closed the menu keeps its refusal, with what became of the menu', async () => {
  const { helper, ax } = scene(when('m3', 'stopped'))
  const stop = await refused(ax.menu(11, there, { lease: 'L1' }))
  assert.equal(stop.code, 'stopped')
  assert.equal(stop.message, 'Screen control is stopped. The user can re-arm it (File > Open Recent was opened to be read and was closed by the helper when screen control was stopped)')
  assert.deepEqual([stop.detail?.opened, stop.detail?.closed, stop.detail?.closedBy], [['File > Open Recent'], true, 'stopped'])
  assert.deepEqual(helper.acts(), ['press:m3', 'press:m5'], 'the command reached the helper, which refused it')
  assert.deepEqual(helper.of('menu_release'), [{ lease: 'L1' }])
})

test('a menu the helper could not close is said to be open still, with the cause', async () => {
  const { helper, ax } = scene(h => { h.deaf = true; when('m3', 'stopped')(h) })
  const stop = await refused(ax.menu(11, missing, { lease: 'L1' }))
  assert.equal(stop.code, 'stopped')
  assert.deepEqual(stop.detail, { path: missing, pressed: false, opened: ['File > Open Recent'], closed: false, closedBy: 'stopped' })
  assert.equal(stop.message, '"File > Open Recent > fares.txt" was not pressed: screen control was stopped while File > Open Recent was open, and the helper could not close it, so it may still be open.')
  assert.deepEqual(helper.acts(), ['press:m3'])
  assert.equal(helper.up.size, 2, 'it is up, and the answer says so')
})

test('in front, a menu opened for the app to decide again and closed by the helper ends the path before its command', async () => {
  for (const cause of CAUSES) {
    const { helper, ax } = scene(when('m1', cause, cause === 'user_input' ? 'key' : undefined))
    const stop = await refused(ax.menu(11, off, { lease: 'L1', front: true }))
    assert.equal(stop.code, CODE[cause], cause)
    assert.equal(stop.retryable, false, cause)
    assert.deepEqual(stop.detail, { path: off, pressed: false, opened: ['File'], closed: cause !== 'locked', closedBy: cause })
    const said = `"File > Duplicate" was not pressed: ${WORDS[cause]} while File was open, and the helper ${HELPER[cause]}.`
    assert.equal(stop.message, cause === 'user_input' ? `${said} That input may have gone into the menu: read the window before choosing the path again.` : said)
    assert.deepEqual(helper.acts(), ['press:m1'], `${cause}: Duplicate is enabled by now and is not pressed`)
    assert.deepEqual(helper.of('menu_release'), [{ lease: 'L1' }])
  }
  // With no cause the menu is let go and the command is pressed with it shut, as before.
  const plain = scene()
  await plain.ax.menu(11, off, { lease: 'L1', front: true })
  assert.deepEqual(plain.helper.acts(), ['press:m1', 'press:m7'])
  assert.deepEqual(plain.helper.of('menu_release'), [{ lease: 'L1' }])
  // One the helper could not close is asked for once more, and the command stays unpressed.
  const stuck = scene(h => { h.deaf = true; when('m1', 'stopped')(h) })
  const left = await refused(stuck.ax.menu(11, off, { lease: 'L1', front: true }))
  assert.deepEqual([left.code, left.detail?.closed, left.detail?.closedBy], ['stopped', false, 'stopped'])
  assert.match(left.message, /and the helper could not close it, so it may still be open\.$/)
  assert.deepEqual(stuck.helper.acts(), ['press:m1'])
  assert.equal(stuck.helper.of('menu_release').length, 2)
  // The record is gone by that second ask (the helper was started again), and the cancel that goes as an act is
  // refused after the stop. The cause the helper named first stays the path's end.
  const lost = scene(h => { h.deaf = true; when('m1', 'stopped')(h) })
  const ask = lost.helper.request.bind(lost.helper)
  let asks = 0
  lost.helper.request = (op, fields) => { if (op === 'menu_release' && ++asks === 2) lost.helper.record.length = 0; return ask(op, fields) }
  const kept = await refused(lost.ax.menu(11, off, { lease: 'L1', front: true }))
  assert.deepEqual([kept.code, kept.detail?.closed, kept.detail?.closedBy, kept.detail?.opened], ['stopped', false, 'stopped', ['File']])
  assert.deepEqual(lost.helper.acts(), ['press:m1', 'action(cancel):m2'], 'the cancel was tried as an act, and the command stays unpressed')
  // Under a lock the helper answers no read. One it could not close there is said as that, with the one ask the
  // walk came to.
  const dark = scene(h => { h.deaf = true; when('m1', 'locked')(h) })
  const unlit = await refused(dark.ax.menu(11, off, { lease: 'L1', front: true }))
  assert.deepEqual([unlit.code, unlit.detail?.closed, unlit.detail?.closedBy, unlit.detail?.opened], ['locked', false, 'locked', ['File']])
  assert.match(unlit.message, /and the helper could not close it, so it may still be open\.$/)
  assert.deepEqual(dark.helper.acts(), ['press:m1'])
  assert.equal(dark.helper.of('menu_release').length, 1)
})

test('a menu above the path\'s own that was open before is not the path\'s: it gets no cancel, and the path does not say closed while it is up', async () => {
  // The person has File open. The path's press on Open Recent opens the menu under that item and nothing above it,
  // so the helper writes down that item alone and closes the menu under it. What becomes of File is the app's to
  // decide: here a cancel on a submenu closes that submenu alone.
  const { helper, ax } = scene(h => { h.up.add('m2') })
  const stop = await refused(ax.menu(11, missing, { lease: 'L1' }))
  assert.deepEqual(helper.wrote, [['L1', 'm3']])
  assert.equal(stop.code, 'stale_ref')
  assert.deepEqual([stop.detail?.reason, stop.detail?.opened, stop.detail?.closed], ['missing', ['File > Open Recent'], false])
  assert.equal('closedBy' in stop.detail! || 'closeRefused' in stop.detail!, false)
  assert.match(stop.message, /No command was pressed\. File > Open Recent was opened to be read and may still be open: the helper said it had closed it, but the menu under File still reads open\.$/)
  assert.deepEqual(helper.acts(), ['press:m3'], 'no cancel goes to File as an act: it could close a menu that is not this caller\'s')
  assert.deepEqual(helper.of('menu_release'), [{ lease: 'L1' }])
  assert.deepEqual([...helper.up], ['m2'], 'File is as the person left it, and the menu the path opened is shut')

  // An app whose cancel on a submenu takes the menus above it along has closed File as well, and the read says so.
  const chained = scene(h => { h.up.add('m2'); h.cancelTakesTheChain = true })
  const shut = await refused(chained.ax.menu(11, missing, { lease: 'L1' }))
  assert.deepEqual(chained.helper.wrote, [['L1', 'm3']])
  assert.deepEqual([shut.detail?.opened, shut.detail?.closed], [['File > Open Recent'], true])
  assert.match(shut.message, /File > Open Recent was opened to be read and is closed again\.$/)
  assert.deepEqual(chained.helper.acts(), ['press:m3'])
  assert.equal(chained.helper.up.size, 0)
})

test('the helper\'s word is not taken for a menu that was not read shut', async () => {
  // The helper closed the menu and said so. The read that would show it shut is not answered, or the menu does not
  // say where it is: the path says what it knows, which is not that the menu is closed.
  const unread = async (script: (helper: MenuHelper) => void, why: string): Promise<string> => {
    const { helper, ax } = scene(script)
    const stop = await refused(ax.menu(11, missing, { lease: 'L1' }))
    assert.deepEqual([stop.code, stop.detail?.opened, stop.detail?.closed], ['stale_ref', ['File > Open Recent'], false], why)
    assert.equal('closedBy' in stop.detail! || 'closeRefused' in stop.detail!, false, why)
    assert.deepEqual(helper.acts(), ['press:m3'], `${why}: no cancel is sent as an act either`)
    assert.deepEqual(helper.of('menu_release'), [{ lease: 'L1' }], why)
    assert.equal(helper.up.size, 0, `${why}: it is shut, and the path does not say so on the helper's word`)
    return stop.message
  }
  assert.match(await unread(h => { h.silent.add('m2') }, 'a read that is not answered'),
    /File > Open Recent was opened to be read and may still be open: the helper said it had closed it, but the menu under File could not be read to confirm that \(timeout\)\.$/)
  assert.match(await unread(h => { h.sizeless.add('m2') }, 'a menu that does not say where it is'),
    /File > Open Recent was opened to be read and may still be open: the helper said it had closed it, but the menu under File could not be read to confirm that\.$/)

  // The same where the helper had closed it for a cause of its own, and the command was refused after that.
  const { helper, ax } = scene(h => { h.silent.add('m2'); when('m3', 'stopped')(h) })
  const stop = await refused(ax.menu(11, there, { lease: 'L1' }))
  assert.equal(stop.message, 'Screen control is stopped. The user can re-arm it (File > Open Recent was opened to be read and may still be open: the helper said it had closed it when screen control was stopped, but the menu under File could not be read to confirm that (timeout))')
  assert.deepEqual([stop.code, stop.detail?.opened, stop.detail?.closed, stop.detail?.closedBy], ['stopped', ['File > Open Recent'], false, 'stopped'])
  assert.deepEqual(helper.acts(), ['press:m3', 'press:m5'])
})

test('in front, a menu that does not read shut after the helper closed it holds the command back, and gets no cancel as an act', async () => {
  // File was opened for the app to decide which of its items it enables, and the helper closed it. By the walk's
  // own read it is up again (the person opened it), or that read is not answered.
  const once = (then: (helper: MenuHelper) => void) => (helper: MenuHelper) => {
    const ask = helper.request.bind(helper)
    helper.request = async (op, fields) => { const reply = await ask(op, fields); if (op === 'menu_release') then(helper); return reply }
  }
  const cases: [string, (helper: MenuHelper) => void, string][] = [
    ['it reads open', h => { h.up.add('m2') }, 'the menu under File still reads open'],
    ['it was not read', h => { h.silent.add('m2') }, 'the menu under File could not be read to confirm that (timeout)'],
  ]
  for (const [why, then, words] of cases) {
    const { helper, ax } = scene(once(then))
    const stop = await refused(ax.menu(11, off, { lease: 'L1', front: true }))
    assert.equal(stop.code, 'unavailable', why)
    assert.deepEqual([stop.detail?.reason, stop.detail?.opened, stop.detail?.closed, 'closeRefused' in stop.detail!, 'closedBy' in stop.detail!], ['unclosed', ['File'], false, false, false], why)
    assert.equal(stop.message, `File was opened for the app to decide which of its items it enables, and the helper said it had closed it, but ${words}, so "File > Duplicate" was not pressed. No command was pressed. File was opened to be read and may still be open: the helper said it had closed it, but ${words}.`)
    assert.deepEqual(helper.acts(), ['press:m1'], `${why}: Duplicate is not pressed, and no cancel is sent as an act`)
    assert.deepEqual(helper.of('menu_release'), [{ lease: 'L1' }], `${why}: the helper has the menu on no record any more, and is not asked again`)
  }
})

test('what the helper says of a menu that this path did not open is not said of this path', async () => {
  // The caller had opened a menu by its ref under the same lease, and the helper closed it at the person's input.
  // The path that comes next is refused at its first press, of which nothing went out: this path opened nothing.
  const { helper, ax } = scene(h => { h.record.push({ lease: 'L1', item: 'm1', seen: true, live: false, cause: 'user_input', kind: 'key' }); h.refusals.add('user_input') })
  const stop = await refused(ax.menu(11, there, { lease: 'L1' }))
  assert.equal(stop.code, 'user_active')
  assert.equal(stop.message, 'The user is using this window. Try again after 5 seconds without user input')
  assert.equal(stop.retryable, true, 'nothing of the press went out: the path may be chosen again')
  assert.equal(stop.sent, false)
  assert.deepEqual([stop.detail?.opened, stop.detail?.closed, stop.detail?.closedBy], [undefined, undefined, undefined])
  assert.deepEqual(helper.acts(), ['press:m3'])
  assert.deepEqual(helper.of('menu_release'), [{ lease: 'L1' }])
})

test('a helper from before menu_release gets the cancel as an act, and a cancel it refused is said', async () => {
  const old = (script: (helper: MenuHelper) => void = () => {}) => scene(h => { h.releases = false; script(h) })
  // As before: cancel on the menu under File takes the submenu with it.
  const closed = old()
  const stop = await refused(closed.ax.menu(11, missing, { lease: 'L1' }))
  assert.deepEqual([stop.code, stop.detail?.closed, 'closeRefused' in stop.detail!], ['stale_ref', true, false])
  assert.deepEqual(closed.helper.acts(), ['press:m3', 'action(cancel):m2'])
  assert.deepEqual(closed.helper.of('menu_release'), [], 'it is not asked what it does not know')

  // A stop came while the menu was up. Such a helper refuses the cancel like any input, so the menu is still up.
  const refusing = (helper: MenuHelper) => { helper.after = f => { if (f.act === 'press') helper.refusals.add('stopped') } }
  const up = old(refusing)
  const left = await refused(up.ax.menu(11, missing, { lease: 'L1' }))
  assert.equal(left.code, 'stale_ref', 'the walk\'s own end, since this helper names no cause')
  assert.deepEqual([left.detail?.opened, left.detail?.closed, left.detail?.closeRefused], [['File > Open Recent'], false, 'stopped'])
  assert.match(left.message, /File > Open Recent was opened to be read and may still be open: the cancel that closes it was refused \(stopped\)\.$/)
  assert.equal(up.helper.up.size, 2)

  // In front, where the menu must be shut before the command is pressed, the path ends with the code of that refusal.
  const front = old(refusing)
  const held = await refused(front.ax.menu(11, off, { lease: 'L1', front: true }))
  assert.equal(held.code, 'stopped')
  assert.deepEqual([held.detail?.reason, held.detail?.closed, held.detail?.closeRefused], ['unclosed', false, 'stopped'])
  assert.equal(held.message, 'File was opened for the app to decide which of its items it enables, and the cancel that closes it was refused (stopped), so "File > Duplicate" was not pressed. No command was pressed. File was opened to be read and may still be open: the cancel that closes it was refused (stopped).')
  assert.deepEqual(front.helper.acts(), ['press:m1', 'action(cancel):m2', 'action(cancel):m2'], 'the command is not pressed')

  // The same where it is the session that refuses the cancel, for a lease that has gone: the path keeps that code,
  // which the session then says the reason of (a stop, a cancelled call, the limit of a hold).
  const gone = old()
  const request = gone.helper.request.bind(gone.helper)
  gone.helper.request = (op, fields) => op === 'act' && fields?.act === 'action'
    ? Promise.reject(new ScreenRefusal('not_held', 'the lease ended while waiting for the helper')) : request(op, fields)
  const ended = await refused(gone.ax.menu(11, off, { lease: 'L1', front: true }))
  assert.deepEqual([ended.code, ended.detail?.reason, ended.detail?.closeRefused], ['not_held', 'unclosed', 'not_held'])
  // Any other refusal of the cancel is no stop of input: the path ends as it did before.
  const denied = old()
  const ask = denied.helper.request.bind(denied.helper)
  denied.helper.request = (op, fields) => op === 'act' && fields?.act === 'action'
    ? Promise.reject(new ScreenRefusal('policy_denied', 'not allowed here')) : ask(op, fields)
  const kept = await refused(denied.ax.menu(11, off, { lease: 'L1', front: true }))
  assert.deepEqual([kept.code, kept.detail?.reason, kept.detail?.closeRefused], ['unavailable', 'unclosed', 'policy_denied'])
  // A cancel that was sent and not answered is not a refused one: it may have closed the menu.
  const slow = old()
  const send = slow.helper.request.bind(slow.helper)
  slow.helper.request = (op, fields) => op === 'act' && fields?.act === 'action'
    ? Promise.reject(new ScreenRefusal('timeout', 'the helper did not answer the act in time', { retryable: false, detail: { reason: 'delivery_unknown', op: 'act' } })) : send(op, fields)
  const unsure = await refused(slow.ax.menu(11, off, { lease: 'L1', front: true }))
  assert.deepEqual([unsure.code, unsure.detail?.reason, unsure.detail?.closed, 'closeRefused' in unsure.detail!], ['unavailable', 'unclosed', false, false])
  assert.match(unsure.message, /the cancel that closes it was not confirmed, so "File > Duplicate" was not pressed\. No command was pressed\. File was opened to be read and may still be open\.$/)
})

test('a helper with no menu of the lease on its record, or one that does not answer, gets the cancel as an act', async () => {
  // The record went with the helper (it was started again), and the menu is still up.
  const lost = scene(h => { h.after = f => { if (f.act === 'press') h.record.length = 0 } })
  const stop = await refused(lost.ax.menu(11, missing, { lease: 'L1' }))
  assert.deepEqual([stop.code, stop.detail?.closed], ['stale_ref', true])
  assert.deepEqual(lost.helper.acts(), ['press:m3', 'action(cancel):m2'])
  assert.equal(lost.helper.up.size, 0)

  const silent = scene(h => { h.failing = new ScreenRefusal('timeout', 'the helper did not answer in time') })
  const late = await refused(silent.ax.menu(11, missing, { lease: 'L1' }))
  assert.deepEqual([late.code, late.detail?.closed], ['stale_ref', true])
  assert.deepEqual(silent.helper.acts(), ['press:m3', 'action(cancel):m2'])

  // A walk with no lease has nothing to name to the helper.
  const bare = scene()
  await refused(bare.ax.menu(11, missing))
  assert.deepEqual(bare.helper.of('menu_release'), [])
  assert.deepEqual(bare.helper.acts(), ['press:m3', 'action(cancel):m2'])
})

test('menu_release is sent only to a helper that says it, and its answer is read with care', async () => {
  const old = new MenuHelper()
  old.releases = false
  assert.equal(await new HelperClient(old).menuRelease('L1'), undefined)
  assert.deepEqual(old.of('menu_release'), [])

  const answers = async (reply: HelperReply) => {
    const port = new MenuHelper()
    const request = port.request.bind(port)
    port.request = (op, fields) => op === 'menu_release' ? Promise.resolve(reply) : request(op, fields)
    return new HelperClient(port).menuRelease('L1')
  }
  assert.deepEqual(await answers({ released: false }), { known: false, seen: false, closed: false })
  assert.deepEqual(await answers({ released: true, seen: true, closed: true }), { known: true, seen: true, closed: true })
  assert.deepEqual(await answers({ released: true, seen: true, closed: false, cause: 'user_input', kind: 'scroll' }), { known: true, seen: true, closed: false, cause: 'user_input', kind: 'scroll' })
  // A cause this client does not know is no cause, and a kind stands only beside one.
  assert.deepEqual(await answers({ released: true, seen: false, closed: true, cause: 'tidied', kind: 'key' }), { known: true, seen: false, closed: true })
})

// Through a session

function sessionOver(script: (helper: MenuHelper) => void = () => {}, policy?: PolicyEngine) {
  const helper = new MenuHelper()
  script(helper)
  const registry = new CapabilityRegistry({ helper })
  const session = new DesktopSession({ registry, userActive: () => false, ...(policy ? { policy } : {}) })
  registry.ax!.menuSettleMs = 0
  return { helper, session }
}

test('through a session a stop that comes while a path has a menu open is answered as the stop, with the menu closed', async () => {
  const { helper, session } = sessionOver(h => {
    h.after = f => {
      if (f.act !== 'press' || f.target.ref !== 'm3') return
      // The stop key: the helper ends every lease, closes what is on its record and tells its clients.
      h.cause('stopped')
      h.armed = false
      h.emit({ event: 'stop_key', reason: 'key' })
    }
  })
  const result = await session.intent(caller, { verb: 'menu', window: 11, path: missing })
  assert.equal(result.ok, false)
  // The session says the stop in its own words, and the detail says what became of the menu.
  assert.deepEqual(result.error, { code: 'stopped', message: 'Screen control is stopped. The user can re-arm it', retryable: false,
    detail: { path: missing, pressed: false, opened: ['File > Open Recent'], closed: true, closedBy: 'stopped', reason: 'all_stopped' } })
  assert.deepEqual(result.triedBackends, ['ax'], 'no other route opens the menu again')
  assert.deepEqual(helper.acts(), ['press:m3'])
  assert.equal(helper.up.size, 0)
  await session.close()
})

test('through a session a stop that comes while a path in front has a menu open for the app to decide again is answered as the stop', async () => {
  const { helper, session } = sessionOver(h => {
    h.after = f => {
      if (f.act !== 'press' || f.target.ref !== 'm1') return
      h.cause('stopped')
      h.armed = false
      h.emit({ event: 'stop_key', reason: 'key' })
    }
  })
  // Duplicate reads disabled behind, so the path is walked in front, where File is opened for the app to decide.
  const result = await session.intent(caller, { verb: 'menu', window: 11, path: off })
  assert.equal(result.ok, false)
  assert.equal(result.error?.code, 'stopped')
  assert.equal(result.error?.retryable, false)
  assert.deepEqual([result.error?.detail?.opened, result.error?.detail?.closed, result.error?.detail?.closedBy, result.error?.detail?.pressed], [['File'], true, 'stopped', false])
  assert.equal(result.error?.detail?.reason, 'all_stopped', 'not `unclosed`: the menu is closed')
  assert.deepEqual(result.triedBackends, ['ax', 'foreground'])
  assert.deepEqual(helper.acts().filter(a => !a.startsWith('focus')), ['press:m1'], 'Duplicate is not pressed')
  assert.equal(helper.up.size, 0)
  await session.close()
})

test('through a session the person\'s input while a path has a menu open ends the intent, and no other route opens the menu again', async () => {
  for (const path of [missing, off]) {
    const opener = path === missing ? 'm3' : 'm1'
    const { helper, session } = sessionOver(when(opener, 'user_input', 'key'))
    const result = await session.intent(caller, { verb: 'menu', window: 11, path })
    assert.equal(result.ok, false)
    assert.equal(result.error?.code, 'user_active')
    assert.equal(result.error?.retryable, false, 'the person\'s key may have chosen something in the menu')
    assert.match(result.error!.message, /was not pressed: the person's own input \(key\) was seen while .* was open, and the helper closed it\. That input may have gone into the menu: read the window before choosing the path again\.$/)
    assert.deepEqual([result.error?.detail?.pressed, result.error?.detail?.closed, result.error?.detail?.closedBy], [false, true, 'user_input'])
    assert.deepEqual(result.triedBackends, path === missing ? ['ax'] : ['ax', 'foreground'])
    assert.deepEqual(helper.acts().filter(a => a.startsWith('press')), [`press:${opener}`], 'one press opened the menu, and nothing was pressed after it')
    assert.equal(helper.up.size, 0)
    await session.close()
  }
})

test('through a session a stop over a helper from before menu_release is answered as the stop, and says the menu may be up', async () => {
  const { helper, session } = sessionOver(h => {
    h.releases = false
    h.after = f => {
      if (f.act !== 'press' || f.target.ref !== 'm1') return
      h.refusals.add('stopped')
      h.armed = false
      h.emit({ event: 'stop_key', reason: 'key' })
    }
  })
  const result = await session.intent(caller, { verb: 'menu', window: 11, path: off })
  assert.equal(result.ok, false)
  assert.equal(result.error?.code, 'stopped', 'not `unavailable`: it is the stop that left the menu up')
  assert.deepEqual([result.error?.detail?.reason, result.error?.detail?.opened, result.error?.detail?.closed, result.error?.detail?.closeRefused], ['unclosed', ['File'], false, 'stopped'])
  assert.equal(helper.up.size, 1, 'that helper closes nothing itself')
  assert.deepEqual(helper.of('menu_release'), [])
  await session.close()
})

test('through a session a call its client cancelled while a path had a menu open says so, with the menu closed', async () => {
  const cancel = new AbortController()
  const { helper, session } = sessionOver(h => { h.after = f => { if (f.act === 'press' && f.target.ref === 'm3') cancel.abort() } })
  const result = await session.during(() => session.intent(caller, { verb: 'menu', window: 11, path: missing }), cancel.signal)
  assert.equal(result.ok, false)
  // The helper was told to forget the lease the call ran under, and closed the menu opened under it. Whether a
  // cancelled call is one to make again is the session's to decide, by what went out of it: it is held to say so.
  const { retryable, ...said } = result.error!
  assert.deepEqual(said, { code: 'stopped', message: 'The client cancelled this call. It sends no more input',
    detail: { path: missing, pressed: false, opened: ['File > Open Recent'], closed: true, closedBy: 'lease_ended', reason: 'cancelled' } })
  assert.equal(typeof retryable, 'boolean')
  assert.deepEqual(helper.acts(), ['press:m3'])
  assert.equal(helper.up.size, 0)
  await session.close()
})

test('through a session a menu that an act opened by its ref lives as long as the lease, and closes when the session ends', async () => {
  // What one command of the CLI is: a session for one call, which gives its lease back as it ends.
  const { helper, session } = sessionOver()
  await session.act(caller, { window: 11, act: 'press', target: { ref: 'm1' } })
  assert.deepEqual(helper.acts(), ['press:m1'])
  assert.equal(helper.up.has('m2'), true, 'the menu is up while the session holds the lease')
  assert.deepEqual(helper.of('lease_clear'), [])
  await session.close()
  assert.equal(helper.of('lease_clear').length, 1, 'the helper is told to forget the lease, and closes the menu opened under it')
  assert.equal(helper.up.size, 0)
  assert.deepEqual(helper.record.map(line => [line.item, line.live, line.cause]), [['m1', false, 'lease_ended']])
})

test('under a target policy the menu is let go without a question, where a cancel sent as an act can be denied', async () => {
  // A policy that allows a press and denies every other act: the cancel a path used to send is one of those.
  const asked: string[] = []
  const policy = () => new PolicyEngine({}, { classify: facts => { asked.push(`${facts.act}:${facts.ref}`); return facts.act === 'press' ? 'allow' : 'deny' } })
  const now = sessionOver(undefined, policy())
  const closed = await now.session.intent(caller, { verb: 'menu', window: 11, path: missing, strategy: 'ax' })
  assert.deepEqual([closed.ok, closed.error?.code, closed.error?.detail?.opened, closed.error?.detail?.closed], [false, 'not_found', ['File > Open Recent'], true])
  assert.match(closed.error!.message, /File > Open Recent was opened to be read and is closed again\.$/)
  assert.deepEqual(asked, ['press:m3'], 'letting go is no act: nobody is asked for it')
  assert.deepEqual(now.helper.acts(), ['press:m3'])
  assert.equal(now.helper.up.size, 0)
  await now.session.close()

  // A helper from before menu_release gets the cancel as an act, which that policy denies: the answer says so.
  asked.length = 0
  const before = sessionOver(h => { h.releases = false }, policy())
  const left = await before.session.intent(caller, { verb: 'menu', window: 11, path: missing, strategy: 'ax' })
  assert.deepEqual([left.ok, left.error?.code, left.error?.detail?.opened, left.error?.detail?.closed, left.error?.detail?.closeRefused], [false, 'not_found', ['File > Open Recent'], false, 'policy_denied'])
  assert.match(left.error!.message, /File > Open Recent was opened to be read and may still be open: the cancel that closes it was refused \(policy_denied\)\.$/)
  assert.deepEqual(asked, ['press:m3', 'action:m2'])
  assert.equal(before.helper.up.size, 2)
  await before.session.close()
})
