import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { CapabilityRegistry, CdpBackend } from '../src/capabilities/index.ts'
import type { WebSocketLike } from '../src/capabilities/index.ts'
import { keyEvents, modifierFlags, parseKeyCombo, parseKeys, typingSteps } from '../src/capabilities/cdp-keys.ts'
import type { PageKeyEvent } from '../src/capabilities/cdp-keys.ts'
import { DesktopSession } from '../src/router/index.ts'
import { ScreenRefusal } from '../src/types.ts'
import { headlessChrome, needsChrome } from './headless-chrome.ts'

const agent = { id: 'agent-a', name: 'Agent A' }
const refusal = (code: string) => (error: unknown) => error instanceof ScreenRefusal && error.code === code

// What a page read may copy out

/** A form field as the page scripts see it, one row below the last. */
const field = (attrs: Record<string, string>, value = '') => ({
  tagName: 'INPUT', type: attrs.type ?? 'text', value, innerText: '', childNodes: [], labels: [], row: 0,
  getAttribute: (name: string) => attrs[name] ?? null,
  getBoundingClientRect() { return { left: 10, top: 10 + this.row * 30, right: 210, bottom: 34 + this.row * 30, width: 200, height: 24 } },
  contains(other: unknown) { return other === this },
  scrollIntoView() { /* already in view */ },
})

/** A page that is not there: its scripts run here, against these fields. */
function formPage(fields: ReturnType<typeof field>[]) {
  fields.forEach((f, row) => { f.row = row })
  const world = {
    document: { querySelectorAll: () => fields, querySelector: () => null },
    getComputedStyle: () => ({ visibility: 'visible', display: 'block' }), innerWidth: 800, innerHeight: 600,
  }
  return Object.assign(new CdpBackend({ wsUrl: 'ws://page/1', bundle: 'com.example.harbor', webSocket: () => { throw new Error('this page has no socket') } }), {
    evaluate: async (expression: string) => runInNewContext(expression, world),
    viewport: async () => ({ width: 800, height: 600, scale: 1 }),
    pageInfo: async () => ({ title: 'Ferry booking', url: 'https://ferry.example/book' }),
    blocker: async () => undefined,
  })
}

test('a page read says a credential field holds a value and never copies the value', async () => {
  const page = formPage([
    field({ placeholder: 'Passenger' }, 'Ada Lark'),
    field({ type: 'password', placeholder: 'Passphrase' }, 'harbour-9-gull'),
    field({ type: 'password', placeholder: 'Repeat it' }),
    field({ type: 'text', autocomplete: 'current-password', placeholder: 'Shown passphrase' }, 'tide-4-kelp'),
    field({ autocomplete: 'new-password' }, 'reef-7-wren'),
    field({ autocomplete: 'one-time-code', placeholder: 'Code' }, '481516'),
    field({ autocomplete: 'section-pay CC-NUMBER', placeholder: 'Card number' }, '4000 0000 0000 0002'),
    field({ autocomplete: 'billing cc-csc', 'aria-label': 'Security code' }, '737'),
    field({ autocomplete: 'cc-exp', placeholder: 'Expiry' }, '08/31'),
    field({ autocomplete: 'cc-name' }, 'A LARK'),
  ])
  const registry = new CapabilityRegistry()
  const window = registry.attachCdp(page)
  const session = new DesktopSession({ registry })

  const outline = (await session.ax(agent, { window })).text
  assert.deepEqual(outline.split('\n'), [
    'input "Ada Lark" 10,10 200x24',
    'input "Passphrase" secure filled 10,40 200x24',
    'input "Repeat it" secure empty 10,70 200x24',
    'input "Shown passphrase" secure filled 10,100 200x24',
    'input "" secure filled 10,130 200x24',
    'input "Code" secure filled 10,160 200x24',
    'input "Card number" secure filled 10,190 200x24',
    'input "Security code" secure filled 10,220 200x24',
    'input "08/31" 10,250 200x24',
    'input "A LARK" 10,280 200x24',
  ], 'a password, a one-time code, a card number and a card security code are withheld; an expiry and a name are not')
  for (const secret of ['harbour-9-gull', 'tide-4-kelp', 'reef-7-wren', '481516', '4000 0000 0000 0002', '737']) {
    assert.equal((await session.ax(agent, { window, query: secret })).text, '', `the outline cannot be searched for ${secret}`)
    assert.equal(await page.locate({ text: secret }), undefined, `and no element is found by ${secret}`)
  }
  assert.deepEqual((await session.ax(agent, { window, query: 'secure filled' })).text.split('\n').length, 6)

  // By name a credential field is still found, to click or to fill, and what comes back holds no value.
  const passphrase = await page.locate({ name: 'Passphrase' })
  assert.deepEqual([passphrase?.x, passphrase?.y, passphrase?.text], [110, 52, ''])
  // Any other field is found by what it holds, as before.
  assert.deepEqual([(await page.locate({ text: 'Ada Lark' }))?.text, (await page.locate({ text: '08/31' }))?.y], ['Ada Lark', 262])
})

test('a real page keeps a typed passphrase, one-time code and card number out of the outline and out of a search by name', needsChrome, async () => {
  const chrome = await headlessChrome()
  try {
    const page = await chrome.open(`<!doctype html><title>Ferry booking</title><form>
      <input id="who" placeholder="Passenger">
      <input id="pass" type="password" placeholder="Passphrase">
      <input id="again" type="password" placeholder="Repeat it">
      <input id="code" autocomplete="one-time-code" placeholder="Code">
      <input id="card" autocomplete="cc-number" placeholder="Card number">
      <input id="csc" autocomplete="cc-csc" placeholder="Security code">
      <input id="exp" autocomplete="cc-exp" placeholder="Expiry">
      <button type="button">Book the 9:40</button></form>`)
    const registry = new CapabilityRegistry()
    const window = registry.attachCdp(page)
    const session = new DesktopSession({ registry })
    const typed = { who: 'Ada Lark', pass: 'harbour-9-gull', code: '481516', card: '4000 0000 0000 0002', csc: '737', exp: '08/31' }
    for (const [id, text] of Object.entries(typed)) {
      const set = await session.intent(agent, { verb: 'set_field', window, target: { selector: `#${id}` }, text })
      assert.deepEqual([set.ok, set.backendUsed], [true, 'cdp'], id)
    }
    assert.deepEqual(await page.evaluate('["who", "pass", "again", "code", "card", "csc", "exp"].map(id => document.getElementById(id).value)'), ['Ada Lark', 'harbour-9-gull', '', '481516', '4000 0000 0000 0002', '737', '08/31'], 'the page holds what was typed')

    const outline = (await session.ax(agent, { window })).text
    const lines = outline.split('\n').map(line => line.replace(/ \d+,\d+ \d+x\d+$/, ''))
    assert.deepEqual(lines, [
      'input "Ada Lark"', 'input "Passphrase" secure filled', 'input "Repeat it" secure empty', 'input "Code" secure filled',
      'input "Card number" secure filled', 'input "Security code" secure filled', 'input "08/31"', 'button "Book the 9:40"',
    ])
    for (const secret of [typed.pass, typed.code, typed.card, typed.csc]) {
      assert.ok(!outline.includes(secret), `${secret} is not in the outline`)
      assert.equal((await session.intent(agent, { verb: 'click', window, target: secret, strategy: 'cdp' })).error?.code, 'not_found', `${secret} names no element`)
    }
    assert.equal((await page.locate({ selector: '#pass' }))?.text, '')
    // Showing the passphrase as text on screen does not make it readable here: the page still marks the field.
    await page.evaluate('(() => { const e = document.getElementById("pass"); e.autocomplete = "current-password"; e.type = "text" })()')
    assert.match((await session.ax(agent, { window, query: 'Passphrase' })).text, /^input "Passphrase" secure filled /)
  } finally {
    await chrome.stop()
  }
})

// Keys and typed text

/** One event as a line: what kind, the key, its code and key code, the flags held, and what it types or commands. */
const line = (e: PageKeyEvent) => [e.type === 'keyUp' ? 'up' : e.type === 'keyDown' ? 'char' : 'down', e.key, e.code, e.windowsVirtualKeyCode, e.modifiers,
  ...(e.text === undefined ? [] : [JSON.stringify(e.text)]), ...(e.commands ?? [])].join(' ')
const events = (combo: string) => keyEvents(parseKeyCombo(combo)).map(line)

test('the page key grammar is the native one: the same names, spellings, separators and refusals', () => {
  const names = (sequence: string | string[]) => parseKeys(sequence).map(c => [...c.mods, c.key.name].join('+'))
  assert.deepEqual(names('cmd+a delete'), ['cmd+a', 'delete'])
  assert.deepEqual(names(['cmd+a,2,period,5,return']), ['cmd+a', '2', '.', '5', 'return'])
  assert.deepEqual(names('Enter,Tab,ArrowRight,F2,Escape,PageDown,Backspace'), ['return', 'tab', 'right', 'f2', 'escape', 'pagedown', 'delete'], 'the names a page uses are spellings of the same keys')
  assert.deepEqual(names('command+s meta+s super+s ⌘+s option+left alt+left ⌥+left control+a ⌃+a ⇧+tab'), ['cmd+s', 'cmd+s', 'cmd+s', 'cmd+s', 'opt+left', 'opt+left', 'opt+left', 'ctrl+a', 'ctrl+a', 'shift+tab'])
  assert.deepEqual(names('cmd+,,return'), ['cmd+,', 'return'], 'a comma straight after a plus is the key')
  assert.deepEqual(names(','), [','])
  assert.deepEqual(names('cmd+plus spacebar esc ret del fwddelete pgup pgdn uparrow slash backtick'), ['cmd+=', 'space', 'escape', 'return', 'delete', 'forwarddelete', 'pageup', 'pagedown', 'up', '/', '`'])
  assert.deepEqual(names('cmd+shift+cmd+s'), ['cmd+shift+s'], 'a modifier named twice is held once')

  const refused = (sequence: string | string[]) => { try { parseKeys(sequence) } catch (error) { return error as ScreenRefusal } throw new Error(`${sequence} was accepted`) }
  const unknown = refused('cmd+a,return,frobnicate')
  assert.deepEqual([unknown.code, unknown.message], ['bad_request', 'unknown key "frobnicate" in "frobnicate" (key 3 of 3); nothing was sent'])
  assert.deepEqual([unknown.detail?.reason, unknown.detail?.index, unknown.detail?.count, unknown.detail?.sent], ['unknown_key', 2, 3, 0])
  assert.match(String(unknown.detail?.grammar), /^keys are combinations separated by spaces or commas/)
  assert.equal(refused('hyper+a').message, 'unknown modifier "hyper" in "hyper+a"')
  assert.equal(refused('tab,cmd+').message, 'empty key in "cmd+" (key 2 of 2); nothing was sent')
  assert.equal(refused('').message, 'between 1 and 32 key combinations')
  assert.equal(refused(Array(33).fill('tab')).message, 'between 1 and 32 key combinations')
  // Session shortcuts are refused as on the native route: by key whatever its spelling, and with any extra modifier.
  assert.deepEqual([refused('cmd+shift+q').message, refused('cmd+shift+q').detail?.reason], ['cmd+shift+q would log out; session shortcuts are never sent', 'blocked_shortcut'])
  assert.equal(refused('cmd+opt+esc').message, 'cmd+opt+escape would Force Quit; session shortcuts are never sent')
  assert.equal(refused('ctrl+cmd+q').message, 'cmd+ctrl+q would lock the screen; session shortcuts are never sent')
  assert.equal(refused('tab,cmd+opt+shift+backspace').message, 'cmd+shift+opt+delete would Empty Trash; session shortcuts are never sent (key 2 of 2); nothing was sent')
  assert.deepEqual(names('cmd+q'), ['cmd+q'], 'quitting the page\'s own app is not one of them')

  assert.deepEqual([modifierFlags(), modifierFlags(['cmd', 'shift']), modifierFlags(['Alt']), modifierFlags(['control', 'fn'])], [0, 12, 1, 2])
  assert.throws(() => modifierFlags(['hyper']), refusal('bad_request'))
})

test('a combination is the events a keyboard sends: modifiers down, the key with its name, code and key code, modifiers up', () => {
  assert.deepEqual(events('return'), ['char Enter Enter 13 0 "\\r"', 'up Enter Enter 13 0'])
  assert.deepEqual(events('tab'), ['down Tab Tab 9 0', 'up Tab Tab 9 0'])
  assert.deepEqual(events('escape'), ['down Escape Escape 27 0', 'up Escape Escape 27 0'])
  assert.deepEqual(events('f2'), ['down F2 F2 113 0', 'up F2 F2 113 0'])
  assert.deepEqual(events('space'), ['char   Space 32 0 " "', 'up   Space 32 0'])
  assert.deepEqual(events('period'), ['char . Period 190 0 "."', 'up . Period 190 0'])
  assert.deepEqual(events('a'), ['char a KeyA 65 0 "a"', 'up a KeyA 65 0'])
  assert.deepEqual(events('shift+a'), ['down Shift ShiftLeft 16 8', 'char A KeyA 65 8 "A"', 'up A KeyA 65 8', 'up Shift ShiftLeft 16 0'])
  assert.deepEqual(events('shift+plus'), ['down Shift ShiftLeft 16 8', 'char + Equal 187 8 "+"', 'up + Equal 187 8', 'up Shift ShiftLeft 16 0'])
  assert.deepEqual(events('shift+right'), ['down Shift ShiftLeft 16 8', 'down ArrowRight ArrowRight 39 8', 'up ArrowRight ArrowRight 39 8', 'up Shift ShiftLeft 16 0'])
  assert.deepEqual(events('shift+tab'), ['down Shift ShiftLeft 16 8', 'down Tab Tab 9 8', 'up Tab Tab 9 8', 'up Shift ShiftLeft 16 0'])
  // Command makes a shortcut of a key: it types nothing, and the edit the browser would have named travels with it.
  assert.deepEqual(events('cmd+a'), ['down Meta MetaLeft 91 4', 'down a KeyA 65 4 selectAll', 'up a KeyA 65 4', 'up Meta MetaLeft 91 0'])
  assert.deepEqual(events('shift+cmd+z'), ['down Shift ShiftLeft 16 8', 'down Meta MetaLeft 91 12', 'down z KeyZ 90 12 redo', 'up z KeyZ 90 12', 'up Meta MetaLeft 91 8', 'up Shift ShiftLeft 16 0'])
  assert.deepEqual(events('cmd+s'), ['down Meta MetaLeft 91 4', 'down s KeyS 83 4', 'up s KeyS 83 4', 'up Meta MetaLeft 91 0'], 'a shortcut the page handles itself carries no edit')
  assert.deepEqual(events('cmd+shift+left')[2], 'down ArrowLeft ArrowLeft 37 12 moveToLeftEndOfLineAndModifySelection')
  assert.deepEqual(events('cmd+backspace')[1], 'down Backspace Backspace 8 4 deleteToBeginningOfLine')
  assert.deepEqual(events('opt+left'), ['down Alt AltLeft 18 1', 'down ArrowLeft ArrowLeft 37 1', 'up ArrowLeft ArrowLeft 37 1', 'up Alt AltLeft 18 0'], 'the page\'s own editor knows option combinations')
  assert.deepEqual(events('ctrl+opt+f5'), ['down Control ControlLeft 17 2', 'down Alt AltLeft 18 3', 'down F5 F5 116 3', 'up F5 F5 116 3', 'up Alt AltLeft 18 2', 'up Control ControlLeft 17 0'])
  // fn is not a key a page ever sees: a Mac keyboard sends the other key.
  assert.deepEqual([events('fn+left'), events('fn+down')[0], events('fn+delete')[0], events('fn+shift+up')[1], events('fn+f5')],
    [['down Home Home 36 0', 'up Home Home 36 0'], 'down PageDown PageDown 34 0', 'down Delete Delete 46 0', 'down PageUp PageUp 33 8', ['down F5 F5 116 0', 'up F5 F5 116 0']])
})

test('typed text is key presses for what a keyboard has, Return and Tab as their keys, and the rest inserted whole', () => {
  const steps = typingSteps('Ab 1!\tx\r\ny\nnaïve \u{1F6A2}\u{1F469}‍\u{1F680}z').map(step => 'insert' in step ? `insert ${step.insert}` : step.events.map(line).join(' | '))
  assert.deepEqual(steps, [
    'char A KeyA 65 8 "A" | up A KeyA 65 8', 'char b KeyB 66 0 "b" | up b KeyB 66 0', 'char   Space 32 0 " " | up   Space 32 0',
    'char 1 Digit1 49 0 "1" | up 1 Digit1 49 0', 'char ! Digit1 49 8 "!" | up ! Digit1 49 8', 'down Tab Tab 9 0 | up Tab Tab 9 0', 'char x KeyX 88 0 "x" | up x KeyX 88 0',
    'char Enter Enter 13 0 "\\r" | up Enter Enter 13 0', 'char y KeyY 89 0 "y" | up y KeyY 89 0', 'char Enter Enter 13 0 "\\r" | up Enter Enter 13 0',
    'char n KeyN 78 0 "n" | up n KeyN 78 0', 'char a KeyA 65 0 "a" | up a KeyA 65 0', 'insert ï', 'char v KeyV 86 0 "v" | up v KeyV 86 0', 'char e KeyE 69 0 "e" | up e KeyE 69 0',
    'char   Space 32 0 " " | up   Space 32 0', 'insert \u{1F6A2}\u{1F469}‍\u{1F680}', 'char z KeyZ 90 0 "z" | up z KeyZ 90 0',
  ], 'a line ending is one Return however it is written, and an emoji sequence is never split')
  assert.deepEqual(typingSteps(''), [])
})

/** A page that is not there and remembers every DevTools call made of it. */
function recordingPage() {
  const sent: string[] = []
  const page = Object.assign(new CdpBackend({ wsUrl: 'ws://page/1', bundle: 'com.example.harbor', webSocket: () => { throw new Error('this page has no socket') } }), {
    send: async (method: string, params: Record<string, any> = {}) => {
      sent.push(method === 'Input.dispatchKeyEvent' ? `key ${line(params as PageKeyEvent)}` : method === 'Input.dispatchMouseEvent' ? `${params.type} ${params.x},${params.y} ${params.modifiers ?? 0}` : method === 'Input.insertText' ? `insert ${params.text}` : method)
      return {}
    },
    viewport: async () => ({ width: 800, height: 600, scale: 1 }),
    pageInfo: async () => ({ title: 'Ferry manifest', url: 'https://ferry.example/manifest' }),
    blocker: async () => undefined,
  })
  const registry = new CapabilityRegistry()
  const window = registry.attachCdp(page)
  return { page, sent, window, session: new DesktopSession({ registry }) }
}

test('keys, typed text and held modifiers reach a page as a keyboard and mouse would send them, and a bad key sends nothing', async () => {
  const { sent, window, session } = recordingPage()
  await session.act(agent, { act: 'keys', window, keys: ['shift+right', 'return'] })
  assert.deepEqual(sent.splice(0), ['key down Shift ShiftLeft 16 8', 'key down ArrowRight ArrowRight 39 8', 'key up ArrowRight ArrowRight 39 8', 'key up Shift ShiftLeft 16 0', 'key char Enter Enter 13 0 "\\r"', 'key up Enter Enter 13 0'])
  // The helper's other form: one key in text, with mods.
  await session.act(agent, { act: 'keys', window, text: 's', mods: ['cmd'] })
  assert.deepEqual(sent.splice(0), ['key down Meta MetaLeft 91 4', 'key down s KeyS 83 4', 'key up s KeyS 83 4', 'key up Meta MetaLeft 91 0'])
  await session.act(agent, { act: 'keys', window, text: '+', mods: ['cmd'] })
  assert.equal(sent.splice(0)[1], 'key down = Equal 187 4')
  // With a point, the keys go where a click put the focus.
  await session.act(agent, { act: 'keys', window, keys: ['escape'], target: { point: { x: 40, y: 30 } } })
  assert.deepEqual(sent.splice(0), ['mouseMoved 40,30 0', 'mousePressed 40,30 0', 'mouseReleased 40,30 0', 'key down Escape Escape 27 0', 'key up Escape Escape 27 0'])

  await session.act(agent, { act: 'type', window, text: '4.5\né' })
  assert.deepEqual(sent.splice(0), ['key char 4 Digit4 52 0 "4"', 'key up 4 Digit4 52 0', 'key char . Period 190 0 "."', 'key up . Period 190 0', 'key char 5 Digit5 53 0 "5"', 'key up 5 Digit5 53 0',
    'key char Enter Enter 13 0 "\\r"', 'key up Enter Enter 13 0', 'insert é'])

  await session.act(agent, { act: 'click', window, target: { point: { x: 40, y: 30 } }, mods: ['shift'] })
  await session.act(agent, { act: 'drag', window, target: { point: { x: 10, y: 10 } }, to: { point: { x: 22, y: 10 } }, mods: ['opt', 'cmd'] })
  await session.act(agent, { act: 'scroll', window, target: { point: { x: 40, y: 30 } }, dy: 1, mods: ['ctrl'] })
  assert.deepEqual(sent.splice(0, 3), ['mouseMoved 40,30 8', 'mousePressed 40,30 8', 'mouseReleased 40,30 8'])
  assert.ok(sent.slice(0, -1).every(s => s.endsWith(' 5')) && sent.length === 16, 'every event of the drag holds option and command')
  assert.equal(sent.pop(), 'mouseWheel 40,30 2')
  sent.length = 0

  // Nothing of a sequence is sent when any of it is wrong, the click that would have aimed it included.
  await assert.rejects(session.act(agent, { act: 'keys', window, keys: ['cmd+a', 'frobnicate'], target: { point: { x: 40, y: 30 } } }), (error: unknown) => refusal('bad_request')(error) && (error as ScreenRefusal).detail?.sent === 0)
  await assert.rejects(session.act(agent, { act: 'keys', window, keys: ['cmd+shift+q'] }), refusal('bad_request'))
  await assert.rejects(session.act(agent, { act: 'click', window, target: { point: { x: 40, y: 30 } }, mods: ['hyper'] }), refusal('bad_request'))
  assert.deepEqual(sent, [])
})

// Keys and text that fail part-way

type PageCall = { id: number; method: string; params: Record<string, any> }

/** A connection to a page that is not there. Every call is answered unless `answer` says otherwise, and what was sent is kept. */
class PageSocket implements WebSocketLike {
  sent: PageCall[] = []
  /** What a call gets, counted from 1: nothing at all for `undefined`, the connection gone as it arrives for `'close'`. */
  answer: (call: PageCall, nth: number, socket: PageSocket) => unknown = () => ({})
  private listeners: Record<string, ((event: any) => void)[]> = {}
  private opens: boolean
  constructor(opens = true) { this.opens = opens }
  addEventListener(type: string, listener: (event: any) => void): void {
    (this.listeners[type] ??= []).push(listener)
    if (type === 'open' && this.opens) queueMicrotask(() => this.emit('open'))
    if (type === 'error' && !this.opens) queueMicrotask(() => this.emit('error', { message: 'ECONNREFUSED' }))
  }
  emit(type: string, event: unknown = {}): void { for (const l of this.listeners[type] ?? []) l(event) }
  send(data: string): void {
    const call = JSON.parse(data) as PageCall
    this.sent.push(call)
    const answer = this.answer(call, this.sent.length, this)
    if (answer === 'close') queueMicrotask(() => this.emit('close'))
    else if (answer !== undefined) queueMicrotask(() => this.emit('message', { data: JSON.stringify({ id: call.id, ...(answer && typeof answer === 'object' && 'error' in answer ? answer : { result: answer }) }) }))
  }
  close(): void { queueMicrotask(() => this.emit('close')) }
}

/** What a page was sent, a word or two for each call: "down Meta", "up s", "insert é". */
const brief = (calls: PageCall[]) => calls.map(c => c.method === 'Input.dispatchKeyEvent' ? `${c.params.type === 'keyUp' ? 'up' : 'down'} ${c.params.key}` : c.method === 'Input.insertText' ? `insert ${c.params.text}` : c.method === 'Input.dispatchMouseEvent' ? c.params.type : c.method)

/** A page on connections that are not there. `sockets` is every connection it tried, the first one and any after it opening as told. */
function scriptedPage(answer: PageSocket['answer'], { opens = true, reopens = true } = {}) {
  const sockets: PageSocket[] = []
  const page = new CdpBackend({ wsUrl: 'ws://page/1', bundle: 'com.example.harbor', timeoutMs: 30, webSocket: () => {
    const socket = new PageSocket(sockets.length === 0 ? opens : reopens)
    socket.answer = answer
    sockets.push(socket)
    return socket
  } })
  return { page, sockets, heard: () => sockets.map(s => brief(s.sent)) }
}

/** The refusal of input that stopped part-way: not to be sent again, in the words and fields used for any input whose reply was lost, with what went out. */
const partWay = (code: string, detail: Record<string, unknown>) => (error: unknown) => {
  assert.ok(error instanceof ScreenRefusal, String(error))
  assert.deepEqual([error.code, error.retryable, error.detail], [code, false, { reason: 'delivery_unknown', ...detail }])
  assert.match(error.message, /[^.]\. The input may have reached the page: read the page again before sending it again$/)
  return true
}
const KEY = 'Input.dispatchKeyEvent'

test('a chord that fails part-way lets go of every key it pressed, counts the combinations that went out, and is not to be sent again', async () => {
  // cmd+shift+s then tab is eight events. The chord, pressed and let go once, is the first six.
  const chord = ['down Meta', 'down Shift', 'down s', 'up s', 'up Shift', 'up Meta']
  const cases: [number, string[], number][] = [
    [1, ['down Meta', 'up Meta'], 0], [2, ['down Meta', 'down Shift', 'up Shift', 'up Meta'], 0],
    // The key itself went out: the page may have done what the chord does.
    [3, chord, 1], [4, chord, 1], [5, chord, 1], [6, chord, 1],
    [7, [...chord, 'down Tab', 'up Tab'], 2], [8, [...chord, 'down Tab', 'up Tab'], 2],
  ]
  for (const [silent, heard, combosSent] of cases) {
    // A page that stops answering at one event answers none after it: it is busy, or showing a dialog the key opened.
    const { page, sockets } = scriptedPage((_call, nth) => nth >= silent ? undefined : {})
    await assert.rejects(page.keys(['cmd+shift+s', 'tab']), partWay('timeout', { method: KEY, combosSent }), `event ${silent}`)
    assert.deepEqual(brief(sockets[0]!.sent), heard, `event ${silent}: every key that went down came up, once, and nothing was sent after`)
  }
  // The keys come up as a hand lets go of them: the key, then the modifiers in reverse, each with what is still held.
  const { page, sockets } = scriptedPage((_call, nth) => nth >= 3 ? undefined : {})
  await assert.rejects(page.keys(['cmd+shift+s', 'tab']))
  assert.deepEqual(sockets[0]!.sent.slice(3).map(c => line(c.params as PageKeyEvent)), ['up s KeyS 83 12', 'up Shift ShiftLeft 16 4', 'up Meta MetaLeft 91 0'])

  // A second combination that fails says the first one went out.
  const later = scriptedPage((_call, nth) => nth >= 3 ? undefined : {})
  await assert.rejects(later.page.keys(['a', 'cmd+s']), partWay('timeout', { method: KEY, combosSent: 1 }))
  assert.deepEqual(later.heard(), [['down a', 'up a', 'down Meta', 'up Meta']])

  // The connection goes as the key arrives: the keys are let go on a new one, since the page may still be there.
  const dropped = scriptedPage((_call, nth) => nth === 3 ? 'close' : {})
  await assert.rejects(dropped.page.keys(['cmd+shift+s', 'tab']), partWay('unavailable', { method: KEY, combosSent: 1 }))
  assert.deepEqual(dropped.heard(), [['down Meta', 'down Shift', 'down s'], ['up s', 'up Shift', 'up Meta']])
  // A key-up that went with its connection may never have arrived, so it is written again; one that only got no answer is not.
  let once = true
  const droppedUp = scriptedPage((_call, nth) => nth === 4 && once ? (once = false, 'close') : {})
  await assert.rejects(droppedUp.page.keys(['cmd+shift+s', 'tab']), partWay('unavailable', { method: KEY, combosSent: 1 }))
  assert.deepEqual(droppedUp.heard(), [['down Meta', 'down Shift', 'down s', 'up s'], ['up s', 'up Shift', 'up Meta']])
  // With the page gone for good nothing can be let go, and the refusal is the same.
  const gone = scriptedPage((_call, nth) => nth === 3 ? 'close' : {}, { reopens: false })
  await assert.rejects(gone.page.keys(['cmd+shift+s', 'tab']), partWay('unavailable', { method: KEY, combosSent: 1 }))
  assert.deepEqual(gone.heard(), [['down Meta', 'down Shift', 'down s'], []])

  // A key the browser itself refuses did not go down, so it is not let go; the ones before it are.
  const refused = scriptedPage((_call, nth) => nth === 3 ? { error: { code: -32602, message: 'Invalid parameters' } } : {})
  await assert.rejects(refused.page.keys(['cmd+shift+s', 'tab']), partWay('bad_request', { cdp: { code: -32602, message: 'Invalid parameters' }, method: KEY, combosSent: 0 }))
  assert.deepEqual(refused.heard(), [['down Meta', 'down Shift', 'down s', 'up Shift', 'up Meta']])

  // Nothing went out: the same call is safe to send again, and says so as before.
  const unreachable = scriptedPage(() => ({}), { opens: false, reopens: false })
  for (const call of [() => unreachable.page.keys(['cmd+s']), () => unreachable.page.type('north pier'), () => unreachable.page.key('Enter')]) {
    await assert.rejects(call(), (error: unknown) => refusal('unavailable')(error) && (error as ScreenRefusal).retryable === true && (error as ScreenRefusal).detail === undefined)
  }
  const refusedFirst = scriptedPage(() => ({ error: { code: -32602, message: 'Invalid parameters' } }))
  await assert.rejects(refusedFirst.page.keys(['cmd+s']), (error: unknown) => refusal('bad_request')(error) && (error as ScreenRefusal).retryable === undefined && (error as ScreenRefusal).detail?.reason === undefined)
  assert.deepEqual(refusedFirst.heard(), [['down Meta']])
})

test('typed text that fails part-way lets go of its key, counts the characters that went out, and is not to be sent again', async () => {
  // With nothing in the way the text and the Return that confirms it all go out.
  const whole = scriptedPage(() => ({}))
  await whole.page.type('ok', { confirm: true })
  assert.deepEqual(whole.heard(), [['down o', 'up o', 'down k', 'up k', 'down Enter', 'up Enter']])

  const typed = ['down n', 'up n', 'down o', 'up o', 'down r', 'up r', 'down t', 'up t', 'down h', 'up h']
  for (const silent of [9, 10]) {
    const { page, heard } = scriptedPage((_call, nth) => nth >= silent ? undefined : {})
    await assert.rejects(page.type('north pier'), partWay('timeout', { method: KEY, typedChars: 5 }), `event ${silent}`)
    assert.deepEqual(heard(), [typed], `event ${silent}`)
  }
  // Text put in whole counts by its characters once it is written, a ship as one.
  const inserted = scriptedPage((_call, nth) => nth >= 3 ? undefined : {})
  await assert.rejects(inserted.page.type('aé\u{1F6A2}b'), partWay('timeout', { method: 'Input.insertText', typedChars: 3 }))
  assert.deepEqual(inserted.heard(), [['down a', 'up a', 'insert é\u{1F6A2}']])
  // A Return that confirms comes after all of the text: when it fails the text is out, and the Return is let go.
  const confirmed = scriptedPage((_call, nth) => nth >= 5 ? undefined : {})
  await assert.rejects(confirmed.page.type('ok', { confirm: true }), partWay('timeout', { method: KEY, typedChars: 2 }))
  assert.deepEqual(confirmed.heard(), [['down o', 'up o', 'down k', 'up k', 'down Enter', 'up Enter']])
  assert.deepEqual(confirmed.sockets[0]!.sent.slice(4).map(c => c.params), [{ type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' }, { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }])
  // One key pair sent by itself is let go the same way, with nothing to count.
  const single = scriptedPage(() => undefined)
  await assert.rejects(single.page.key('Enter', { code: 'Enter', keyCode: 13, text: '\r' }), partWay('timeout', { method: KEY }))
  assert.deepEqual(single.heard(), [['down Enter', 'up Enter']])
})

test('an act on a page that fails part-way says so to its caller, and a click that aimed it counts as sent', async () => {
  const acting = (answer: PageSocket['answer'], opening: { opens?: boolean; reopens?: boolean } = {}) => {
    const { page, sockets, heard } = scriptedPage(answer, opening)
    Object.assign(page, { viewport: async () => ({ width: 800, height: 600, scale: 1 }), pageInfo: async () => ({ title: 'Ferry manifest', url: 'https://ferry.example/manifest' }), blocker: async () => undefined })
    const registry = new CapabilityRegistry()
    return { window: registry.attachCdp(page), session: new DesktopSession({ registry }), sockets, heard }
  }
  const keyEvent = (nth: number) => { let seen = 0; return (call: PageCall) => call.method === KEY && ++seen >= nth ? undefined : {} }

  const chord = acting(keyEvent(2))
  await assert.rejects(chord.session.act(agent, { act: 'keys', window: chord.window, keys: ['cmd+s', 'tab'] }), partWay('timeout', { method: KEY, combosSent: 1 }))
  assert.deepEqual(chord.heard(), [['down Meta', 'down s', 'up s', 'up Meta']])
  // The helper's other form, one key in text with mods, is the same sequence.
  const form = acting(keyEvent(2))
  await assert.rejects(form.session.act(agent, { act: 'keys', window: form.window, text: 's', mods: ['cmd'] }), partWay('timeout', { method: KEY, combosSent: 1 }))

  const text = acting(keyEvent(9))
  await assert.rejects(text.session.act(agent, { act: 'type', window: text.window, text: 'north pier' }), partWay('timeout', { method: KEY, typedChars: 5 }))
  const confirm = acting(keyEvent(5))
  await assert.rejects(confirm.session.act(agent, { act: 'type', window: confirm.window, text: 'ok', confirm: true }), partWay('timeout', { method: KEY, typedChars: 2 }))
  assert.deepEqual(confirm.heard(), [['down o', 'up o', 'down k', 'up k', 'down Enter', 'up Enter']])

  // The click that aims the text went out and was answered, then the page went for good: nothing was typed, and the act is still not one to send again whole.
  const thenGone: PageSocket['answer'] = (call, _nth, socket) => { if (call.params.type === 'mouseReleased') queueMicrotask(() => queueMicrotask(() => socket.emit('close'))); return {} }
  const aimed = acting(thenGone, { reopens: false })
  await assert.rejects(aimed.session.act(agent, { act: 'type', window: aimed.window, text: 'north pier', target: { point: { x: 40, y: 30 } } }), partWay('unavailable', {}))
  assert.deepEqual(aimed.heard(), [['mouseMoved', 'mousePressed', 'mouseReleased'], []])
  const aimedKeys = acting(thenGone, { reopens: false })
  await assert.rejects(aimedKeys.session.act(agent, { act: 'keys', window: aimedKeys.window, keys: ['escape'], target: { point: { x: 40, y: 30 } } }), partWay('unavailable', {}))
  // With nothing sent at all, the act is safe to send again.
  const unreachable = acting(() => ({}), { opens: false, reopens: false })
  await assert.rejects(unreachable.session.act(agent, { act: 'type', window: unreachable.window, text: 'north pier' }), (error: unknown) => refusal('unavailable')(error) && (error as ScreenRefusal).retryable === true)
})

test('a real page that is busy when a key arrives is left with no key held, hears each key once, and the refusal does not wait for it', needsChrome, async () => {
  const chrome = await headlessChrome()
  try {
    // The first cmd+s, the first h and a k coming up keep the page busy for longer than a call waits for its answer.
    await chrome.open(`<!doctype html><title>Ferry notes</title><input id="note" autofocus>
      <script>
        window.down = new Set(); window.heard = []; window.saves = 0; window.freedAt = 0
        const busy = ms => { const end = Date.now() + ms; while (Date.now() < end) {} window.freedAt = Date.now() }
        document.addEventListener('keydown', e => { down.add(e.key); heard.push('down ' + e.key)
          if (e.key === 's' && e.metaKey) { e.preventDefault(); if (++saves === 1) busy(1500) }
          if (e.key === 'h' && !window.stalled) { window.stalled = true; busy(1500) } }, true)
        document.addEventListener('keyup', e => { down.delete(e.key); heard.push('up ' + e.key); if (e.key === 'k') busy(1500) }, true)
      </script>`)
    const at = `http://127.0.0.1:${chrome.port}`
    const watcher = await CdpBackend.discover(at), quick = await CdpBackend.discover(at, { timeoutMs: 500 })
    // What the page says once it is free again and has heard the keys that were waiting for it.
    const once = async (expression: string, want: unknown): Promise<unknown> => {
      let seen: unknown
      for (let i = 0; i < 80; i += 1) {
        seen = await watcher.evaluate(expression)
        if (JSON.stringify(seen) === JSON.stringify(want)) break
        await new Promise(r => setTimeout(r, 25))
      }
      return seen
    }
    try {
      await watcher.evaluate('document.getElementById("note").focus()')
      await assert.rejects(quick.keys(['cmd+s', 'tab']), partWay('timeout', { method: KEY, combosSent: 1 }))
      const refusedAt = Date.now()
      const heard = [['down Meta', 'down s', 'up s', 'up Meta'], [], 1, 'note']
      assert.deepEqual(await once('[heard, Array.from(down), saves, document.activeElement.id]', heard), heard)
      assert.ok(refusedAt < await watcher.evaluate<number>('freedAt'), 'the refusal came while the page was still busy')

      // A key-up that got no answer was heard: it is not sent twice, and the modifier still comes up after it.
      await watcher.evaluate('heard.length = 0')
      await assert.rejects(quick.keys(['cmd+k', 'tab']), partWay('timeout', { method: KEY, combosSent: 1 }))
      const released = [['down Meta', 'down k', 'up k', 'up Meta'], []]
      assert.deepEqual(await once('[heard, Array.from(down)]', released), released)

      await assert.rejects(quick.type('north pier'), partWay('timeout', { method: KEY, typedChars: 5 }))
      const typedAt = Date.now()
      const typed = ['north', [], ['down h', 'up h']]
      assert.deepEqual(await once('[document.getElementById("note").value, Array.from(down), heard.slice(-2)]', typed), typed)
      assert.ok(typedAt < await watcher.evaluate<number>('freedAt'))
    } finally { watcher.close(); quick.close() }
  } finally {
    await chrome.stop()
  }
})

test('a real page gets real keys: Return submits, arrows move a list, shortcuts edit, listeners see key and code, and typing fires input events', needsChrome, async () => {
  const chrome = await headlessChrome()
  try {
    const page = await chrome.open(`<!doctype html><title>Ferry manifest</title><style>*{font:14px sans-serif}input,select,textarea,#deck{display:block;margin:6px;width:300px}#deck{height:30px;background:#dde}</style>
      <form id="form"><input id="who" placeholder="Passenger"><input id="bikes" placeholder="Bikes"><button>Add</button></form>
      <select id="sailing" size="4"><option>7:10</option><option>9:40</option><option>12:05</option><option>15:30</option></select>
      <div id="deck" tabindex="0">Deck plan</div><textarea id="note" rows="3"></textarea>
      <script>
        window.heard = []; window.added = 0; window.clicks = []
        const held = e => (e.shiftKey ? '+shift' : '') + (e.metaKey ? '+cmd' : '') + (e.altKey ? '+opt' : '') + (e.ctrlKey ? '+ctrl' : '')
        for (const type of ['keydown', 'keypress', 'keyup', 'beforeinput', 'input']) document.addEventListener(type, e => heard.push(type + ' ' + (e.key ?? e.data) + ' ' + (e.code ?? e.inputType) + ' ' + (e.keyCode ?? '') + held(e)), true)
        document.getElementById('form').addEventListener('submit', e => { e.preventDefault(); added += 1 })
        document.getElementById('deck').addEventListener('click', e => clicks.push('deck' + held(e)))
      </script>`)
    const registry = new CapabilityRegistry()
    const window = registry.attachCdp(page)
    const session = new DesktopSession({ registry })
    const centre = async (id: string) => { const [x, y] = await page.evaluate<[number, number]>(`(() => { const r = document.getElementById(${JSON.stringify(id)}).getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2] })()`); return { point: { x, y } } }
    const heard = async () => { const all = await page.evaluate<string[]>('window.heard.splice(0)'); return all }
    const field = (id: string) => page.evaluate<[string, number, number]>(`(() => { const e = document.getElementById(${JSON.stringify(id)}); return [e.value, e.selectionStart, e.selectionEnd] })()`)
    const keys = (...list: string[]) => session.act(agent, { act: 'keys', window, keys: list })
    const type = (text: string) => session.act(agent, { act: 'type', window, text })

    // Typing: every character a keyboard has is a key the page hears, with the input events a framework listens for.
    await session.act(agent, { act: 'type', window, text: 'Ada', target: await centre('who') })
    assert.deepEqual(await field('who'), ['Ada', 3, 3])
    assert.deepEqual(await heard(), [
      'keydown A KeyA 65+shift', 'keypress A KeyA 65+shift', 'beforeinput A insertText ', 'input A insertText ', 'keyup A KeyA 65+shift',
      'keydown d KeyD 68', 'keypress d KeyD 100', 'beforeinput d insertText ', 'input d insertText ', 'keyup d KeyD 68',
      'keydown a KeyA 65', 'keypress a KeyA 97', 'beforeinput a insertText ', 'input a insertText ', 'keyup a KeyA 65',
    ])
    // Tab moves on, and a newline in typed text is the Return key: the form submits, and no newline is left in the field.
    await type('\t2\n')
    assert.deepEqual([await page.evaluate('document.activeElement.id'), await field('bikes'), await page.evaluate('window.added')], ['bikes', ['2', 1, 1], 1])
    await keys('shift+tab')
    assert.equal(await page.evaluate('document.activeElement.id'), 'who')

    // Shortcuts edit as they do under a hand: select all and replace, extend a selection, delete to the start, undo.
    await keys('cmd+a'); await type('Bo Reed')
    assert.deepEqual(await field('who'), ['Bo Reed', 7, 7])
    await keys('left', 'shift+left', 'shift+left')
    assert.deepEqual(await field('who'), ['Bo Reed', 4, 6])
    await keys('opt+left')
    assert.deepEqual(await field('who'), ['Bo Reed', 3, 3], 'a word back')
    await keys('cmd+shift+right')
    assert.deepEqual(await field('who'), ['Bo Reed', 3, 7])
    await keys('delete', 'cmd+left'); await type('Mr ')
    assert.deepEqual(await field('who'), ['Mr Bo ', 3, 3])
    await keys('cmd+right', 'cmd+backspace')
    assert.deepEqual(await field('who'), ['', 0, 0])
    await keys('cmd+z')
    assert.equal((await field('who'))[0], 'Mr Bo ', 'undone')
    await keys('home', 'forwarddelete', 'fn+right', 'backspace')
    assert.equal((await field('who'))[0], 'r Bo')

    // A list moves on arrows.
    await session.act(agent, { act: 'click', window, target: await centre('sailing') })
    await page.evaluate('document.getElementById("sailing").selectedIndex = 0')
    await keys('down', 'down', 'up', 'end')
    assert.equal(await page.evaluate('document.getElementById("sailing").selectedIndex'), 3)

    // A widget that reads keys itself hears names, codes, key codes and what is held, modifiers as keys of their own.
    await heard()
    await session.act(agent, { act: 'keys', window, keys: ['shift+right', 'cmd+b', 'escape', 'f2', 'enter'], target: await centre('deck') })
    assert.deepEqual((await heard()).filter(h => h.startsWith('keydown')), [
      'keydown Shift ShiftLeft 16+shift', 'keydown ArrowRight ArrowRight 39+shift', 'keydown Meta MetaLeft 91+cmd', 'keydown b KeyB 66+cmd',
      'keydown Escape Escape 27', 'keydown F2 F2 113', 'keydown Enter Enter 13',
    ])
    assert.deepEqual(await page.evaluate('window.clicks'), ['deck'])
    await session.act(agent, { act: 'click', window, target: await centre('deck'), mods: ['shift', 'cmd'] })
    assert.deepEqual(await page.evaluate('window.clicks'), ['deck', 'deck+shift+cmd'], 'a shift-command-click is one')

    // Text a US keyboard has no key for is inserted whole, with its input events and no key events; Return is still a key.
    await session.act(agent, { act: 'type', window, text: 'tide\nnaïve \u{1F6A2} ok', target: await centre('note') })
    assert.equal(await page.evaluate('document.getElementById("note").value'), 'tide\nnaïve \u{1F6A2} ok')
    const typed = await heard()
    assert.deepEqual(typed.filter(h => /ï|\u{1F6A2}/u.test(h)), ['beforeinput ï insertText ', 'input ï insertText ', 'beforeinput \u{1F6A2} insertText ', 'input \u{1F6A2} insertText '])
    assert.ok(typed.includes('keydown Enter Enter 13'))

    // A name the grammar does not have is refused whole.
    await heard()
    await assert.rejects(keys('return', 'frobnicate'), refusal('bad_request'))
    assert.deepEqual(await heard(), [])
  } finally {
    await chrome.stop()
  }
})
