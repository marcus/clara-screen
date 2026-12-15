import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { CapabilityRegistry, CdpBackend, countingSent } from '../src/capabilities/index.ts'
import type { HelperEvent, HelperPort, HelperReply, HelperState, WebSocketLike } from '../src/capabilities/index.ts'
import { CdpVlaSurface, untilStopped } from '../src/capabilities/cdp-backend.ts'
import { keyEvents, modifierFlags, parseKeyCombo, parseKeys, typingSteps } from '../src/capabilities/cdp-keys.ts'
import type { PageKeyEvent } from '../src/capabilities/cdp-keys.ts'
import { DesktopSession } from '../src/router/index.ts'
import type { SessionOptions } from '../src/router/index.ts'
import { ScreenRefusal } from '../src/types.ts'
import type { AuditEntry } from '../src/types.ts'
import { headlessChrome, needsChrome } from './headless-chrome.ts'
import { pointerModel } from './pointer-model.ts'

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

/** What a page's scripts run against when the page is not there: a document of these fields. */
function formWorld(fields: ReturnType<typeof field>[]) {
  fields.forEach((f, row) => { f.row = row })
  return {
    document: { querySelectorAll: () => fields, querySelector: () => null },
    getComputedStyle: () => ({ visibility: 'visible', display: 'block' }), innerWidth: 800, innerHeight: 600,
  }
}

/** A connection to a page that is not there: its scripts run here, against that document. */
function formPage(fields: ReturnType<typeof field>[], world: object = formWorld(fields)) {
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

  // By name a credential field is still found, to click or to fill. What comes back holds no value, and says why:
  // an empty text here means a field whose text is withheld, not a field that holds nothing.
  const passphrase = await page.locate({ name: 'Passphrase' })
  assert.deepEqual([passphrase?.x, passphrase?.y, passphrase?.text, passphrase?.secure], [110, 52, '', true])
  assert.equal((await page.locate({ name: 'Repeat it' }))?.secure, true, 'filled or empty')
  // Any other field is found by what it holds, as before, and carries no such word.
  assert.deepEqual([(await page.locate({ text: 'Ada Lark' }))?.text, (await page.locate({ text: '08/31' }))?.y], ['Ada Lark', 262])
  assert.ok(!('secure' in (await page.locate({ text: 'Ada Lark' }))!))
})

test('a box that was a password box stays withheld when the page makes it a text box, for the life of its document', async () => {
  const pass = field({ type: 'password', placeholder: 'Passphrase' }, 'harbour-9-gull')
  const fields = [field({ placeholder: 'Passenger' }, 'Ada Lark'), pass]
  // The document's watcher, as a browser gives one: it is told of every change of a type attribute, with the old value.
  let told: ((changes: { target: object; oldValue: string | null }[]) => void) | undefined
  const watched: unknown[] = []
  const world = Object.assign(formWorld(fields), { MutationObserver: class { constructor(tell: typeof told) { told = tell } observe(...what: unknown[]): void { watched.push(...what) } } })
  const page = formPage(fields, world)
  const read = async (from = page) => (await from.outline()).text.split('\n')
  assert.deepEqual(await read(), ['input "Ada Lark" 10,10 200x24', 'input "Passphrase" secure filled 10,40 200x24'])

  // The switch that shows the password. Nothing in the markup marks the box now, and it was read as a password box.
  pass.type = 'text'
  assert.deepEqual(await read(), ['input "Ada Lark" 10,10 200x24', 'input "Passphrase" secure filled 10,40 200x24'])
  // One watcher, on the document, for the type attribute and what it was. (Its options are made in the page's world.)
  assert.equal(watched[0], world.document)
  assert.deepEqual(JSON.parse(JSON.stringify(watched.slice(1))), [{ subtree: true, attributes: true, attributeFilter: ['type'], attributeOldValue: true }])
  assert.equal(await page.locate({ text: 'harbour-9-gull' }), undefined)
  assert.equal((await page.locate({ name: 'Passphrase' }))?.text, '')
  assert.equal((await page.outline({ query: 'harbour' })).text, '')
  // Emptied, it says so. A box that was a text box all along is read as before.
  pass.value = ''
  assert.equal((await read())[1], 'input "Passphrase" secure empty 10,40 200x24')
  assert.equal((await page.locate({ text: 'Ada Lark' }))?.text, 'Ada Lark')

  // A box the page adds, fills and switches between two reads was never read as a password box. The watcher was
  // told of the switch, so it is withheld all the same. A change from any other type, or on another element, is not one.
  const late = field({ placeholder: 'Desk word' }, 'quiet-7-tern'), berth = field({ placeholder: 'Berth' }, 'B12')
  const note = Object.assign(field({}, ''), { tagName: 'DIV', innerText: 'north pier' })
  fields.push(late, berth, note)
  fields.forEach((f, row) => { f.row = row })
  told!([{ target: late, oldValue: 'PassWord' }, { target: berth, oldValue: 'search' }, { target: berth, oldValue: null }, { target: note, oldValue: 'password' }])
  assert.deepEqual((await read()).slice(2), ['input "Desk word" secure filled 10,70 200x24', 'input "B12" 10,100 200x24', 'div "north pier" 10,130 200x24'])
  assert.equal(watched.length, 2, 'the watcher is set once for a document, however often it is read')

  // What is kept is kept with the document: a second connection to the page, as the next one-shot command makes,
  // withholds the same boxes, and adds no second watcher.
  const second = formPage(fields, world)
  assert.deepEqual((await read(second)).slice(1, 3), ['input "Passphrase" secure empty 10,40 200x24', 'input "Desk word" secure filled 10,70 200x24'])
  assert.equal(await second.locate({ text: 'quiet-7-tern' }), undefined)
  assert.equal(watched.length, 2)
  // And it cannot be taken back: a page script that finds what is kept can neither drop it nor empty it.
  const meddled = runInNewContext(`(() => {
    const key = Symbol.for('clara-screen.credential-fields'), kept = document[key];
    try { delete document[key] } catch (_) {}
    try { document[key] = null } catch (_) {}
    try { kept.has = () => false } catch (_) {}
    return [document[key] === kept, Object.isFrozen(kept), Object.keys(kept).sort().join()];
  })()`, world)
  assert.deepEqual([...meddled], [true, true, 'has,see'], 'what is kept can be added to and asked, and nothing else')
  assert.equal((await read())[2], 'input "Desk word" secure filled 10,70 200x24')

  // Another document starts with nothing kept: a box that was switched before the first read is not known to have
  // been a password box, and prints as the screen shows it. Read once as a password box, it is known from then on.
  const shown = field({ placeholder: 'Passphrase' }, 'harbour-9-gull')
  const other = formPage([shown])
  assert.deepEqual((await other.outline()).text, 'input "harbour-9-gull" 10,10 200x24')
  shown.type = 'password'
  assert.deepEqual((await other.outline()).text, 'input "Passphrase" secure filled 10,10 200x24')
  shown.type = 'text'
  assert.deepEqual((await other.outline()).text, 'input "Passphrase" secure filled 10,10 200x24')
})

/** A document that counts the watchers set on it, and says how many properties its reads have left on it. */
function countedForm() {
  const fields = [field({ placeholder: 'Passenger' }, 'Ada Lark'), field({ type: 'password', placeholder: 'Passphrase' }, 'harbour-9-gull')]
  const count = { made: 0 }
  const world = Object.assign(formWorld(fields), { MutationObserver: class { constructor() { count.made += 1 } observe(): void { /* watching */ } } })
  /** How many watchers the document has, and how many properties under a symbol. */
  const left = () => [count.made, Object.getOwnPropertySymbols(world.document).length]
  /** Five outlines and five searches. */
  const read = async (page: CdpBackend) => { for (let i = 0; i < 5; i++) { await page.outline(); await page.locate({ name: 'Passenger' }) } }
  return { fields, world, left, read, page: formPage(fields, world) }
}

test('a document gets one watcher and one property, however often it is read and by however many connections', async () => {
  const { fields, world, left, read, page } = countedForm()
  for (let i = 0; i < 4; i++) await read(page)
  for (let i = 0; i < 5; i++) await formPage(fields, world).outline()
  assert.deepEqual(left(), [1, 1])
})

test('a read that cannot find again what was kept adds no watcher and leaves nothing: a page that gives a new symbol for the key each time', async () => {
  const { world, left, read, page } = countedForm()
  await page.outline()
  assert.deepEqual(left(), [1, 1])
  runInNewContext('Symbol.for = name => Symbol(name)', world)
  await read(page)
  assert.deepEqual(left(), [1, 1], 'ten more reads, and no watcher and no property more')

  // The same from before the first read: nothing can be kept on this document, so nothing is left on it or watches it.
  const never = countedForm()
  runInNewContext('Symbol.for = name => Symbol(name)', never.world)
  await read(never.page)
  assert.deepEqual(never.left(), [0, 0])
  // Each read still withholds what it finds itself.
  assert.equal((await never.page.outline()).text.split('\n')[1], 'input "Passphrase" secure filled 10,40 200x24')
})

test('a read whose store did not hold adds no watcher: a page whose defineProperty stores nothing', async () => {
  const { world, left, read, page } = countedForm()
  runInNewContext('Object.defineProperty = () => {}', world)
  await read(page)
  assert.deepEqual(left(), [0, 0], 'nothing is kept on this document, so nothing watches it')
  assert.equal((await page.outline()).text.split('\n')[1], 'input "Passphrase" secure filled 10,40 200x24')
})

test('a page that gives another key for each read gets one watcher and one property, and a box it showed since is still withheld', async () => {
  const { fields, world, left, page } = countedForm()
  await page.outline()
  assert.deepEqual(left(), [1, 1])
  // The same key while one read runs, so each read finds its own store again, and another key for the next read,
  // so none finds what the read before it kept.
  runInNewContext(`(() => { let key = Symbol('clara-screen.credential-fields'); Symbol.for = () => key; globalThis.nextKey = () => { key = Symbol('clara-screen.credential-fields') } })()`, world)
  for (let i = 0; i < 10; i++) { runInNewContext('nextKey()', world); await page.outline(); await page.locate({ name: 'Passenger' }) }
  assert.deepEqual(left(), [1, 1], 'twenty more reads, and no watcher and no property more')
  // What the first read kept is found by the property it left, so the box it noted is known whatever key is given.
  fields[1]!.type = 'text'
  runInNewContext('nextKey()', world)
  assert.equal((await page.outline()).text.split('\n')[1], 'input "Passphrase" secure filled 10,40 200x24')
  assert.equal(await page.locate({ text: 'harbour-9-gull' }), undefined)

  // A key that does not carry this tool's name would not be found that way, so nothing is kept under one.
  const nameless = countedForm()
  runInNewContext(`(() => { let key = Symbol(); Symbol.for = () => key; globalThis.nextKey = () => { key = Symbol() } })()`, nameless.world)
  for (let i = 0; i < 5; i++) { runInNewContext('nextKey()', nameless.world); await nameless.page.outline() }
  assert.deepEqual(nameless.left(), [0, 0])
  assert.equal((await nameless.page.outline()).text.split('\n')[1], 'input "Passphrase" secure filled 10,40 200x24')
})

test('a credential field that only a label names is read by the label\'s text', async () => {
  const labelled = (attrs: Record<string, string>, value: string, label: string) => Object.assign(field(attrs, value), { labels: [{ innerText: label }] })
  const page = formPage([
    labelled({ type: 'password' }, 'harbour-9-gull', 'Passphrase'),
    labelled({ autocomplete: 'one-time-code' }, '', 'Code from the desk'),
    labelled({ type: 'password', placeholder: 'Twelve letters or more' }, 'reef-7-wren', 'New passphrase'),
    labelled({}, '', 'Passenger'),
  ])
  assert.deepEqual((await page.outline()).text.split('\n'), [
    'input "Passphrase" secure filled 10,10 200x24',
    'input "Code from the desk" secure empty 10,40 200x24',
    'input "Twelve letters or more" secure filled 10,70 200x24',
    'input "" 10,100 200x24',
  ], 'the label names a credential field that nothing else names; what named a field before still does, and any other field reads as before')
  // The name the outline prints is one its filters take: the whole name, and text in it.
  assert.equal((await page.outline({ exactName: 'Passphrase' })).text, 'input "Passphrase" secure filled 10,10 200x24')
  assert.deepEqual([(await page.outline({ query: 'from the desk' })).total, (await page.outline({ query: 'harbour' })).total], [1, 0])
})

test('autocomplete marks a field with a value of its own and not editable text, and a credential field is not found by the text it began with', async () => {
  // Editable text that carries the attribute is not a field: it has no value, no browser fills it, and what it
  // holds is text on the page. A control the page builds has a value, and is a field like an input.
  const editable = Object.assign(field({ autocomplete: 'current-password' }), { tagName: 'DIV', value: undefined, innerText: 'quiet words' })
  const built = Object.assign(field({ autocomplete: 'current-password', role: 'textbox', placeholder: 'Desk word' }, 'tide-4-kelp'), { tagName: 'FERRY-FIELD' })
  // A text area's first text is in the markup, where a page script reads it as the element's own text.
  const area = Object.assign(field({ autocomplete: 'one-time-code', placeholder: 'Code' }, '162342'), { tagName: 'TEXTAREA', childNodes: [{ nodeType: 3, textContent: '481516' }] })
  const page = formPage([editable, built, area, field({ placeholder: 'Passenger' }, 'Ada Lark')])
  assert.deepEqual((await page.outline()).text.split('\n'), [
    'div "quiet words" 10,10 200x24', 'textbox "Desk word" secure filled 10,40 200x24', 'textarea "Code" secure filled 10,70 200x24', 'input "Ada Lark" 10,100 200x24',
  ])
  assert.deepEqual([(await page.locate({ text: 'quiet words' }))?.tag, (await page.locate({ text: 'quiet words' }))?.text], ['div', 'quiet words'])
  assert.equal(await page.locate({ text: 'tide-4-kelp' }), undefined)
  assert.equal(await page.locate({ text: '481516' }), undefined, 'the text a credential field began with does not find it')
  assert.equal(await page.locate({ text: '162342' }), undefined)
  assert.equal((await page.outline({ query: '481516' })).text, '')
  assert.deepEqual([(await page.locate({ name: 'Code' }))?.tag, (await page.locate({ name: 'Code' }))?.text], ['textarea', ''])
})

test('progress values can be read and located without losing the rest of the page', async () => {
  for (const value of [50, 0]) {
    const bar = Object.assign(field({ role: 'progressbar', title: 'Loading' }), { tagName: 'PROGRESS', value })
    const page = formPage([bar, field({ placeholder: 'Passenger' }, 'Ada Lark')])
    assert.deepEqual((await page.outline()).text.split('\n'), [`progressbar "${value}" 10,10 200x24`, 'input "Ada Lark" 10,40 200x24'])
    assert.equal((await page.locate({ name: 'Loading' }))?.text, String(value))
  }
})

test('a number that a page read prints as an element\'s name finds the element as a target', async () => {
  // A slider the page built: its value is a number, and nothing else names it.
  const slider = Object.assign(field({ role: 'slider' }), { tagName: 'FERRY-SLIDER', value: 50 })
  const page = formPage([field({ placeholder: 'Passenger' }, 'Ada Lark'), slider])
  assert.equal((await page.outline({ exactName: '50' })).text, 'slider "50" 10,40 200x24')
  // The name the read gives is the name a click or a fill is aimed by.
  const found = await page.locate({ name: '50' })
  assert.deepEqual([found?.tag, found?.y, found?.text], ['ferry-slider', 52, '50'])
  assert.equal((await page.locate({ text: '50' }))?.tag, 'ferry-slider')
  // A credential control is not found by the number it holds, as before.
  const code = Object.assign(field({ autocomplete: 'one-time-code', role: 'spinbutton', placeholder: 'Code' }), { tagName: 'FERRY-CODE', value: 737 })
  assert.equal(await formPage([code]).locate({ name: '737' }), undefined)
})

// A control the page builds can keep a value of any type. With a credential autocomplete it is a credential field
// whatever the type: withheld, and no reason for the read of the whole page to fail.
for (const [shape, value, word] of [['a number', 481516, 'filled'], ['an array', ['4', '8', '1'], 'filled'], ['a String object', new String('481516'), 'filled'], ['null', null, 'empty']] as const) {
  test(`a control with a credential autocomplete and ${shape} for its value is withheld, and the page still reads`, async () => {
    const built = Object.assign(field({ autocomplete: 'one-time-code', role: 'textbox', placeholder: 'Code' }), { tagName: 'FERRY-CODE', value })
    const page = formPage([built, field({ placeholder: 'Passenger' }, 'Ada Lark')])
    assert.deepEqual((await page.outline()).text.split('\n'), [`textbox "Code" secure ${word} 10,10 200x24`, 'input "Ada Lark" 10,40 200x24'])
    const found = await page.locate({ name: 'Code' })
    assert.deepEqual([found?.tag, found?.text, found?.secure], ['ferry-code', '', true])
  })
}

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

    // A switch that shows the passphrase makes the box a text box, which this page marks in no way. It was a
    // password box when the page was read, so it stays withheld: in the outline, from a search and from a click.
    await page.evaluate('document.getElementById("pass").type = "text"')
    assert.equal(await page.evaluate('document.getElementById("pass").type'), 'text')
    assert.match((await session.ax(agent, { window, query: 'Passphrase' })).text, /^input "Passphrase" secure filled /)
    assert.equal((await session.ax(agent, { window, query: typed.pass })).text, '')
    assert.equal(await page.locate({ text: typed.pass }), undefined)
    assert.equal((await session.intent(agent, { verb: 'click', window, target: typed.pass, strategy: 'cdp' })).error?.code, 'not_found')
    assert.equal((await page.locate({ selector: '#pass' }))?.text, '')
    // A box the page adds, fills and switches between two reads was never read as a password box. The browser told
    // the watcher of the switch, and it is withheld all the same. One that was a text box all along prints.
    await page.evaluate(`(() => {
      const add = (id, type, placeholder, value) => { const e = document.createElement('input'); Object.assign(e, { id, type, placeholder }); document.forms[0].append(e); e.value = value; return e }
      add('late', 'password', 'Desk word', 'quiet-7-tern').type = 'text'
      add('berth', 'text', 'Berth', 'B12')
    })()`)
    const later = (await session.ax(agent, { window })).text.split('\n').map(line => line.replace(/ \d+,\d+ \d+x\d+$/, ''))
    assert.deepEqual([later[1], ...later.slice(-2)], ['input "Passphrase" secure filled', 'input "Desk word" secure filled', 'input "B12"'])
    // A second connection to the same page, as the next one-shot command makes, withholds the same boxes, and
    // the page cannot take back what is kept.
    const second = new CdpBackend({ wsUrl: page.wsUrl })
    try {
      const again = (await second.outline()).text
      assert.ok(!again.includes(typed.pass) && !again.includes('quiet-7-tern'), again)
      assert.equal(await second.locate({ text: typed.pass }), undefined)
    } finally { second.close() }
    await page.evaluate(`(() => { const key = Symbol.for('clara-screen.credential-fields'); try { delete document[key] } catch (_) {} try { document[key] = null } catch (_) {} const e = document.getElementById('pass'); e.type = 'password'; e.type = 'search' })()`)
    assert.match((await session.ax(agent, { window, query: 'Passphrase' })).text, /^input "Passphrase" secure filled /)

    // A new document, which nobody has read: the owner types and shows the passphrase before the first read. Nothing
    // says that this text box was a password box, so it prints as the screen shows it.
    const unread = await chrome.open(`<!doctype html><title>Ferry booking</title><form><input id="pass" type="password" placeholder="Passphrase"></form>`)
    await unread.send('Runtime.evaluate', { expression: `(() => { const e = document.getElementById('pass'); e.value = 'harbour-9-gull'; e.type = 'text' })()` })
    assert.match((await unread.outline()).text, /^input "harbour-9-gull" /)

    // A document gets one watcher and one property, however often it is read, by this connection or the next one.
    // The page counts them itself, with a watcher class of its own that passes everything on. Once the page gives
    // another symbol for the key each time it is asked, no read can find what was kept, and none adds to either.
    const counted = await chrome.open(`<!doctype html><title>Ferry booking</title>
      <script>window.made = 0; { const Native = MutationObserver; window.MutationObserver = class extends Native { constructor(tell) { super(tell); window.made += 1 } } }</script>
      <form><input id="who" placeholder="Passenger" value="Ada Lark"><input id="pass" type="password" placeholder="Passphrase" value="harbour-9-gull"></form>`)
    const left = () => counted.evaluate(`[window.made, Object.getOwnPropertySymbols(document).filter(s => s.description === 'clara-screen.credential-fields').length]`)
    for (let i = 0; i < 5; i++) { await counted.outline(); await counted.locate({ name: 'Passenger' }) }
    const next = new CdpBackend({ wsUrl: counted.wsUrl })
    try { await next.outline() } finally { next.close() }
    assert.deepEqual(await left(), [1, 1])
    await counted.evaluate('Symbol.for = name => Symbol(name); 0')
    for (let i = 0; i < 5; i++) { await counted.outline(); await counted.locate({ name: 'Passenger' }) }
    assert.deepEqual(await left(), [1, 1])
    // The same key while one read runs and another for the next read: what the first read kept is found by its
    // name, so the document still has one of each, and a box the page has shown since is still withheld.
    await counted.evaluate(`(() => { let key = Symbol('clara-screen.credential-fields'); Symbol.for = () => key; window.nextKey = () => { key = Symbol('clara-screen.credential-fields') } })(); 0`)
    for (let i = 0; i < 5; i++) { await counted.evaluate('nextKey(); 0'); await counted.outline(); await counted.locate({ name: 'Passenger' }) }
    assert.deepEqual(await left(), [1, 1])
    await counted.evaluate('document.getElementById("pass").type = "text"; nextKey(); 0')
    assert.match((await counted.outline()).text.split('\n')[1]!, /^input "Passphrase" secure filled /)

    // A password box that only a label names is read by the label's text. A field that is not one reads as before.
    const odd = await chrome.open(`<!doctype html><title>Ferry booking</title><form>
      <label for="pw">Passphrase</label><input id="pw" type="password">
      <label for="who">Passenger</label><input id="who">
      <div id="note" contenteditable="true" autocomplete="current-password" style="width:200px;height:24px">quiet words</div>
      <textarea id="code" autocomplete="one-time-code" placeholder="Code">481516</textarea>
      <ferry-code id="built" role="textbox" autocomplete="one-time-code" placeholder="Desk code" style="display:block;width:200px;height:24px"></ferry-code></form>`)
    await odd.evaluate('document.getElementById("pw").value = "harbour-9-gull"; document.getElementById("built").value = 162342; 0')
    const named = (await odd.outline()).text.split('\n').map(line => line.replace(/ \d+,\d+ \d+x\d+$/, ''))
    assert.deepEqual(named.slice(0, 4), ['label "Passphrase"', 'input "Passphrase" secure filled', 'label "Passenger"', 'input ""'])
    // Editable text that carries autocomplete is text on the page, not a field: it reads and is found as such.
    // A text area that carries it is a credential field, and the text it began with does not find it. So is a
    // control the page builds, whose value here is a number: it is withheld, and the page still reads.
    assert.deepEqual(named.slice(4), ['div "quiet words"', 'textarea "Code" secure filled', 'textbox "Desk code" secure filled'])
    assert.deepEqual([(await odd.locate({ name: 'Desk code' }))?.text, (await odd.locate({ name: 'Desk code' }))?.secure], ['', true])
    assert.deepEqual([(await odd.locate({ text: 'quiet words' }))?.tag, (await odd.locate({ text: 'quiet words' }))?.text], ['div', 'quiet words'])
    assert.equal(await odd.locate({ text: '481516' }), undefined)
    assert.deepEqual([(await odd.locate({ name: 'Code' }))?.tag, (await odd.locate({ name: 'Code' }))?.text], ['textarea', ''])
    assert.deepEqual([(await odd.locate({ name: 'Code' }))?.secure, (await odd.locate({ selector: '#pw' }))?.secure, (await odd.locate({ selector: '#note' }))?.secure], [true, true, undefined])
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
  // With a point, the keys go where a click put the focus, and the page is asked what is at the point before that click.
  await session.act(agent, { act: 'keys', window, keys: ['escape'], target: { point: { x: 40, y: 30 } } })
  assert.deepEqual(sent.splice(0), ['Runtime.evaluate', 'mouseMoved 40,30 0', 'mousePressed 40,30 0', 'mouseReleased 40,30 0', 'key down Escape Escape 27 0', 'key up Escape Escape 27 0'])

  await session.act(agent, { act: 'type', window, text: '4.5\né' })
  assert.deepEqual(sent.splice(0), ['key char 4 Digit4 52 0 "4"', 'key up 4 Digit4 52 0', 'key char . Period 190 0 "."', 'key up . Period 190 0', 'key char 5 Digit5 53 0 "5"', 'key up 5 Digit5 53 0',
    'key char Enter Enter 13 0 "\\r"', 'key up Enter Enter 13 0', 'insert é'])

  await session.act(agent, { act: 'click', window, target: { point: { x: 40, y: 30 } }, mods: ['shift'] })
  await session.act(agent, { act: 'drag', window, target: { point: { x: 10, y: 10 } }, to: { point: { x: 22, y: 10 } }, mods: ['opt', 'cmd'] })
  await session.act(agent, { act: 'scroll', window, target: { point: { x: 40, y: 30 } }, dy: 1, mods: ['ctrl'] })
  // A click asks the page what is at its point before it presses there.
  assert.deepEqual(sent.splice(0, 4), ['Runtime.evaluate', 'mouseMoved 40,30 8', 'mousePressed 40,30 8', 'mouseReleased 40,30 8'])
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
    if (call.method === 'Page.enable') { queueMicrotask(() => this.emit('message', { data: JSON.stringify({ id: call.id, result: {} }) })); return }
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
  assert.deepEqual(aimed.heard(), [['Runtime.evaluate', 'mouseMoved', 'mousePressed', 'mouseReleased'], []])
  const aimedKeys = acting(thenGone, { reopens: false })
  await assert.rejects(aimedKeys.session.act(agent, { act: 'keys', window: aimedKeys.window, keys: ['escape'], target: { point: { x: 40, y: 30 } } }), partWay('unavailable', {}))
  // With nothing sent at all, the act is safe to send again.
  const unreachable = acting(() => ({}), { opens: false, reopens: false })
  await assert.rejects(unreachable.session.act(agent, { act: 'type', window: unreachable.window, text: 'north pier' }), (error: unknown) => refusal('unavailable')(error) && (error as ScreenRefusal).retryable === true)
})

// Input that a stop ends

test('a stop between the move and press leaves no page button for cleanup to release', async () => {
  for (const button of ['left', 'right'] as const) {
    const { page, sockets, heard } = scriptedPage(() => ({}))
    const surface = new CdpVlaSurface(page, { width: 200, height: 100 }, { drawCursor: false })
    const stop = () => sockets[0]?.sent.length ? new ScreenRefusal('stopped', 'Stopped') : undefined
    await untilStopped(stop, async () => {
      await assert.rejects(surface.applyMouse(10, 20, button === 'left', button === 'right', 0), refusal('stopped'))
      if (surface.mouse.left || surface.mouse.right) await surface.applyMouse(10, 20, false, false, 0)
    })
    assert.deepEqual(heard().flat(), ['mouseMoved'])
    assert.equal(surface.mouse[button], false)
    await surface.close()
    page.close()
  }
})

test('a stopped pointer model releases the held button at its last confirmed page position', async () => {
  for (const button of ['left', 'right'] as const) {
    const { page, sockets, heard } = scriptedPage(() => ({}))
    const surface = new CdpVlaSurface(page, { width: 200, height: 100 }, { drawCursor: false })
    await surface.applyMouse(10, 20, button === 'left', button === 'right', 0)
    const stop = () => new ScreenRefusal('stopped', 'Stopped')
    await untilStopped(stop, async () => {
      await assert.rejects(surface.applyMouse(30, 40, button === 'left', button === 'right', 0), refusal('stopped'))
      const released = await surface.applyMouse(50, 60, false, false, 0)
      assert.ok(released.has(button))
    })
    assert.deepEqual(heard().flat(), ['mouseMoved', 'mousePressed', 'mouseReleased'])
    const last = sockets[0]!.sent.at(-1)!.params
    assert.deepEqual([last.x, last.y, last.button, surface.mouse[button]], [10, 20, button, false])
    await surface.close()
    page.close()
  }
})

test('input to a page ends at a stop: what would press, type or scroll next is not written, what lets go is, and the refusal is the stop with what went out', async () => {
  const stop = (): ScreenRefusal => new ScreenRefusal('stopped', 'The user stopped Agent A', { retryable: false, detail: { reason: 'agent_stopped' } })
  /** The stop comes once the page has been sent `n` calls. */
  const after = (n: number, sockets: PageSocket[]) => () => (sockets[0]?.sent.length ?? 0) >= n ? stop() : undefined
  const stoppedWith = (sent: Record<string, unknown> = {}) => (error: unknown) => {
    assert.ok(error instanceof ScreenRefusal, String(error))
    assert.deepEqual([error.code, error.message, error.retryable, error.detail], ['stopped', 'The user stopped Agent A', false, { reason: 'agent_stopped', ...sent }])
    return true
  }
  const run = async (n: number, input: (page: CdpBackend) => Promise<unknown>) => {
    const { page, sockets, heard } = scriptedPage(() => ({}))
    const ended = await untilStopped(after(n, sockets), () => input(page)).then(() => undefined, (error: unknown) => error)
    return { ended, heard: heard()[0] ?? [], sent: sockets[0]?.sent }
  }

  // Text: the stop is asked about before each character, and a key that is down when it comes still comes up.
  for (const [n, heard] of [[4, ['down n', 'up n', 'down o', 'up o']], [3, ['down n', 'up n', 'down o', 'up o']]] as const) {
    const typed = await run(n, page => page.type('north pier'))
    assert.ok(stoppedWith({ method: KEY, typedChars: 2 })(typed.ended), `stopped after ${n}`)
    assert.deepEqual(typed.heard, heard, `stopped after ${n}`)
  }
  const inserted = await run(2, page => page.type('aé\u{1F6A2}b'))
  assert.ok(stoppedWith({ method: 'Input.insertText', typedChars: 1 })(inserted.ended))
  assert.deepEqual(inserted.heard, ['down a', 'up a'])
  // A chord: its modifier comes up, and it does not count as sent. One whose key was down is finished, and the next is not begun.
  const chord = await run(1, page => page.keys(['cmd+shift+s', 'tab']))
  assert.ok(stoppedWith({ method: KEY, combosSent: 0 })(chord.ended))
  assert.deepEqual(chord.heard, ['down Meta', 'up Meta'])
  const second = await run(3, page => page.keys(['cmd+shift+s', 'tab']))
  assert.ok(stoppedWith({ method: KEY, combosSent: 1 })(second.ended))
  assert.deepEqual(second.heard, ['down Meta', 'down Shift', 'down s', 'up s', 'up Shift', 'up Meta'])
  // Nothing had gone out: the refusal is the stop as it is.
  for (const input of [(page: CdpBackend) => page.keys(['cmd+s']), (page: CdpBackend) => page.type('north pier'), (page: CdpBackend) => page.insertText('x'), (page: CdpBackend) => page.wheel(40, 30, 0, 40),
    (page: CdpBackend) => page.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 1, y: 1 }] }), (page: CdpBackend) => page.send('Input.synthesizeTapGesture', { x: 1, y: 1 })]) {
    const none = await run(0, input)
    assert.ok(stoppedWith()(none.ended))
    assert.deepEqual(none.heard, [])
  }

  // The pointer: a press is not begun, and a button that is down comes up. With no press out, the refusal is the stop as it is.
  const unpressed = await run(1, page => page.click(40, 30))
  assert.ok(stoppedWith()(unpressed.ended))
  assert.deepEqual(unpressed.heard, ['mouseMoved'])
  const clicked = await run(2, page => page.click(40, 30))
  assert.deepEqual([clicked.ended, clicked.heard], [undefined, ['mouseMoved', 'mousePressed', 'mouseReleased']])
  // One click of two went out: the refusal says that the button went down and came up once.
  const twice = await run(2, page => page.click(40, 30, { count: 2 }))
  assert.ok(stoppedWith({ pressesSent: 1, releasesSent: 1 })(twice.ended))
  assert.deepEqual(twice.heard, ['mouseMoved', 'mousePressed', 'mouseReleased'])
  // A drag lets go where the pointer last was, short of where it was going, and says that it pressed and let go.
  const dragged = await run(3, page => page.drag({ x: 10, y: 10 }, { x: 22, y: 10 }, { steps: 2 }))
  assert.ok(stoppedWith({ pressesSent: 1, releasesSent: 1 })(dragged.ended))
  assert.deepEqual(dragged.heard, ['mouseMoved', 'mousePressed', 'mouseMoved', 'mouseReleased'])
  assert.equal(dragged.sent?.at(-1)?.params.x, 16)
  // The page opens a dialog as the button comes up there. The stop is what ended the drag, and the refusal is the
  // stop: this is not a drag that went out whole with a dialog after it.
  const dropped = dialogAt(mouseEvent('mouseReleased'))
  const pointed = () => dropped.socket.sent.filter(m => m.method === 'Input.dispatchMouseEvent').length
  const cut = await untilStopped(() => pointed() >= 3 ? stop() : undefined, () => dropped.page.drag({ x: 10, y: 10 }, { x: 22, y: 10 }, { steps: 2 })).then(() => undefined, (error: unknown) => error)
  assert.ok(stoppedWith({ pressesSent: 1, releasesSent: 1 })(cut))
  assert.deepEqual([inputTo(dropped.socket), dropped.page.dialog], [['mouseMoved', 'mousePressed', 'mouseMoved', 'mouseReleased'], SAVED])
  // What reads the page, and what only moves the pointer or lets go, is never asked.
  const reads = await run(0, async page => { await page.send('Runtime.evaluate', { expression: '1' }); await page.mouse('mouseMoved', 1, 1); await page.mouse('mouseReleased', 1, 1); await page.send(KEY, { type: 'keyUp', key: 'a' }); await page.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }) })
  assert.deepEqual([reads.ended, reads.heard], [undefined, ['Runtime.evaluate', 'mouseMoved', 'mouseReleased', 'up a', 'Input.dispatchTouchEvent']])

  // A cancel says of itself that the same call may be made again. That holds while nothing it counts has gone out:
  // once a character, a combination or a press has, the call is not one to make again whole, and says what went out.
  const cancelAfter = async (n: number, input: (page: CdpBackend) => Promise<unknown>) => {
    const { page, sockets, heard } = scriptedPage(() => ({}))
    const cancelled = () => (sockets[0]?.sent.length ?? 0) >= n ? new ScreenRefusal('stopped', 'The client cancelled this call', { retryable: true, detail: { reason: 'cancelled' } }) : undefined
    const error = await untilStopped(cancelled, () => input(page)).then(() => undefined, (thrown: unknown) => thrown)
    assert.ok(error instanceof ScreenRefusal, String(error))
    return [error.code, error.retryable, error.detail, heard()[0] ?? []]
  }
  assert.deepEqual(await cancelAfter(2, page => page.type('north pier')), ['stopped', false, { reason: 'cancelled', method: KEY, typedChars: 1 }, ['down n', 'up n']])
  assert.deepEqual(await cancelAfter(3, page => page.keys(['cmd+shift+s', 'tab'])), ['stopped', false, { reason: 'cancelled', method: KEY, combosSent: 1 }, ['down Meta', 'down Shift', 'down s', 'up s', 'up Shift', 'up Meta']])
  assert.deepEqual(await cancelAfter(2, page => page.click(40, 30, { count: 2 })), ['stopped', false, { reason: 'cancelled', pressesSent: 1, releasesSent: 1 }, ['mouseMoved', 'mousePressed', 'mouseReleased']])
  assert.deepEqual(await cancelAfter(3, page => page.drag({ x: 10, y: 10 }, { x: 22, y: 10 }, { steps: 2 })), ['stopped', false, { reason: 'cancelled', pressesSent: 1, releasesSent: 1 }, ['mouseMoved', 'mousePressed', 'mouseMoved', 'mouseReleased']])
  assert.deepEqual(await cancelAfter(1, page => page.keys(['cmd+shift+s', 'tab'])), ['stopped', true, { reason: 'cancelled', method: KEY, combosSent: 0 }, ['down Meta', 'up Meta']])
  assert.deepEqual(await cancelAfter(1, page => page.click(40, 30)), ['stopped', true, { reason: 'cancelled' }, ['mouseMoved']])
  assert.deepEqual(await cancelAfter(0, page => page.type('north pier')), ['stopped', true, { reason: 'cancelled' }, []])
  // With no stop to ask about, and outside such a call, everything goes out as before.
  const free = scriptedPage(() => ({}))
  await untilStopped(() => undefined, () => free.page.type('ok'))
  await free.page.type('ok')
  assert.deepEqual(free.heard(), [['down o', 'up o', 'down k', 'up k', 'down o', 'up o', 'down k', 'up k']])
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

// JavaScript dialogs

type Sent = { id: number; method: string; params: Record<string, any> }

/** A DevTools socket that is not there: replies are scripted, events are pushed, and everything sent is remembered. */
class DialogSocket implements WebSocketLike {
  sent: Sent[] = []
  /** What to answer a call with. Undefined leaves it unanswered, as a page held by a dialog does. `{ error }` is the browser refusing the call. */
  respond: (message: Sent) => unknown = () => ({})
  private listeners: Record<string, ((event: any) => void)[]> = {}
  addEventListener(type: string, listener: (event: any) => void): void {
    (this.listeners[type] ??= []).push(listener)
    if (type === 'open') queueMicrotask(() => this.emit('open', {}))
  }
  private emit(type: string, event: unknown): void { for (const l of this.listeners[type] ?? []) l(event) }
  private unanswered: number[] = []
  send(data: string): void {
    const message = JSON.parse(data) as Sent
    this.sent.push(message)
    const result = this.respond(message)
    if (result === undefined) this.unanswered.push(message.id)
    else queueMicrotask(() => this.emit('message', { data: JSON.stringify({ id: message.id, ...(result !== null && typeof result === 'object' && 'error' in result ? { error: result.error } : { result }) }) }))
  }
  /** The page is let go: what was waiting on it is answered. */
  release(): void { for (const id of this.unanswered.splice(0)) this.emit('message', { data: JSON.stringify({ id, result: {} }) }) }
  /** The page says something of its own accord. */
  event(method: string, params: Record<string, unknown> = {}): void { this.emit('message', { data: JSON.stringify({ method, params }) }) }
  close(): void { queueMicrotask(() => this.emit('close', {})) }
  /** What was sent since the last look, by method, with the mouse event's kind. */
  calls(): string[] { return this.sent.splice(0).map(m => m.method === 'Input.dispatchMouseEvent' ? m.params.type : m.method) }
}

/** A page whose button raises a dialog when the mouse comes up on it, and goes on when the dialog is answered. */
function dialogPage(dialog: Record<string, unknown> = { type: 'confirm', message: 'Cancel the booking?' }, options: { then?: Record<string, unknown> } = {}) {
  const socket = new DialogSocket()
  let open = false
  let next = options.then
  socket.respond = m => {
    if (m.method === 'Page.handleJavaScriptDialog') {
      open = false
      queueMicrotask(() => { socket.event('Page.javascriptDialogClosed', { result: m.params.accept, userInput: m.params.promptText ?? '' }); if (next) { open = true; socket.event('Page.javascriptDialogOpening', next); next = undefined } })
      return {}
    }
    if (open) return undefined
    if (m.method === 'Input.dispatchMouseEvent' && m.params.type === 'mouseReleased') { open = true; queueMicrotask(() => socket.event('Page.javascriptDialogOpening', dialog)); return undefined }
    if (m.method === 'Runtime.evaluate') {
      const asked = String(m.params.expression)
      return { result: { value: asked.includes('"selector"') ? { x: 60, y: 22, frame: { x: 0, y: 12, width: 120, height: 20 } }
        : asked.startsWith('[innerWidth,') ? [800, 600, 1] : asked.includes('location.href') ? ['Ferry booking', 'https://ferry.example/book'] : 'button "Cancel booking" 10,10 120x24' } }
    }
    if (m.method === 'Page.captureScreenshot') return { data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64') }
    return {}
  }
  const page = new CdpBackend({ wsUrl: 'ws://page/1', bundle: 'com.example.harbor', title: 'Ferry booking', webSocket: () => socket })
  return { socket, page }
}

const SAVED = { type: 'alert', message: 'Saved' }

/**
 * A page that opens a dialog at one piece of input of the test's choosing, and answers nothing after it. That input
 * is written and still waiting when the dialog opens, as input that raises one is. With `between`, the page answers
 * it first and the dialog opens with nothing waiting on the page, as one that a timer raises does.
 */
function dialogAt(at: (m: Sent) => boolean, { between = false } = {}) {
  const socket = new DialogSocket()
  let open = false
  socket.respond = m => {
    if (m.method === 'Page.handleJavaScriptDialog') { open = false; queueMicrotask(() => socket.event('Page.javascriptDialogClosed', { result: m.params.accept })); return {} }
    if (open) return undefined
    if (!m.method.startsWith('Input.') || !at(m)) return onePage(m)
    open = true
    queueMicrotask(() => { if (between) socket.release(); socket.event('Page.javascriptDialogOpening', SAVED) })
    return undefined
  }
  const page = new CdpBackend({ wsUrl: 'ws://page/1', bundle: 'com.example.harbor', title: 'Ferry booking', webSocket: () => socket })
  return { socket, page }
}
/** The nth mouse event of a kind, and the key-down of a key, for `dialogAt`. */
const mouseEvent = (type: string, nth = 1) => { let seen = 0; return (m: Sent) => m.params.type === type && ++seen === nth }
const keyDown = (key: string) => (m: Sent) => m.method === 'Input.dispatchKeyEvent' && m.params.key === key && m.params.type !== 'keyUp'
/** The input a page was sent, a word or two for each call. */
const inputTo = (socket: DialogSocket) => brief(socket.sent).filter(call => !/^(Runtime|Page)\./.test(call))

/** The refusal of a call that a dialog kept from the page: nothing was sent, and the same call will be refused again. */
const notSent = (dialog: Record<string, unknown> = SAVED) => (error: unknown) => {
  assert.ok(error instanceof ScreenRefusal, String(error))
  assert.deepEqual([error.code, error.retryable, error.detail], ['dialog_open', false, { reason: 'not_sent', dialog }])
  return true
}
/** The refusal of an act that a dialog ended part-way: the dialog, not to be sent again, with what went out before it. */
const endedPartWay = (sent: Record<string, unknown>, dialog: Record<string, unknown> = SAVED) => (error: unknown) => {
  assert.ok(error instanceof ScreenRefusal, String(error))
  assert.deepEqual([error.code, error.retryable, error.detail], ['dialog_open', false, { reason: 'delivery_unknown', dialog, ...sent }])
  assert.match(error.message, /until it is answered: act dialog with name accept or dismiss(, and text to fill it in)?\. It opened part-way through this act, which is not one to send again whole: detail says what went out before it, and the rest was not sent\. Answer the dialog, then read the page$/)
  return true
}

test('a dialog ends the act that raised it, holds everything else off the page, and is answered over the same connection', async () => {
  const { socket, page } = dialogPage()
  await page.viewport()
  assert.deepEqual(socket.calls(), ['Page.enable', 'Runtime.evaluate'], 'page events are on before anything else is asked: a dialog is seen when it opens')

  // A click whose release raises the dialog went out whole: it ends there, says what it wrote, and does not wait on the page.
  assert.deepEqual(await page.click(60, 22), { pressesSent: 1, releasesSent: 1 })
  assert.deepEqual(socket.calls(), ['mouseMoved', 'mousePressed', 'mouseReleased'])
  assert.deepEqual(page.dialog, { type: 'confirm', message: 'Cancel the booking?' })

  // Nothing else is sent to a page that cannot answer. The refusal says that nothing went, that the same call will
  // be refused again, and what to do.
  for (const blocked of [() => page.evaluate('1'), () => page.click(1, 1), () => page.type('x'), () => page.keys('return'), () => page.screenshot(), () => page.outline(), () => page.send('Page.reload')]) {
    await assert.rejects(blocked(), (error: unknown) => {
      assert.ok(error instanceof ScreenRefusal, String(error))
      assert.deepEqual([error.code, error.retryable, error.detail], ['dialog_open', false, { reason: 'not_sent', dialog: { type: 'confirm', message: 'Cancel the booking?' } }])
      assert.match(error.message, /the page is showing a JavaScript confirm: "Cancel the booking\?"\. Nothing else reaches the page until it is answered: act dialog with name accept or dismiss$/)
      return true
    })
  }
  assert.deepEqual((await page.health()).detail?.dialog, { type: 'confirm', message: 'Cancel the booking?' })
  assert.deepEqual(socket.calls(), [])

  assert.deepEqual(await page.answerDialog(false), { type: 'confirm', message: 'Cancel the booking?' })
  assert.deepEqual(socket.sent.map(m => [m.method, m.params.accept ?? m.params.expression]), [['Page.handleJavaScriptDialog', false], ['Runtime.evaluate', '0']], 'answered, then the page is given until it answers again')
  assert.equal(page.dialog, undefined)
  await assert.rejects(page.answerDialog(true), refusal('bad_request'))

  // A read that was waiting when a dialog opened ends there too. It is not said to have raised it, and it sent nothing.
  socket.respond = m => { if (m.method === 'Runtime.evaluate') { queueMicrotask(() => socket.event('Page.javascriptDialogOpening', { type: 'alert', message: 'Sailing 9:40 is full' })); return undefined } return {} }
  await assert.rejects(page.evaluate('document.title'), (error: unknown) => refusal('dialog_open')(error) && (error as ScreenRefusal).detail?.raised === undefined && (error as ScreenRefusal).detail?.reason === 'not_sent')
  assert.deepEqual(page.dialog, { type: 'alert', message: 'Sailing 9:40 is full' })

  // Closing on an open dialog sends nothing: an answer is input, and a connection does not know who may send it.
  socket.calls()
  page.close()
  assert.deepEqual(socket.sent, [])
  assert.equal(page.dialog, undefined)
})

test('a dialog raised by a chord releases the held keys and ends the sequence', async () => {
  const { socket, page } = dialogPage()
  socket.respond = m => {
    if (m.params.key === 's' && m.params.type !== 'keyUp') {
      queueMicrotask(() => socket.event('Page.javascriptDialogOpening', { type: 'alert', message: 'Saved' }))
      return undefined
    }
    return {}
  }
  // The chord went out and the Return after it did not: the refusal says so, and the same sequence is not one to send again.
  await assert.rejects(page.keys('cmd+s, return'), endedPartWay({ combosSent: 1 }))
  assert.equal(page.dialog?.message, 'Saved')
  assert.deepEqual(brief(socket.sent), ['Page.enable', 'down Meta', 'down s', 'up s', 'up Meta'])
  page.close()
})

test('input that a dialog ends went out whole, in part or not at all, and says which: a click by its presses and releases, text and keys by their counts', async () => {
  // A click. The pointer's move there presses nothing: a dialog that opens under it, from a hover or a timer, leaves the click unsent.
  const hover = dialogAt(mouseEvent('mouseMoved'))
  await assert.rejects(hover.page.click(60, 22), notSent())
  assert.deepEqual(inputTo(hover.socket), ['mouseMoved'])
  // The button went down and the dialog opened: it does not come up while the dialog shows.
  const down = dialogAt(mouseEvent('mousePressed'))
  await assert.rejects(down.page.click(60, 22), endedPartWay({ pressesSent: 1, releasesSent: 0 }))
  assert.deepEqual(inputTo(down.socket), ['mouseMoved', 'mousePressed'])
  // Down and up is the whole click, whatever opened the dialog.
  assert.deepEqual(await dialogAt(mouseEvent('mouseReleased')).page.click(60, 22), { pressesSent: 1, releasesSent: 1 })
  // One click of a double click, with the second still waiting to go or with nothing waiting on the page at all.
  for (const between of [false, true]) {
    const double = dialogAt(mouseEvent('mouseReleased'), { between })
    await assert.rejects(double.page.click(60, 22, { count: 2 }), endedPartWay({ pressesSent: 1, releasesSent: 1 }), `between ${between}`)
    assert.deepEqual(inputTo(double.socket), ['mouseMoved', 'mousePressed', 'mouseReleased'], `between ${between}`)
  }
  // A drag whose button is down when the dialog opens.
  const dragged = dialogAt(mouseEvent('mouseMoved', 3))
  await assert.rejects(dragged.page.drag({ x: 10, y: 10 }, { x: 90, y: 10 }, { steps: 4 }), endedPartWay({ pressesSent: 1, releasesSent: 0 }))
  assert.deepEqual(inputTo(dragged.socket), ['mouseMoved', 'mousePressed', 'mouseMoved', 'mouseMoved'])
  // A scroll is one piece of input: written, it went out.
  await dialogAt(mouseEvent('mouseWheel')).page.wheel(60, 22, 0, 120)

  // Typed text: the characters whose key went down before the dialog, the key that was down let go.
  for (const between of [false, true]) {
    const second = dialogAt(keyDown('o'), { between })
    await assert.rejects(second.page.type('north', { confirm: true }), endedPartWay({ typedChars: 2 }), `between ${between}`)
    assert.deepEqual(inputTo(second.socket), ['down n', 'up n', 'down o', 'up o'], `between ${between}`)
  }
  // All of the text and no Return is not the text confirmed.
  await assert.rejects(dialogAt(keyDown('h')).page.type('north', { confirm: true }), endedPartWay({ typedChars: 5 }))
  // The Return went down: all of it went out.
  const confirmed = dialogAt(keyDown('Enter'))
  assert.deepEqual(await confirmed.page.type('north', { confirm: true }), { typedChars: 5, confirmed: 'return' })
  assert.deepEqual(inputTo(confirmed.socket).slice(-3), ['up h', 'down Enter', 'up Enter'])
  // With no Return asked for, the last character is all of it.
  assert.deepEqual(await dialogAt(keyDown('h')).page.type('north'), { typedChars: 5 })
  // Text that is put in whole counts by its characters, a ship as one.
  await assert.rejects(dialogAt(m => m.method === 'Input.insertText').page.type('aé\u{1F6A2}b'), endedPartWay({ typedChars: 3 }))

  // Key combinations: those whose key went down.
  const chord = dialogAt(keyDown('s'))
  await assert.rejects(chord.page.keys(['tab', 'cmd+s', 'return']), endedPartWay({ combosSent: 2 }))
  assert.deepEqual(inputTo(chord.socket), ['down Tab', 'up Tab', 'down Meta', 'down s', 'up s', 'up Meta'])
  // A modifier that went down without its key is no combination, and is let go.
  const held = dialogAt(keyDown('Meta'))
  await assert.rejects(held.page.keys(['tab', 'cmd+s']), endedPartWay({ combosSent: 1 }))
  assert.deepEqual(inputTo(held.socket), ['down Tab', 'up Tab', 'down Meta', 'up Meta'])
  // The key of the last combination: the sequence is whole.
  assert.deepEqual(await dialogAt(keyDown('s')).page.keys(['tab', 'cmd+s']), { combosSent: 2 })

  // Input that is sent by itself, as a pointer model sends it, was written when the dialog opened: it may have
  // arrived, may be what raised the dialog, and says so. Nothing knows which.
  const lone = dialogAt(mouseEvent('mousePressed'))
  await assert.rejects(lone.page.mouse('mousePressed', 60, 22, { button: 'left', buttons: 1, clickCount: 1 }), (error: unknown) => {
    assert.ok(error instanceof ScreenRefusal, String(error))
    assert.deepEqual([error.code, error.retryable, error.detail], ['dialog_open', false, { reason: 'delivery_unknown', dialog: SAVED, raised: true }])
    return true
  })
})

test('a prompt is accepted with the text given, or with what it held, and one dialog can follow another', async () => {
  const prompt = { type: 'prompt', message: 'Passenger name', defaultPrompt: 'Ada' }
  const answer = async (accept: boolean, text?: string) => {
    const { socket, page } = dialogPage(prompt)
    await page.click(60, 22)
    assert.deepEqual(page.dialog, { type: 'prompt', message: 'Passenger name', defaultPrompt: 'Ada' })
    await page.answerDialog(accept, text)
    return socket.sent.find(m => m.method === 'Page.handleJavaScriptDialog')!.params
  }
  assert.deepEqual(await answer(true, 'Bo Reed'), { accept: true, promptText: 'Bo Reed' })
  assert.deepEqual(await answer(true), { accept: true, promptText: 'Ada' }, 'as when a person presses OK')
  assert.deepEqual(await answer(true, ''), { accept: true, promptText: '' })
  assert.deepEqual(await answer(false, 'ignored'), { accept: false })

  const { page } = dialogPage({ type: 'alert', message: 'Saved' }, { then: { type: 'beforeunload', message: '' } })
  await page.click(60, 22)
  assert.deepEqual(await page.answerDialog(true), { type: 'alert', message: 'Saved' })
  assert.deepEqual(page.dialog, { type: 'beforeunload', message: '' }, 'the answer comes back once the page has gone on, here to its next dialog')
  assert.deepEqual(await page.answerDialog(false), { type: 'beforeunload', message: '' })
  assert.equal(page.dialog, undefined)
})

test('a page held since before the connection says so in under two seconds, and takes what the browser itself answers', async () => {
  const socket = new DialogSocket()
  // A dialog was already open: the page answers nothing of its own, the enabling of its events included.
  socket.respond = m => m.method === 'Page.reload' ? {} : undefined
  const page = new CdpBackend({ wsUrl: 'ws://page/1', webSocket: () => socket, stallMs: 40, timeoutMs: 5_000 })
  const started = Date.now()
  const held = await page.evaluate('1').then(() => undefined, (error: unknown) => error as ScreenRefusal)
  assert.deepEqual([held?.code, held?.retryable, held?.detail?.reason], ['timeout', true, 'page_not_answering'])
  assert.match(held!.message, /^the page is not answering DevTools\. It may be busy for a moment, so try again\. .* answer that one in the browser window, or reload the page \(cdp Page\.reload\)$/)
  assert.ok(Date.now() - started < 1_000, 'not the ten seconds of a call that is simply never answered')
  assert.deepEqual(socket.calls(), ['Page.enable'], 'the call itself was not sent')
  // Still held, the next call is refused again, and sooner: the page was asked once more and given a moment.
  await assert.rejects(page.evaluate('1'), refusal('timeout'))
  assert.deepEqual(socket.calls(), ['Page.enable'])
  await assert.rejects(page.keys('cmd+s'), (error: unknown) => error instanceof ScreenRefusal && error.code === 'timeout' && error.retryable === true && error.detail?.reason === 'page_not_answering')
  assert.deepEqual(socket.calls(), ['Page.enable'])
  await page.send('Page.reload')
  assert.deepEqual(socket.calls(), ['Page.enable', 'Page.reload'], 'what the browser answers is sent without waiting on the page')
  // Let go, the page answers what was waiting on it and the next call goes through: the refusal was not for good.
  socket.respond = m => m.method === 'Runtime.evaluate' ? { result: { value: 2 } } : {}
  socket.release()
  assert.equal(await page.evaluate('1 + 1'), 2)
  assert.deepEqual(socket.calls(), ['Runtime.evaluate'])
  page.close()
})

/** A desktop with one real browser window, for a page bound to it. Its person can stop an agent, or everything. */
class OneWindow implements HelperPort {
  hello = { helper_version: '1.0.0', grants: { ax: true, screen: true }, armed: true, locked: false }
  private listeners = new Set<(event: HelperEvent) => void>()
  state(): HelperState { return { connected: true, socket: 'memory', hello: this.hello } }
  onEvent(listener: (event: HelperEvent) => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  /** What the helper tells every client. */
  emit(event: HelperEvent): void { for (const listener of this.listeners) listener(event) }
  /** The stop key: the helper says so in what it tells a client that connects, and tells the ones that are connected. */
  stopAll(): void { this.hello = { ...this.hello, armed: false }; this.emit({ event: 'stop_key', reason: 'key' }) }
  async request(op: string): Promise<HelperReply> {
    if (op === 'hello') return this.hello
    if (op === 'windows') return { windows: [{ window: 7, pid: 1, bundle: 'com.example.harbor', app: 'Harbor', title: 'Ferry booking', frame: { x: 0, y: 0, width: 800, height: 600 }, onscreen: true }] }
    if (op === 'lease') return { lease: 'L1', expires_ms: 60_000 }
    return {}
  }
}

/** The same desktop as a command finds it that has not spoken to the helper yet: what the helper says is known once it is asked. */
class Unasked extends OneWindow {
  private asked = false
  state(): HelperState { return this.asked ? super.state() : { connected: false, socket: 'memory' } }
  async connect(): Promise<boolean> { this.asked = true; return true }
}

/** What a page with one button answers: where the button is, the size of the page, its title and address, its outline. */
const onePage = (call: PageCall): unknown => {
  if (call.method === 'Page.captureScreenshot') return { data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64') }
  if (call.method !== 'Runtime.evaluate') return {}
  const asked = String(call.params.expression)
  return { result: { value: asked.includes('"selector"') ? { x: 60, y: 22, frame: { x: 0, y: 12, width: 120, height: 20 } }
    : asked.startsWith('[innerWidth,') ? [800, 600, 1] : asked.includes('location.href') ? ['Ferry booking', 'https://ferry.example/book'] : 'button "Book" 10,10 120x24' } }
}

test('a cancelled direct page input stops after connection and before writing', async () => {
  const cancel = new AbortController()
  const { page, heard } = scriptedPage(onePage)
  const registry = new CapabilityRegistry({ helper: new OneWindow() })
  const window = registry.attachCdp(page)
  const session = new DesktopSession({ registry, userActive: () => false })
  const send = page.send.bind(page)
  page.send = async (method, params, reply) => {
    if (method === KEY) cancel.abort()
    return send(method, params, reply)
  }
  try {
    await assert.rejects(session.during(() => session.cdp(agent, {
      window, method: KEY, params: { type: 'keyDown', key: 'a' },
    }), cancel.signal), (error: unknown) => error instanceof ScreenRefusal && error.detail?.reason === 'cancelled')
    assert.ok(!heard().flat().includes('down a'))
  } finally { await session.close() }
})

test('typed text on a page has the native route\'s limit, counted as it counts, and is refused before the click that aims it', async () => {
  const input = (calls: string[]) => calls.filter(call => /^(mouse|down |up |insert )/.test(call))
  // What a type of a text says, and how many pieces of input the page heard for it.
  const typed = async (text: string) => {
    const { page, heard } = scriptedPage(() => ({}))
    const refused = await page.type(text).then(() => undefined, (error: unknown) => error as ScreenRefusal)
    return { refused, said: [refused?.code, refused?.retryable, refused?.detail, input(heard().flat()).length] }
  }
  const over = ['bad_request', false, { reason: 'text_too_long', limit: 10_000 }, 0], whole = (heard: number) => [undefined, undefined, undefined, heard]
  const long = 'a'.repeat(10_001)
  const refused = await typed(long)
  assert.deepEqual(refused.said, over)
  assert.equal(refused.refused!.message, 'text is at most 10000 characters in one act, on a page as in a window; send a longer text in parts, each a type of its own, or whole with intent set_field and strategy cdp, which puts it in place of what the field holds and presses no key')
  assert.deepEqual((await typed('a'.repeat(10_000))).said, whole(20_000))
  // A line break written as two is one character, and so is a family of four, which goes in as one insert.
  const family = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}'
  assert.deepEqual([(await typed('\r\n'.repeat(10_000))).said, (await typed('\r\n'.repeat(10_001))).said], [whole(20_000), over])
  assert.deepEqual([(await typed(family.repeat(10_000))).said, (await typed(family.repeat(10_001))).said], [whole(1), over])
  // An act that aims its text with a click is refused before the click: nothing went to the page.
  const aimed = scriptedPage(onePage)
  const registry = new CapabilityRegistry()
  const window = registry.attachCdp(aimed.page)
  const session = new DesktopSession({ registry })
  try {
    const held = await session.act(agent, { act: 'type', window, target: { point: { x: 60, y: 22 } }, text: long }).then(() => undefined, (error: unknown) => error as ScreenRefusal)
    assert.deepEqual([held?.code, held?.retryable, held?.sent, held?.detail?.reason, input(aimed.heard().flat()).length], ['bad_request', false, false, 'text_too_long', 0])
  } finally { await session.close() }
})

test('a stop reaches input in flight on a page: text ends at its next character and a click before its press, for Stop on the agent, the stop key and a cancel', async () => {
  const kinds = [['Stop on the agent', 'agent_stopped', false], ['the stop key', 'all_stopped', false], ['a cancel', 'cancelled', true]] as const
  for (const [how, reason] of kinds) {
    const desk = new OneWindow()
    const cancel = new AbortController()
    const stopNow = (): void => { if (how === 'Stop on the agent') desk.emit({ event: 'agent_stop', agent: agent.id, leases: [] }); else if (how === 'the stop key') desk.stopAll(); else cancel.abort() }
    // A page with no window of its own, which the helper never hears of. Text is typed where a click put the
    // focus, and the stop comes as the page takes the third character: its key comes up, and the fourth is not
    // sent. The refusal is the stop, with the click and how much of the text went out. With that much out the act
    // is not one to send again whole, and a cancel, which says of itself that its call may be made again, says so too.
    let keys = 0
    const { page, heard } = scriptedPage(call => { if (call.method === KEY && ++keys === 5) stopNow(); return onePage(call) })
    const registry = new CapabilityRegistry({ helper: desk })
    const window = registry.attachCdp(page)
    const session = new DesktopSession({ registry, userActive: () => false })
    await assert.rejects(session.during(() => session.act(agent, { act: 'type', window, text: 'north pier', target: { point: { x: 60, y: 22 } } }), cancel.signal), (error: unknown) => {
      assert.ok(error instanceof ScreenRefusal, `${how}: ${String(error)}`)
      assert.deepEqual([error.code, error.retryable, error.detail], ['stopped', false, { reason, method: KEY, typedChars: 3, pressesSent: 1, releasesSent: 1 }], how)
      assert.equal(error.sent, true, how)
      assert.doesNotMatch(error.message, /may have reached the page/, how)
      return true
    })
    assert.deepEqual(heard().flat().filter(call => !/^(Runtime|Page)\./.test(call)), ['mouseMoved', 'mousePressed', 'mouseReleased', 'down n', 'up n', 'down o', 'up o', 'down r', 'up r'], how)
    await session.close()
  }
  for (const [how, reason, retryable] of kinds.slice(0, 2)) {
    const desk = new OneWindow()
    const stopNow = (): void => { if (how === 'Stop on the agent') desk.emit({ event: 'agent_stop', agent: agent.id, leases: [] }); else desk.stopAll() }
    const { page, heard } = scriptedPage(call => { if (call.method === 'Input.dispatchMouseEvent' && call.params.type === 'mouseMoved') stopNow(); return onePage(call) })
    const registry = new CapabilityRegistry({ helper: desk })
    const window = registry.attachCdp(page)
    const session = new DesktopSession({ registry, userActive: () => false })
    const input = () => heard().flat().filter(call => !/^(Runtime|Page)\./.test(call))
    // An intent's route over DevTools: the stop comes as the pointer moves to the button, and the press is not sent.
    // The pointer moved and nothing was pressed, so no input went out, and the intent says so beside a stop that is
    // not one to send again.
    const routed = await session.intent(agent, { verb: 'click', window, target: { selector: '#book' }, strategy: 'cdp' })
    assert.deepEqual([routed.ok, routed.error?.code, routed.error?.retryable, routed.error?.detail?.reason, routed.triedBackends, input()], [false, 'stopped', retryable, reason, ['cdp'], ['mouseMoved']], how)
    assert.equal(routed.sent, false, how)
    // And nothing of that caller reaches the page afterwards, by an act, a DevTools method or an intent.
    const code = (run: Promise<unknown>) => run.then(() => 'ok', (error: unknown) => error instanceof ScreenRefusal ? `${error.code} ${error.detail?.reason}` : String(error))
    assert.deepEqual([
      await code(session.act(agent, { act: 'click', window, target: { point: { x: 60, y: 22 } } })), await code(session.act(agent, { act: 'type', window, text: 'x' })),
      await code(session.cdp(agent, { window, method: 'Page.navigate', params: { url: 'https://ferry.example/' } })), await code(session.cdp(agent, { window, method: 'Input.insertText', params: { text: 'x' } })),
      (await session.intent(agent, { verb: 'click', window, target: { selector: '#book' } })).error?.code,
    ], [...Array(4).fill(`stopped ${reason}`), 'stopped'], how)
    assert.deepEqual([input(), heard().flat().includes('Page.navigate')], [['mouseMoved'], false], how)
    await session.close()
  }
  // An intent's route that had clicked a field when the stop came: the text is not put in, and the refusal says that
  // the click went out, which makes the intent one not to send again whole.
  const desk = new OneWindow()
  const { page, heard } = scriptedPage(call => { if (call.method === 'Input.dispatchMouseEvent' && call.params.type === 'mouseReleased') desk.emit({ event: 'agent_stop', agent: agent.id, leases: [] }); return onePage(call) })
  const registry = new CapabilityRegistry({ helper: desk })
  const window = registry.attachCdp(page)
  const session = new DesktopSession({ registry, userActive: () => false })
  const set = await session.intent(agent, { verb: 'set_field', window, target: { selector: '#name' }, text: 'Bo Reed', strategy: 'cdp' })
  assert.deepEqual([set.ok, set.error?.code, set.error?.retryable, set.error?.detail, heard().flat().filter(call => !/^(Runtime|Page)\./.test(call))],
    [false, 'stopped', false, { reason: 'agent_stopped', pressesSent: 1, releasesSent: 1, typedChars: 0 }, ['mouseMoved', 'mousePressed', 'mouseReleased']])
  assert.equal(set.sent, true, 'the click went out')
  await session.close()
  // A scroll that looks for text, stopped as the page takes its first step: the step moved the page, the next is not
  // sent, and the refusal says how many went out.
  const far = new OneWindow()
  const list = scriptedPage(call => { if (call.method === 'Input.dispatchMouseEvent' && call.params.type === 'mouseWheel') far.emit({ event: 'agent_stop', agent: agent.id, leases: [] }); return onePage(call) })
  const shelf = new CapabilityRegistry({ helper: far })
  const looking = new DesktopSession({ registry: shelf, userActive: () => false })
  const sought = await looking.intent(agent, { verb: 'scroll_until', window: shelf.attachCdp(list.page), targetText: 'Sailing 21:10', strategy: 'cdp' })
  assert.deepEqual([sought.ok, sought.error?.code, sought.error?.retryable, sought.error?.detail, list.heard().flat().filter(call => !/^(Runtime|Page)\./.test(call))],
    [false, 'stopped', false, { reason: 'agent_stopped', steps: 1 }, ['mouseWheel']])
  assert.equal(sought.sent, true, 'the first step of the wheel went out')
  await looking.close()
})

test('a lease that its caller gives back, or that ends in another way, ends input in flight on a page as a stop does, and what the page hears next is the next caller\'s alone', async () => {
  const other = { id: 'agent-b', name: 'Agent B' }
  const input = (heard: () => string[][]): string[] => heard().flat().filter(call => !/^(Runtime|Page)\./.test(call))
  const cut = ['mouseMoved', 'mousePressed', 'mouseReleased', 'down n', 'up n', 'down o', 'up o', 'down r', 'up r']
  // How the lease goes while the page takes the third character of a text, and what the call says of it: `released`
  // for its caller's own release, by name or of everything, and `lease_ended` for any other end, with which it was.
  const kinds = [
    ['a release of the window', { reason: 'released' }, /^This caller gave back window -?\d+ while this call was using it, which ended the call there\./],
    ['a release of everything', { reason: 'released' }, /^This caller gave back window -?\d+ while this call was using it/],
    ['the end of its session', { reason: 'lease_ended', ended: 'caller_ended' }, /^This caller no longer holds window -?\d+: its lease ended while this call was using it/],
    ['its term running out', { reason: 'lease_ended', ended: 'expired' }, /^This caller no longer holds window -?\d+: its lease ended while this call was using it/],
  ] as const
  for (const [how, why, words] of kinds) {
    let keys = 0
    const end = (): void => {
      if (how === 'a release of the window') void session.release(agent, window)
      else if (how === 'a release of everything') void session.end(agent, 'released')
      else if (how === 'the end of its session') void session.end(agent)
      // As the table ends a lease whose term ran out while another caller waited for the page.
      else session.leases.end(window, 'expired')
    }
    // A page with no window of its own, which the helper never hears of, so nothing but this session ends input to
    // it. Text is typed where a click put the focus, and the lease goes as the page takes the third character: its
    // key comes up, and the fourth is not sent. With the click and three characters out the act is not one to send
    // again, though a call whose lease went says of itself that it can be made again.
    const { page, heard } = scriptedPage(call => { if (call.method === KEY && ++keys === 5) end(); return onePage(call) })
    const registry = new CapabilityRegistry({ helper: new OneWindow() })
    const window = registry.attachCdp(page)
    const session = new DesktopSession({ registry, userActive: () => false })
    const error = await session.act(agent, { act: 'type', window, text: 'north pier', target: { point: { x: 60, y: 22 } } }).then(() => undefined, (thrown: unknown) => thrown)
    assert.ok(error instanceof ScreenRefusal, `${how}: ${String(error)}`)
    assert.deepEqual([error.code, error.retryable, error.detail], ['not_held', false, { ...why, method: KEY, typedChars: 3, pressesSent: 1, releasesSent: 1 }], how)
    assert.equal(error.sent, true, how)
    assert.match(error.message, words, how)
    assert.doesNotMatch(error.message, /may have reached the page/, how)
    assert.deepEqual([input(heard), session.leases.get(window)], [cut, undefined], how)
    // The page is the next caller's now, and nothing of the text that was cut goes in between its input.
    await session.act(other, { act: 'type', window, text: 'x' })
    assert.deepEqual([input(heard), session.leases.get(window)?.caller.id], [[...cut, 'down x', 'up x'], other.id], how)
    await session.close()
  }

  // A click that the release finds before its press: the pointer moved and nothing was pressed. Nothing went out, so
  // the call says that it can be made again, and made again it takes the lease and clicks.
  {
    let once = true
    const { page, heard } = scriptedPage(call => {
      if (once && call.method === 'Input.dispatchMouseEvent' && call.params.type === 'mouseMoved') { once = false; void session.release(agent, window) }
      return onePage(call)
    })
    const registry = new CapabilityRegistry({ helper: new OneWindow() })
    const window = registry.attachCdp(page)
    const session = new DesktopSession({ registry, userActive: () => false })
    const click = { act: 'click', window, target: { point: { x: 60, y: 22 } } } as const
    const refused = await session.act(agent, click).then(() => undefined, (thrown: unknown) => thrown)
    assert.ok(refused instanceof ScreenRefusal, String(refused))
    assert.deepEqual([refused.code, refused.retryable, refused.detail?.reason, refused.sent, input(heard)], ['not_held', true, 'released', false, ['mouseMoved']])
    await session.act(agent, click)
    assert.deepEqual([input(heard), session.leases.get(window)?.caller.id], [['mouseMoved', 'mouseMoved', 'mousePressed', 'mouseReleased'], agent.id])
    await session.close()
  }

  // An intent's route over DevTools that had clicked a field when the release came: the text is not put in, and the
  // refusal says that the click went out, which makes the intent one not to send again whole.
  {
    const { page, heard } = scriptedPage(call => { if (call.method === 'Input.dispatchMouseEvent' && call.params.type === 'mouseReleased') void session.release(agent, window); return onePage(call) })
    const registry = new CapabilityRegistry({ helper: new OneWindow() })
    const window = registry.attachCdp(page)
    const session = new DesktopSession({ registry, userActive: () => false })
    const set = await session.intent(agent, { verb: 'set_field', window, target: { selector: '#name' }, text: 'Bo Reed', strategy: 'cdp' })
    assert.deepEqual([set.ok, set.error?.code, set.error?.retryable, set.error?.detail, set.triedBackends, input(heard)],
      [false, 'not_held', false, { reason: 'released', pressesSent: 1, releasesSent: 1, typedChars: 0 }, ['cdp'], ['mouseMoved', 'mousePressed', 'mouseReleased']])
    assert.equal(set.sent, true, 'the click went out')
    await session.close()
  }

  // An intent whose route had only moved the pointer: nothing went out, and the intent can be made again, whether
  // its caller gave everything back or the lease ended with its caller's session.
  for (const [how, reason] of [['a release of everything', 'released'], ['the end of its session', 'lease_ended']] as const) {
    let once = true
    const { page, heard } = scriptedPage(call => {
      if (once && call.method === 'Input.dispatchMouseEvent' && call.params.type === 'mouseMoved') { once = false; void (how === 'a release of everything' ? session.end(agent, 'released') : session.end(agent)) }
      return onePage(call)
    })
    const registry = new CapabilityRegistry({ helper: new OneWindow() })
    const window = registry.attachCdp(page)
    const session = new DesktopSession({ registry, userActive: () => false })
    const routed = await session.intent(agent, { verb: 'click', window, target: { selector: '#book' }, strategy: 'cdp' })
    assert.deepEqual([routed.ok, routed.error?.code, routed.error?.retryable, routed.error?.detail?.reason, routed.sent, routed.triedBackends, input(heard)],
      [false, 'not_held', true, reason, false, ['cdp'], ['mouseMoved']], how)
    const again = await session.intent(agent, { verb: 'click', window, target: { selector: '#book' }, strategy: 'cdp' })
    assert.deepEqual([again.ok, input(heard)], [true, ['mouseMoved', 'mouseMoved', 'mousePressed', 'mouseReleased']], how)
    await session.close()
  }

  // A DevTools method sent by its name is asked about before it is written, whatever the method: a lease that
  // went while the call connected to the page keeps it from the page.
  for (const [how, reason, ended] of [['a release of the window', 'released', undefined], ['the end of its session', 'lease_ended', 'caller_ended']] as const) {
    const { page, heard } = scriptedPage(onePage)
    const registry = new CapabilityRegistry({ helper: new OneWindow() })
    const window = registry.attachCdp(page)
    const session = new DesktopSession({ registry, userActive: () => false })
    const send = page.send.bind(page)
    page.send = async (method, params, reply) => {
      if (method === 'Page.navigate') void (how === 'a release of the window' ? session.release(agent, window) : session.end(agent))
      return send(method, params, reply)
    }
    const refused = await session.cdp(agent, { window, method: 'Page.navigate', params: { url: 'https://ferry.example/' } }).then(() => undefined, (thrown: unknown) => thrown)
    assert.ok(refused instanceof ScreenRefusal, `${how}: ${String(refused)}`)
    assert.deepEqual([refused.code, refused.retryable, refused.detail?.reason, refused.detail?.ended, heard().flat().includes('Page.navigate')], ['not_held', true, reason, ended, false], how)
    await session.close()
  }
})

test('a stop that ends a drag on a page once its button is down says that the button went down and came up, and the drag is not one to send again', async () => {
  const drag = { act: 'drag', target: { point: { x: 10, y: 10 } }, to: { point: { x: 130, y: 10 } } } as const
  const run = async (how: 'Stop on the agent' | 'a cancel', when: (call: PageCall) => boolean) => {
    const desk = new OneWindow()
    const cancel = new AbortController()
    const { page, sockets } = scriptedPage(call => {
      if (when(call)) { if (how === 'a cancel') cancel.abort(); else desk.emit({ event: 'agent_stop', agent: agent.id, leases: [] }) }
      return onePage(call)
    })
    const registry = new CapabilityRegistry({ helper: desk })
    const session = new DesktopSession({ registry, userActive: () => false })
    const error = await session.during(() => session.act(agent, { ...drag, window: registry.attachCdp(page) }), cancel.signal).then(() => undefined, (thrown: unknown) => thrown)
    await session.close()
    assert.ok(error instanceof ScreenRefusal, `${how}: ${String(error)}`)
    return [error.code, error.retryable, error.sent, error.detail, sockets[0]!.sent.filter(call => call.method === 'Input.dispatchMouseEvent').map(call => `${call.params.type} ${call.params.x}`)]
  }
  const mouse = (type: string, buttons: number, nth: number) => { let seen = 0; return (call: PageCall) => call.method === 'Input.dispatchMouseEvent' && call.params.type === type && call.params.buttons === buttons && ++seen === nth }
  // The stop comes as the page takes the fourth move with the button down, at 50 of the way from 10 to 130. The
  // button comes up there: a shorter drag than was asked for, which the refusal says went out.
  const short = ['mouseMoved 10', 'mousePressed 10', 'mouseMoved 20', 'mouseMoved 30', 'mouseMoved 40', 'mouseMoved 50', 'mouseReleased 50']
  assert.deepEqual(await run('Stop on the agent', mouse('mouseMoved', 1, 4)), ['stopped', false, true, { reason: 'agent_stopped', pressesSent: 1, releasesSent: 1 }, short])
  // A cancel says of itself that its call may be made again. Not this one: the page has had a drag of it.
  assert.deepEqual(await run('a cancel', mouse('mouseMoved', 1, 4)), ['stopped', false, true, { reason: 'cancelled', pressesSent: 1, releasesSent: 1 }, short])
  // One that comes as the pointer moves to where the drag starts, before the button goes down, wrote no press: it is
  // the cancel as it is, and it says that no input went out.
  assert.deepEqual(await run('a cancel', mouse('mouseMoved', 0, 1)), ['stopped', true, false, { reason: 'cancelled' }, ['mouseMoved 10']])
})

test('the session reports a dialog on the act that raised it, lists it, refuses the page until it is answered, and counts the answer as input', async () => {
  const { socket, page } = dialogPage()
  const registry = new CapabilityRegistry()
  const window = registry.attachCdp(page)
  const session = new DesktopSession({ registry })
  const code = (run: Promise<unknown>) => run.then(() => 'ok', (error: unknown) => error instanceof ScreenRefusal ? error.code : String(error))
  const dialog = { type: 'confirm', message: 'Cancel the booking?' }

  const click = await session.act(agent, { act: 'click', window, target: { point: { x: 60, y: 22 } } })
  assert.deepEqual(click, { methodUsed: 'cdp', raw: {}, dialog, pressesSent: 1, releasesSent: 1, sent: true })
  // Listed with the page, which keeps the title and the size it last gave.
  assert.deepEqual(await session.windows(agent), [{ window, frame: { x: 0, y: 0, width: 800, height: 600 }, bundle: 'com.example.harbor', app: 'CDP page', title: 'Ferry booking', dialog, onScreen: true }])

  socket.calls()
  assert.deepEqual([
    await code(session.act(agent, { act: 'type', window, text: 'x' })), await code(session.act(agent, { act: 'type', window, text: 'x', target: { point: { x: 1, y: 1 } }, confirm: true })),
    await code(session.act(agent, { act: 'keys', window, keys: ['return'] })), await code(session.act(agent, { act: 'click', window, target: { point: { x: 1, y: 1 } } })),
    await code(session.ax(agent, { window })), await code(session.look(agent, { window })), await code(session.cdp(agent, { window, method: 'Runtime.evaluate', params: { expression: '1' } })),
  ], Array(7).fill('dialog_open'))
  const refused = await session.intent(agent, { verb: 'click', window, target: { selector: '#cancel' } })
  assert.deepEqual([refused.ok, refused.error?.code, refused.triedBackends, refused.dialog], [false, 'dialog_open', ['cdp'], dialog])
  assert.deepEqual(socket.calls(), [], 'none of it reached the page')

  // Answering is input: a rule that keeps hands off the browser keeps them off its dialogs.
  for (const [rule, expected] of [['look', 'look_only'], ['prompt', 'approval_unavailable'], ['hidden', 'hidden_app']] as const) {
    const strict = new DesktopSession({ registry, policy: { bundles: { 'com.example.harbor': rule } } })
    assert.equal(JSON.stringify(await strict.health()).includes(dialog.message), false)
    assert.equal(await code(strict.act(agent, { act: 'dialog', window, name: 'accept' })), expected, rule)
  }
  assert.equal(await code(session.act(agent, { act: 'dialog', window, name: 'yes' })), 'bad_request')
  assert.equal(await code(session.act(agent, { act: 'dialog', window })), 'bad_request')
  assert.equal(await code(session.act(agent, { act: 'dialog', window, name: 'accept', method: 'foreground' })), 'bad_request', 'nothing is taken to the front for it')
  assert.deepEqual(socket.calls(), [])

  const answered = await session.act(agent, { act: 'dialog', window, name: 'dismiss' })
  assert.deepEqual(answered, { methodUsed: 'cdp', raw: {}, answered: { ...dialog, accepted: false }, sent: true })
  assert.deepEqual((await session.windows(agent))[0]?.dialog, undefined)
  assert.equal(await code(session.act(agent, { act: 'dialog', window, name: 'dismiss' })), 'bad_request', 'there is none to answer now')

  // An act of several parts ends where the dialog opens: here at the click that aims the text, with nothing typed
  // after it. That is not the text typed, so the act is refused, and says that the click went out and the text did not.
  socket.calls()
  await assert.rejects(session.act(agent, { act: 'type', window, target: { point: { x: 60, y: 22 } }, text: 'Bo Reed', confirm: true }), endedPartWay({ pressesSent: 1, releasesSent: 1, typedChars: 0 }, dialog))
  assert.deepEqual(socket.calls(), ['Runtime.evaluate', 'mouseMoved', 'mousePressed', 'mouseReleased'])
  await page.answerDialog(true)
  await assert.rejects(session.act(agent, { act: 'keys', window, target: { point: { x: 60, y: 22 } }, keys: ['return'] }), endedPartWay({ pressesSent: 1, releasesSent: 1, combosSent: 0 }, dialog))
  assert.deepEqual(socket.calls().filter(c => c !== 'Runtime.evaluate' && c !== 'Page.handleJavaScriptDialog'), ['mouseMoved', 'mousePressed', 'mouseReleased'])
  await page.answerDialog(false)

  // A raw call that raises a dialog ends there, with no reply to wait for, and the window lists the dialog.
  const usual = socket.respond
  socket.respond = m => { if (m.method === 'Page.navigate') { queueMicrotask(() => socket.event('Page.javascriptDialogOpening', { type: 'beforeunload', message: '' })); return undefined } return usual(m) }
  assert.equal(await session.cdp(agent, { window, method: 'Page.navigate', params: { url: 'https://ferry.example/' } }), undefined)
  assert.deepEqual((await session.windows(agent))[0]?.dialog, { type: 'beforeunload', message: '' })
  // An intent that raises one succeeds and says so.
  await page.answerDialog(false)
  const raise = dialogPage({ type: 'alert', message: 'Sailing 9:40 is full' })
  const second = new CapabilityRegistry()
  const other = second.attachCdp(raise.page)
  const raised = await new DesktopSession({ registry: second }).intent(agent, { verb: 'click', window: other, target: { selector: '#book' } })
  assert.deepEqual([raised.ok, raised.backendUsed, raised.dialog], [true, 'cdp', { type: 'alert', message: 'Sailing 9:40 is full' }])

  // A page bound to a real window: the dialog shows on that window's line, and a window with no page has none to answer.
  const bound = dialogPage()
  const desktop = new CapabilityRegistry({ helper: new OneWindow() })
  desktop.attachCdp(bound.page, { window: 7 })
  const native = new DesktopSession({ registry: desktop, userActive: () => false })
  assert.deepEqual((await native.intent(agent, { verb: 'click', window: 7, target: { selector: '#cancel' }, strategy: 'cdp' })).dialog, dialog)
  assert.deepEqual((await native.windows(agent)).map(w => [w.window, w.dialog]), [[7, dialog]])
  assert.deepEqual((await native.act(agent, { act: 'dialog', window: 7, name: 'accept' })).answered, { ...dialog, accepted: true }, 'whichever method the act names')
  desktop.detachCdp(7)
  const none = await native.act(agent, { act: 'dialog', window: 7, name: 'accept' }).then(() => undefined, (error: unknown) => error as ScreenRefusal)
  assert.deepEqual([none?.code, /press its button$/.test(none?.message ?? '')], ['bad_request', true])
})

test('an act that a dialog ends says how far it got: whole beside the dialog, in part as a refusal with what went out, and not at all as an act that was not sent', async () => {
  const at = { point: { x: 60, y: 22 } }
  const lines = (trail: AuditEntry[]) => acts(trail).map(([effect, reason]) => [effect, reason])

  // The dialog opens as the pointer moves to the button, before any press: a hover handler raised it, or a timer.
  // The click was not sent, and neither the act nor an intent says that it was.
  const hover = watched(dialogAt(mouseEvent('mouseMoved')))
  await assert.rejects(hover.session.act(agent, { act: 'click', window: hover.window, target: at }), notSent())
  assert.deepEqual([inputTo(hover.socket), lines(hover.trail)], [['mouseMoved'], [['refused', 'dialog_open: not_sent']]])
  const named = watched(dialogAt(mouseEvent('mouseMoved')))
  const routed = await named.session.intent(agent, { verb: 'click', window: named.window, target: { selector: '#book' } })
  assert.deepEqual([routed.ok, routed.error?.code, routed.error?.retryable, routed.error?.detail?.reason, routed.dialog, inputTo(named.socket)], [false, 'dialog_open', false, 'not_sent', SAVED, ['mouseMoved']])
  assert.deepEqual(named.trail.filter(e => e.event === 'intent.result').map(e => e.effect), ['failed'])

  // One click of two: refused with what went out, and the trail says that input did.
  const double = watched(dialogAt(mouseEvent('mouseReleased')))
  await assert.rejects(double.session.act(agent, { act: 'click', window: double.window, target: at, count: 2 }), endedPartWay({ pressesSent: 1, releasesSent: 1 }))
  assert.deepEqual(lines(double.trail), [['refused', 'dialog_open: delivery_unknown']])
  // A drag whose button is down when the dialog opens: the page takes no release while it shows, and the act says that none went.
  const pulled = watched(dialogAt(mouseEvent('mouseMoved', 3)))
  await assert.rejects(pulled.session.act(agent, { act: 'drag', window: pulled.window, target: { point: { x: 10, y: 10 } }, to: { point: { x: 90, y: 10 } } }), endedPartWay({ pressesSent: 1, releasesSent: 0 }))
  assert.deepEqual(inputTo(pulled.socket), ['mouseMoved', 'mousePressed', 'mouseMoved', 'mouseMoved'])

  // Text aimed by a click, with a Return after it. The reply tells a field that holds two letters from a form that was sent.
  const typing = (when: (m: Sent) => boolean) => {
    const made = watched(dialogAt(when))
    return { ...made, typed: made.session.act(agent, { act: 'type', window: made.window, target: at, text: 'Bo Reed', confirm: true }) }
  }
  const aim = { pressesSent: 1, releasesSent: 1 }
  await assert.rejects(typing(mouseEvent('mouseReleased')).typed, endedPartWay({ ...aim, typedChars: 0 }))
  await assert.rejects(typing(keyDown('o')).typed, endedPartWay({ ...aim, typedChars: 2 }))
  await assert.rejects(typing(keyDown('d')).typed, endedPartWay({ ...aim, typedChars: 7 }))
  const sent = typing(keyDown('Enter'))
  assert.deepEqual(await sent.typed, { methodUsed: 'cdp', raw: {}, dialog: SAVED, ...aim, typedChars: 7, confirmed: 'return', sent: true })
  assert.deepEqual(lines(sent.trail), [['ok', undefined]])

  // Three key combinations, the second of which a dialog ends.
  const keys = watched(dialogAt(keyDown('s')))
  await assert.rejects(keys.session.act(agent, { act: 'keys', window: keys.window, keys: ['tab', 'cmd+s', 'return'] }), endedPartWay({ combosSent: 2 }))
  // All of them, and a scroll, which is one piece of input.
  const all = watched(dialogAt(keyDown('s')))
  assert.deepEqual(await all.session.act(agent, { act: 'keys', window: all.window, keys: ['tab', 'cmd+s'] }), { methodUsed: 'cdp', raw: {}, dialog: SAVED, combosSent: 2, sent: true })
  const wheel = watched(dialogAt(mouseEvent('mouseWheel')))
  assert.deepEqual(await wheel.session.act(agent, { act: 'scroll', window: wheel.window, target: at, dy: 3 }), { methodUsed: 'cdp', raw: {}, dialog: SAVED, sent: true })

  // An intent's route over DevTools can be several pieces of input too. A field is clicked and then given its text:
  // a dialog that the click raises keeps the text out, and the intent says that the click went out and the text did not.
  const form = watched(dialogAt(mouseEvent('mouseReleased')))
  const set = await form.session.intent(agent, { verb: 'set_field', window: form.window, target: { selector: '#name' }, text: 'Bo Reed', strategy: 'cdp' })
  assert.deepEqual([set.ok, set.error?.code, set.error?.retryable, set.error?.detail, set.dialog, inputTo(form.socket)],
    [false, 'dialog_open', false, { reason: 'delivery_unknown', dialog: SAVED, pressesSent: 1, releasesSent: 1, typedChars: 0 }, SAVED, ['mouseMoved', 'mousePressed', 'mouseReleased']])
  // A scroll that looks for text: the step that went out moved the page, and the dialog kept it from being read after.
  const list = watched(dialogAt(mouseEvent('mouseWheel')))
  const sought = await list.session.intent(agent, { verb: 'scroll_until', window: list.window, targetText: 'Sailing 21:10', strategy: 'cdp' })
  assert.deepEqual([sought.ok, sought.error?.code, sought.error?.retryable, sought.error?.detail, inputTo(list.socket)], [false, 'dialog_open', false, { reason: 'delivery_unknown', dialog: SAVED, steps: 1 }, ['mouseWheel']])
  // With a dialog open before either begins, nothing went out, and each says so.
  for (const verb of ['set_field', 'scroll_until'] as const) {
    const open = watched(dialogAt(() => false))
    await open.session.ax(agent, { window: open.window })
    open.socket.event('Page.javascriptDialogOpening', SAVED)
    const refused = await open.session.intent(agent, verb === 'set_field' ? { verb, window: open.window, target: { selector: '#name' }, text: 'Bo Reed', strategy: 'cdp' } : { verb, window: open.window, targetText: 'Sailing 21:10', strategy: 'cdp' })
    assert.deepEqual([refused.ok, refused.error?.code, refused.error?.detail, inputTo(open.socket)], [false, 'dialog_open', { reason: 'not_sent', dialog: SAVED }, []], verb)
  }

  // A read that was waiting when the dialog opened is refused as any read is while it is open, and is not said to have raised it.
  const socket = new DialogSocket()
  socket.respond = m => {
    // The page says its title and its size, and a dialog opens while its outline is being read.
    if (m.method !== 'Runtime.evaluate' || /^\[innerWidth,|location\.href/.test(String(m.params.expression))) return onePage(m)
    queueMicrotask(() => socket.event('Page.javascriptDialogOpening', SAVED))
    return undefined
  }
  const reading = watched({ socket, page: new CdpBackend({ wsUrl: 'ws://page/1', bundle: 'com.example.harbor', title: 'Ferry booking', webSocket: () => socket }) })
  await assert.rejects(reading.session.ax(agent, { window: reading.window }), notSent())
})

test('a stop that comes before the answer to a dialog is written holds the answer back', async () => {
  const desk = new OneWindow()
  const made = dialogPage()
  const registry = new CapabilityRegistry({ helper: desk })
  const window = registry.attachCdp(made.page)
  const session = new DesktopSession({ registry, userActive: () => false })
  await session.act(agent, { act: 'click', window, target: { point: { x: 60, y: 22 } } })
  made.socket.calls()
  // The act is under way, with its lease, when the person stops the agent: the answer has not been written yet.
  const send = made.page.send.bind(made.page)
  made.page.send = async (method, params, reply) => {
    if (method === 'Page.handleJavaScriptDialog') desk.emit({ event: 'agent_stop', agent: agent.id, leases: [] })
    return send(method, params, reply)
  }
  await assert.rejects(session.act(agent, { act: 'dialog', window, name: 'accept' }), (error: unknown) => error instanceof ScreenRefusal && error.code === 'stopped' && error.detail?.reason === 'agent_stopped')
  assert.deepEqual([made.socket.calls(), made.page.dialog], [[], { type: 'confirm', message: 'Cancel the booking?' }])
  await session.close()
})

// A dialog that is open as its caller leaves

const SIGN_OUT = { type: 'confirm', message: 'You will be signed out. Stay signed in?' }
/** The `screen.act` lines of an audit trail, each as its effect, its reason and its detail. */
const acts = (trail: AuditEntry[]) => trail.filter(e => e.event === 'screen.act').map(e => [e.effect, e.reason, e.detail])
/** A session on one page with no window of its own, and what it writes to its audit trail. */
function watched(made = dialogPage(), options: Partial<SessionOptions> = {}) {
  const registry = new CapabilityRegistry()
  const window = registry.attachCdp(made.page)
  const trail: AuditEntry[] = []
  return { ...made, registry, window, trail, session: new DesktopSession({ registry, audit: { record: entry => { trail.push(entry) } }, ...options }) }
}
const code = (run: Promise<unknown>) => run.then(() => 'ok', (error: unknown) => error instanceof ScreenRefusal ? error.code : String(error))

test('closing the connection to a page answers no dialog: where a rule keeps a caller from sending input, the page is sent nothing', async () => {
  for (const [rule, policy, refused] of [
    ['a look rule', { bundles: { 'com.example.harbor': 'look' } }, 'look_only'],
    ['a prompt rule with nobody to ask', { bundles: { 'com.example.harbor': 'prompt' } }, 'approval_unavailable'],
    ['the readonly profile', { defaultProfile: 'readonly' }, 'policy_denied'],
  ] as const) {
    const { socket, registry, window, session } = watched(dialogPage(), { policy })
    // A read is allowed, and with it the connection watches the page. Then the page asks something by itself.
    assert.equal(await code(session.ax(agent, { window })), 'ok', rule)
    socket.event('Page.javascriptDialogOpening', SIGN_OUT)
    assert.equal(await code(session.act(agent, { act: 'dialog', window, name: 'accept' })), refused, rule)
    socket.calls()
    // What a command does as it ends, and a server as it stops.
    await session.close()
    registry.detachCdp(window)
    assert.deepEqual(socket.calls(), [], rule)
  }
})

test('a caller that leaves dismisses the dialog it may answer, says which, and leaves the act on the audit trail', async () => {
  const dialog = { type: 'confirm', message: 'Cancel the booking?' }
  const dismissal = (window: number, type: string) => ['ok', undefined, { window, act: 'dialog', methodUsed: 'cdp', answer: 'dismiss', dialog: type, onExit: true }]

  // Its own click raised it.
  const own = watched()
  await own.session.act(agent, { act: 'click', window: own.window, target: { point: { x: 60, y: 22 } } })
  own.socket.calls()
  assert.deepEqual(await own.session.leaveDialogs(agent), { dismissed: [{ window: own.window, ...dialog }], left: [] })
  assert.deepEqual(own.socket.calls(), ['Page.handleJavaScriptDialog', 'Runtime.evaluate'], 'answered, and the page given until it answers again')
  assert.deepEqual(acts(own.trail).slice(1), [dismissal(own.window, 'confirm')])
  assert.equal(JSON.stringify(own.trail).includes(dialog.message), false, 'the trail holds the kind of dialog, not what it said')
  // Asked again, as the runtime asks once more when it closes: nothing is open, nothing is sent, nothing is said twice.
  assert.deepEqual(await own.session.leaveDialogs(agent), { dismissed: [], left: [] })
  await own.session.close()
  own.registry.detachCdp(own.window)
  assert.deepEqual([own.socket.calls(), acts(own.trail).length], [[], 2])

  // The page raised it by itself. It has no window of its own, so nobody else could answer it.
  const alone = watched()
  await alone.session.ax(agent, { window: alone.window })
  alone.socket.event('Page.javascriptDialogOpening', SIGN_OUT)
  assert.deepEqual(await alone.session.leaveDialogs(agent), { dismissed: [{ window: alone.window, ...SIGN_OUT }], left: [] })
  assert.deepEqual(acts(alone.trail), [dismissal(alone.window, 'confirm')])

  // A page that opens another dialog as it goes on from the first: each is dismissed in turn.
  const two = watched(dialogPage({ type: 'alert', message: 'Saved' }, { then: { type: 'confirm', message: 'Print the ticket?' } }))
  await two.session.act(agent, { act: 'click', window: two.window, target: { point: { x: 60, y: 22 } } })
  assert.deepEqual(await two.session.leaveDialogs(agent), { dismissed: [{ window: two.window, type: 'alert', message: 'Saved' }, { window: two.window, type: 'confirm', message: 'Print the ticket?' }], left: [] })
  assert.deepEqual([two.page.dialog, acts(two.trail).slice(1)], [undefined, [dismissal(two.window, 'alert'), dismissal(two.window, 'confirm')]])
})

test('a caller that leaves answers no dialog it may not answer: it is left open, with why, and nobody is asked on the way out', async () => {
  const dialog = { type: 'confirm', message: 'Cancel the booking?' }
  const asked: string[] = []
  const approvals = { requestApproval: async (request: { targetDescription?: string }) => { asked.push(request.targetDescription ?? ''); return { approved: true } } }
  for (const [rule, options, reason] of [
    ['a look rule', { policy: { bundles: { 'com.example.harbor': 'look' } } }, 'look_only'],
    ['a prompt rule, with a person who would say yes', { policy: { bundles: { 'com.example.harbor': 'prompt' } }, approvals }, 'needs_approval'],
    ['the readonly profile', { policy: { defaultProfile: 'readonly' } }, 'policy_denied'],
  ] as const) {
    const { socket, window, session, trail } = watched(dialogPage(), options)
    await session.ax(agent, { window })
    socket.event('Page.javascriptDialogOpening', dialog)
    socket.calls()
    assert.deepEqual(await session.leaveDialogs(agent), { dismissed: [], left: [{ window, ...dialog, reason }] }, rule)
    // Said once: the runtime asks again as it closes.
    assert.deepEqual(await session.leaveDialogs(agent), { dismissed: [], left: [] }, rule)
    assert.deepEqual([socket.calls(), acts(trail), asked], [[], [], []], rule)
  }

  // A page that policy hides is passed over: nothing is sent to it, and nothing is said of its dialog.
  const hidden = watched(dialogPage(), { policy: { bundles: { 'com.example.harbor': 'hidden' } } })
  await hidden.page.viewport()
  hidden.socket.event('Page.javascriptDialogOpening', dialog)
  hidden.socket.calls()
  assert.deepEqual([await hidden.session.leaveDialogs(agent), hidden.socket.calls()], [{ dismissed: [], left: [] }, []])
  // So is a page whose browser has not been told: an app that policy hides may be the one that serves it.
  const unplaced = new DialogSocket()
  unplaced.respond = onePage
  const adrift = watched({ socket: unplaced, page: new CdpBackend({ wsUrl: 'ws://page/1', title: 'Ferry booking', webSocket: () => unplaced, identify: async () => ({ reason: 'what listens on the port could not be read', undecided: true as const }) }) })
  await adrift.page.viewport()
  unplaced.event('Page.javascriptDialogOpening', dialog)
  unplaced.calls()
  assert.deepEqual([await adrift.session.leaveDialogs(agent), unplaced.calls()], [{ dismissed: [], left: [] }, []])

  // A caller the person stopped sends nothing more, and that includes this.
  const desk = new OneWindow()
  const made = dialogPage()
  const registry = new CapabilityRegistry({ helper: desk })
  const window = registry.attachCdp(made.page)
  const session = new DesktopSession({ registry, userActive: () => false })
  await session.act(agent, { act: 'click', window, target: { point: { x: 60, y: 22 } } })
  desk.emit({ event: 'agent_stop', agent: agent.id, leases: [] })
  made.socket.calls()
  assert.deepEqual([await session.leaveDialogs(agent), made.socket.calls()], [{ dismissed: [], left: [{ window, ...dialog, reason: 'stopped' }] }, []])
  // Everything is stopped, and this command has not spoken to the helper: it only read a page with no window, which
  // opened a dialog by itself. It asks the helper first, as an act does before it takes its lease, and sends nothing.
  const quiet = new Unasked()
  quiet.hello = { ...quiet.hello, armed: false }
  const lone = dialogPage()
  const apart = new CapabilityRegistry({ helper: quiet })
  const far = apart.attachCdp(lone.page)
  const oneShot = new DesktopSession({ registry: apart, userActive: () => false })
  await lone.page.viewport()
  lone.socket.event('Page.javascriptDialogOpening', SIGN_OUT)
  lone.socket.calls()
  assert.deepEqual([quiet.state().connected, await oneShot.leaveDialogs(agent), lone.socket.calls(), quiet.state().connected], [false, { dismissed: [], left: [{ window: far, ...SIGN_OUT, reason: 'stopped' }] }, [], true])

  // A page that shows in a real window: a dialog the page or a person raised there can be answered there, and is
  // left for whoever it was meant for. One that this session's own click raised is dismissed.
  const bound = dialogPage()
  const desktop = new CapabilityRegistry({ helper: new OneWindow() })
  desktop.attachCdp(bound.page, { window: 7 })
  const native = new DesktopSession({ registry: desktop, userActive: () => false })
  await bound.page.viewport()
  bound.socket.event('Page.javascriptDialogOpening', SIGN_OUT)
  bound.socket.calls()
  assert.deepEqual([await native.leaveDialogs(agent), bound.socket.calls()], [{ dismissed: [], left: [{ window: 7, ...SIGN_OUT, reason: 'not_raised_here' }] }, []])
  await bound.page.answerDialog(false)
  assert.deepEqual((await native.intent(agent, { verb: 'click', window: 7, target: { selector: '#cancel' }, strategy: 'cdp' })).dialog, dialog)
  assert.deepEqual(await native.leaveDialogs(agent), { dismissed: [{ window: 7, ...dialog }], left: [] })
  // One that opened as this session's pointer came over the page is its own too, though the click the pointer was
  // moving for was never sent.
  const over = dialogAt(mouseEvent('mouseMoved'))
  const hovered = new CapabilityRegistry({ helper: new OneWindow() })
  hovered.attachCdp(over.page, { window: 7 })
  const pointing = new DesktopSession({ registry: hovered, userActive: () => false })
  assert.equal((await pointing.intent(agent, { verb: 'click', window: 7, target: { selector: '#book' }, strategy: 'cdp' })).error?.detail?.reason, 'not_sent')
  assert.deepEqual(await pointing.leaveDialogs(agent), { dismissed: [{ window: 7, ...SAVED }], left: [] })

  // A page whose window another caller holds: an act there would wait behind that caller, and the dialog may be its
  // to answer. It is left, and the caller that holds the window dismisses it when its own turn to leave comes.
  const other = { id: 'agent-b', name: 'Agent B' }
  const shared = watched()
  await shared.session.ax(agent, { window: shared.window })
  await shared.session.lease(other, shared.window)
  shared.socket.event('Page.javascriptDialogOpening', dialog)
  shared.socket.calls()
  assert.deepEqual([await shared.session.leaveDialogs(agent), shared.socket.calls()], [{ dismissed: [], left: [{ window: shared.window, ...dialog, reason: 'busy' }] }, []])
  assert.deepEqual(await shared.session.leaveDialogs(other), { dismissed: [{ window: shared.window, ...dialog }], left: [] })

  // A page that opens another dialog whenever one is answered has four dismissed, and the fifth is left.
  const endless = new DialogSocket()
  let nth = 0
  endless.respond = m => {
    if (m.method !== 'Page.handleJavaScriptDialog') return onePage(m)
    queueMicrotask(() => { endless.event('Page.javascriptDialogClosed', { result: false }); endless.event('Page.javascriptDialogOpening', { type: 'alert', message: `Again ${++nth}` }) })
    return {}
  }
  const again = watched({ socket: endless, page: new CdpBackend({ wsUrl: 'ws://page/1', bundle: 'com.example.harbor', title: 'Ferry booking', webSocket: () => endless }) })
  await again.session.ax(agent, { window: again.window })
  endless.event('Page.javascriptDialogOpening', { type: 'alert', message: 'Again 0' })
  const many = await again.session.leaveDialogs(agent)
  assert.deepEqual([many.dismissed.map(d => d.message), many.left], [['Again 0', 'Again 1', 'Again 2', 'Again 3'], [{ window: again.window, type: 'alert', message: 'Again 4', reason: 'more_dialogs' }]])

  // A dismissal whose reply is lost is not known to have arrived: the dialog is said as left, with that.
  const socket = new DialogSocket()
  socket.respond = m => m.method === 'Page.handleJavaScriptDialog' ? undefined : m.method === 'Runtime.evaluate' ? { result: { value: [800, 600, 1] } } : {}
  const lost = watched({ socket, page: new CdpBackend({ wsUrl: 'ws://page/1', bundle: 'com.example.harbor', title: 'Ferry booking', webSocket: () => socket, timeoutMs: 60 }) })
  await lost.page.viewport()
  socket.event('Page.javascriptDialogOpening', dialog)
  assert.deepEqual(await lost.session.leaveDialogs(agent), { dismissed: [], left: [{ window: lost.window, ...dialog, reason: 'delivery_unknown' }] })
  // It went out, so it is on the trail, as an act whose reply was lost is.
  assert.deepEqual(acts(lost.trail), [['refused', 'timeout: delivery_unknown', { window: lost.window, act: 'dialog', answer: 'dismiss', dialog: 'confirm', onExit: true }]])
})

test('an answer to a dialog whose reply is lost is not one to send again, says what to read first, and is not followed by a second answer as its caller leaves', async () => {
  const dialog = { type: 'confirm', message: 'Cancel the booking?' }
  const lost = async (answer: (socket: DialogSocket) => unknown) => {
    const socket = new DialogSocket()
    socket.respond = m => m.method === 'Page.handleJavaScriptDialog' ? answer(socket) : m.method === 'Runtime.evaluate' ? { result: { value: [800, 600, 1] } } : {}
    const made = watched({ socket, page: new CdpBackend({ wsUrl: 'ws://page/1', bundle: 'com.example.harbor', title: 'Ferry booking', webSocket: () => socket, timeoutMs: 60 }) })
    await made.page.viewport()
    socket.event('Page.javascriptDialogOpening', dialog)
    const refused = await made.session.act(agent, { act: 'dialog', window: made.window, name: 'accept' }).then(() => undefined, (error: unknown) => error as ScreenRefusal)
    return { ...made, refused, line: acts(made.trail).map(([effect, reason]) => [effect, reason]) }
  }
  const words = /\. The answer may have reached the page, which may have gone on or be showing another dialog by now: read the page again before answering again$/
  const detail = { reason: 'delivery_unknown', method: 'Page.handleJavaScriptDialog' }

  // No reply in the time given. The page may have taken the accept and gone on, so the same answer is not sent again.
  const silent = await lost(() => undefined)
  assert.deepEqual([silent.refused?.code, silent.refused?.retryable, silent.refused?.sent, silent.refused?.detail, silent.line], ['timeout', false, true, detail, [['refused', 'timeout: delivery_unknown']]])
  assert.match(silent.refused!.message, words)
  // The caller leaves with the dialog still listed. A dismissal now would go against the accept if that never
  // landed, and to whatever the page opened next if it did: nothing more is sent, and the dialog is said as left with why.
  silent.socket.calls()
  assert.deepEqual([await silent.session.leaveDialogs(agent), silent.socket.calls()], [{ dismissed: [], left: [{ window: silent.window, ...dialog, reason: 'delivery_unknown' }] }, []])

  // The connection goes while the answer waits.
  const gone = await lost(socket => { socket.close(); return undefined })
  assert.deepEqual([gone.refused?.code, gone.refused?.retryable, gone.refused?.sent, gone.refused?.detail], ['unavailable', false, true, detail])
  assert.match(gone.refused!.message, words)
})

test('an answer that the browser has no dialog for clears the dialog this connection held, and says that nothing was answered', async () => {
  const dialog = { type: 'confirm', message: 'Cancel the booking?' }
  const socket = new DialogSocket()
  // The dialog went before the answer came: an earlier answer had landed, or a person answered it in the window.
  socket.respond = m => m.method === 'Page.handleJavaScriptDialog' ? { error: { code: -32602, message: 'No dialog is showing' } } : onePage(m)
  const made = watched({ socket, page: new CdpBackend({ wsUrl: 'ws://page/1', bundle: 'com.example.harbor', title: 'Ferry booking', webSocket: () => socket }) })
  await made.session.ax(agent, { window: made.window })
  socket.event('Page.javascriptDialogOpening', dialog)
  const gone = await made.session.act(agent, { act: 'dialog', window: made.window, name: 'accept' }).then(() => undefined, (error: unknown) => error as ScreenRefusal)
  // The browser's answer is the proof that this one went into nothing: the refusal says that no input was sent.
  assert.deepEqual([gone?.code, gone?.retryable, gone?.sent, gone?.detail], ['bad_request', false, false, { reason: 'no_dialog', dialog }])
  assert.match(gone!.message, /^the dialog is no longer open: .* Nothing was answered now, and the page is not held by it\. Read the page$/)
  // The page is not held on this connection any more: it is read, and lists no dialog.
  assert.deepEqual([made.page.dialog, await code(made.session.ax(agent, { window: made.window })), (await made.session.windows(agent))[0]?.dialog], [undefined, 'ok', undefined])
  // An answer sent by its method name clears it the same way, and is refused in the browser's own words.
  socket.event('Page.javascriptDialogOpening', dialog)
  assert.equal(await code(made.session.cdp(agent, { window: made.window, method: 'Page.handleJavaScriptDialog', params: { accept: true } })), 'bad_request')
  assert.equal(made.page.dialog, undefined)
  // With no dialog known, the refusal says where one from before the connection is answered.
  const none = await made.session.act(agent, { act: 'dialog', window: made.window, name: 'dismiss' }).then(() => undefined, (error: unknown) => error as ScreenRefusal)
  assert.deepEqual([none?.code, none?.retryable, none?.sent, none?.detail], ['bad_request', false, false, { reason: 'no_dialog' }])
  assert.match(none!.message, /one that was open before this connection is answered in the browser window, or cleared by reloading the page \(cdp Page\.reload\)\./)
})

test('an answer to a dialog counts as sent for the call it is part of, unless the browser answers that it had no dialog: then only what went before it does', async () => {
  const dialog = { type: 'confirm', message: 'Cancel the booking?' }
  // What the call an answer is part of says at its end, beside the reason the answer was refused with.
  const answered = async (respond: (socket: DialogSocket) => unknown, textBefore = false) => {
    const socket = new DialogSocket()
    socket.respond = m => m.method === 'Page.handleJavaScriptDialog' ? respond(socket) : m.method === 'Runtime.evaluate' ? { result: { value: [800, 600, 1] } } : {}
    const page = new CdpBackend({ wsUrl: 'ws://page/1', bundle: 'com.example.harbor', title: 'Ferry booking', webSocket: () => socket, timeoutMs: 60 })
    await page.viewport()
    return countingSent(async said => {
      if (textBefore) await page.send('Input.insertText', { text: 'Pier 9' })
      socket.event('Page.javascriptDialogOpening', dialog)
      const refused = await page.answerDialog(true).then(() => undefined, (error: unknown) => error as ScreenRefusal)
      return [refused?.code, refused?.detail?.reason, said()]
    })
  }
  const noDialog = { error: { code: -32602, message: 'No dialog is showing' } }
  // The page took it.
  assert.deepEqual(await answered(socket => { queueMicrotask(() => socket.event('Page.javascriptDialogClosed', { result: true })); return {} }), [undefined, undefined, true])
  // The browser had no dialog to give it to. Nothing of this answer went into the page.
  assert.deepEqual(await answered(() => noDialog), ['bad_request', 'no_dialog', false])
  // Text that the same call wrote before it stays counted.
  assert.deepEqual(await answered(() => noDialog, true), ['bad_request', 'no_dialog', true])
  // An answer whose reply is lost may have landed, in the time given or as the connection goes.
  assert.deepEqual(await answered(() => undefined), ['timeout', 'delivery_unknown', true])
  assert.deepEqual(await answered(socket => { socket.close(); return undefined }), ['unavailable', 'delivery_unknown', true])
  // Any other refusal of the browser's, with the dialog still listed, is not that proof: it counts, as it did.
  assert.deepEqual(await answered(() => ({ error: { code: -32000, message: 'Could not handle JavaScript dialog' } })), ['bad_request', undefined, true])
})

test('the audit line of an answer to a dialog says accept or dismiss and the kind of dialog, and nothing the dialog said', async () => {
  const prompt = { type: 'prompt', message: 'Your code is 481516. Type the passphrase for the 9:40 sailing', defaultPrompt: 'tide-4-kelp' }
  const { socket, session, window, trail } = watched(dialogPage(prompt, { then: { type: 'beforeunload', message: '' } }))
  await session.act(agent, { act: 'click', window, target: { point: { x: 60, y: 22 } } })
  await session.act(agent, { act: 'dialog', window, name: 'accept', text: 'reef-7-wren' })
  // Text given with an answer that does not use it has no length on the line: it did not go to the page.
  await session.act(agent, { act: 'dialog', window, name: 'dismiss', text: 'reef-7-wren' })
  assert.deepEqual(acts(trail).slice(1), [
    ['ok', undefined, { window, act: 'dialog', methodUsed: 'cdp', answer: 'accept', dialog: 'prompt', textLength: 11 }],
    ['ok', undefined, { window, act: 'dialog', methodUsed: 'cdp', answer: 'dismiss', dialog: 'beforeunload' }],
  ])
  // An answer sent by its method name says the same two words on its own line.
  socket.event('Page.javascriptDialogOpening', { type: 'confirm', message: 'Send the code 481516 again?' })
  await session.cdp(agent, { window, method: 'Page.handleJavaScriptDialog', params: { accept: false } })
  assert.deepEqual(trail.filter(e => e.event === 'screen.cdp').map(e => e.detail), [{ window, method: 'Page.handleJavaScriptDialog', answer: 'dismiss', dialog: 'confirm' }])
  const kept = JSON.stringify(trail)
  for (const said of ['481516', 'passphrase', 'tide-4-kelp', 'reef-7-wren']) assert.equal(kept.includes(said), false, said)
})

test('a person asked to approve an answer is told which answer and what kind of dialog, and the answer goes to that dialog only', async () => {
  const dialog = { type: 'confirm', message: 'Cancel the booking?' }
  const asking = (answersInWindow = false) => {
    const made = dialogPage()
    const asked: string[] = []
    const approvals = { requestApproval: async (request: { targetDescription?: string }) => {
      asked.push((request.targetDescription ?? '').replace(/ in .*$/, ''))
      // The person answers the dialog in the window before saying yes, and the page opens its next one.
      if (answersInWindow) { made.socket.event('Page.javascriptDialogClosed', { result: true }); made.socket.event('Page.javascriptDialogOpening', SIGN_OUT) }
      return { approved: true }
    } }
    return { ...watched(made, { policy: { bundles: { 'com.example.harbor': 'prompt' } }, approvals }), asked }
  }
  const first = asking()
  await first.session.ax(agent, { window: first.window })
  first.socket.event('Page.javascriptDialogOpening', dialog)
  assert.deepEqual([(await first.session.act(agent, { act: 'dialog', window: first.window, name: 'dismiss' })).answered, first.asked], [{ ...dialog, accepted: false }, ['dismiss confirm']])
  const filled = asking()
  await filled.session.ax(agent, { window: filled.window })
  filled.socket.event('Page.javascriptDialogOpening', { type: 'prompt', message: 'Passenger name', defaultPrompt: 'Ada' })
  await filled.session.act(agent, { act: 'dialog', window: filled.window, name: 'accept' })
  assert.deepEqual(filled.asked, ['accept prompt'])

  // The dialog the yes was for is gone when the yes comes, and the page shows another: that one is not answered.
  const moved = asking(true)
  await moved.session.ax(agent, { window: moved.window })
  moved.socket.event('Page.javascriptDialogOpening', dialog)
  moved.socket.calls()
  const changed = await moved.session.act(agent, { act: 'dialog', window: moved.window, name: 'accept' }).then(() => undefined, (error: unknown) => error as ScreenRefusal)
  assert.deepEqual([changed?.code, changed?.retryable, changed?.detail, moved.asked, moved.socket.calls().includes('Page.handleJavaScriptDialog'), moved.page.dialog],
    ['bad_request', false, { reason: 'dialog_changed', dialog: SIGN_OUT }, ['accept confirm'], false, SIGN_OUT])
})

test('an answer that names the kind of dialog it is for is given to that kind only, and nobody is asked about another', async () => {
  const dialog = { type: 'confirm', message: 'Cancel the booking?' }
  // Under a rule that asks a person first, and under one that asks nobody.
  for (const asks of [true, false]) {
    const asked: string[] = []
    const approvals = { requestApproval: async (request: { targetDescription?: string }) => { asked.push((request.targetDescription ?? '').replace(/ in .*$/, '')); return { approved: true } } }
    const { socket, session, window, trail } = watched(dialogPage(), asks ? { policy: { bundles: { 'com.example.harbor': 'prompt' } }, approvals } : {})
    await session.ax(agent, { window })
    socket.event('Page.javascriptDialogOpening', dialog)
    socket.calls()
    const refused = await session.act(agent, { act: 'dialog', window, name: 'accept', dialog: 'prompt' }).then(() => undefined, (error: unknown) => error as ScreenRefusal)
    assert.deepEqual([refused?.code, refused?.retryable, refused?.sent, refused?.detail, socket.calls(), asked], ['bad_request', false, false, { reason: 'dialog_changed', dialog }, [], []], String(asks))
    assert.match(refused!.message, /^the page shows a JavaScript confirm, and this answer is for a prompt\. Nothing was answered\. /)
    // On the trail it is a refused answer, with nothing the dialog said.
    const [effect, reason, detail] = acts(trail).at(-1)!
    assert.deepEqual([effect, reason, (detail as { answer?: unknown }).answer], ['refused', 'bad_request: dialog_changed', 'accept'], String(asks))
    assert.equal(JSON.stringify(trail).includes('Cancel the booking'), false)
    // Named as the kind it is, it is answered, and a person who is asked is asked now.
    assert.deepEqual([(await session.act(agent, { act: 'dialog', window, name: 'accept', dialog: 'confirm' })).answered, asked], [{ ...dialog, accepted: true }, asks ? ['accept confirm'] : []])
  }
  // With no dialog open the answer is refused as it is without the word. No other act takes it, and no other word is a kind.
  const { session, window } = watched()
  const none = await session.act(agent, { act: 'dialog', window, name: 'accept', dialog: 'confirm' }).then(() => undefined, (error: unknown) => error as ScreenRefusal)
  assert.deepEqual([none?.code, none?.retryable, none?.sent, none?.detail], ['bad_request', false, false, { reason: 'no_dialog' }])
  await assert.rejects(session.act(agent, { act: 'click', window, target: { point: { x: 60, y: 22 } }, dialog: 'confirm' }), (error: unknown) => error instanceof ScreenRefusal && error.code === 'bad_request' && /^dialog names the kind of dialog that a dialog act answers, and act click answers none$/.test(error.message))
  await assert.rejects(session.act(agent, { act: 'dialog', window, name: 'accept', dialog: 'sheet' as never }), (error: unknown) => error instanceof ScreenRefusal && error.code === 'bad_request' && /one of alert, confirm, prompt, beforeunload$/.test(error.message))
})

/**
 * A page that shows in window 7 of a desktop whose helper keeps the watch on the front: an act on the page waits on
 * one request to the helper before anything is written, and a caller that leaves reads the window first. What is
 * given to `duringWatch` or `duringRead` runs once, inside the next such request, as what a person does in the
 * window meanwhile.
 */
function fronted(made = dialogPage()) {
  const desk = new OneWindow()
  desk.hello = { ...desk.hello, capabilities: { watch_front_window: true } } as typeof desk.hello
  const meanwhile: { watch?: () => void; read?: () => void } = {}
  const request = desk.request.bind(desk)
  desk.request = async (op: string, fields: Record<string, unknown> = {}) => {
    const wait = op === 'watch_front' && fields.window !== undefined ? 'watch' : op === 'window_info' ? 'read' : undefined
    const run = wait && meanwhile[wait]
    if (wait && run) { delete meanwhile[wait]; run() }
    return request(op)
  }
  const registry = new CapabilityRegistry({ helper: desk })
  registry.attachCdp(made.page, { window: 7 })
  const trail: AuditEntry[] = []
  const session = new DesktopSession({ registry, userActive: () => false, audit: { record: entry => { trail.push(entry) } } })
  return { ...made, desk, session, trail, duringWatch: (run: () => void): void => { meanwhile.watch = run }, duringRead: (run: () => void): void => { meanwhile.read = run } }
}
/** The answers to dialogs that were written to a page, each as what it said. */
const answersWritten = (socket: DialogSocket) => socket.sent.filter(m => m.method === 'Page.handleJavaScriptDialog').map(m => m.params)
/** Everything that is on its way is written. */
const written = () => new Promise<void>(done => { setImmediate(done) })

test('an answer is written only to the dialog it was decided for: one that takes its place while the helper arms its watch on the front is not answered, whatever its kind', async () => {
  const confirm = { type: 'confirm', message: 'Cancel the booking?' }
  // What the page shows after a person has answered the confirm in the window, while the act waits on the helper.
  const next: [string, Record<string, unknown> | undefined][] = [
    ['the question before leaving', { type: 'beforeunload', message: '' }],
    ['another confirm', { type: 'confirm', message: 'Delete all 14 bookings?' }],
    ['a prompt that came filled in', { type: 'prompt', message: 'Type DELETE to confirm', defaultPrompt: 'DELETE' }],
    ['nothing', undefined],
  ]
  const shown = async () => {
    const made = fronted()
    // One read over DevTools, so that the connection is watching when the dialog opens.
    await made.session.cdp(agent, { window: 7, method: 'Runtime.evaluate', params: { expression: '1' } })
    made.socket.event('Page.javascriptDialogOpening', confirm)
    made.socket.sent.splice(0)
    return made
  }
  for (const named of [true, false]) {
    const accept = (session: DesktopSession) => session.act(agent, { act: 'dialog', window: 7, name: 'accept', ...(named ? { dialog: 'confirm' as const } : {}) })
    for (const [label, then] of next) {
      const what = `${label}, ${named ? 'the kind named' : 'no kind named'}`
      const made = await shown()
      made.duringWatch(() => {
        made.socket.event('Page.javascriptDialogClosed', { result: true })
        if (then) made.socket.event('Page.javascriptDialogOpening', then)
      })
      const refused = await accept(made.session).then(() => undefined, (error: unknown) => error as ScreenRefusal)
      assert.deepEqual([refused?.code, refused?.retryable, refused?.sent, refused?.detail, answersWritten(made.socket), made.page.dialog],
        ['bad_request', false, false, { reason: 'dialog_changed', ...(then ? { dialog: then } : {}) }, [], then], what)
      assert.match(refused!.message, new RegExp(`^the dialog this answer was for is no longer the one the page shows${then ? `: it shows a JavaScript ${String(then.type)} now` : ''}\\. Nothing was answered\\. Read what the page shows`), what)
      // On the trail it is a refused answer, with nothing either dialog said.
      assert.deepEqual(acts(made.trail).at(-1)?.slice(0, 2), ['refused', 'bad_request: dialog_changed'], what)
      for (const said of ['Cancel the booking', 'Delete all 14', 'Type DELETE']) assert.equal(JSON.stringify(made.trail).includes(said), false, what)
      await made.session.close()
    }
    // With the confirm still the one that is open after the wait, it is answered, once.
    const kept = await shown()
    assert.deepEqual([(await accept(kept.session)).answered, answersWritten(kept.socket)], [{ ...confirm, accepted: true }, [{ accept: true }]], String(named))
    await kept.session.close()
  }

  // The page showed no dialog when the answer was asked for, and opens one while the act waits: nobody decided an
  // answer for that one. Decided again, it is answered.
  const late = fronted()
  await late.session.cdp(agent, { window: 7, method: 'Runtime.evaluate', params: { expression: '1' } })
  late.socket.sent.splice(0)
  late.duringWatch(() => late.socket.event('Page.javascriptDialogOpening', confirm))
  const unseen = await late.session.act(agent, { act: 'dialog', window: 7, name: 'accept' }).then(() => undefined, (error: unknown) => error as ScreenRefusal)
  assert.deepEqual([unseen?.code, unseen?.retryable, unseen?.sent, unseen?.detail, answersWritten(late.socket), late.page.dialog], ['bad_request', false, false, { reason: 'dialog_changed', dialog: confirm }, [], confirm])
  assert.match(unseen!.message, /^the page showed no dialog when this answer was asked for: it shows a JavaScript confirm now\. Nothing was answered\. /)
  assert.deepEqual([(await late.session.act(agent, { act: 'dialog', window: 7, name: 'dismiss' })).answered, answersWritten(late.socket)], [{ ...confirm, accepted: false }, [{ accept: false }]])
  await late.session.close()

  // The page's own answer takes the dialog it is for, whoever calls it. Two dialogs that say the same are two.
  const { socket, page } = dialogPage()
  await page.viewport()
  socket.event('Page.javascriptDialogOpening', confirm)
  const first = page.dialog!
  socket.event('Page.javascriptDialogClosed', { result: false })
  socket.event('Page.javascriptDialogOpening', confirm)
  socket.sent.splice(0)
  const stale = await page.answerDialog(true, undefined, first).then(() => undefined, (error: unknown) => error as ScreenRefusal)
  assert.deepEqual([stale?.code, stale?.retryable, stale?.detail, answersWritten(socket)], ['bad_request', false, { reason: 'dialog_changed', dialog: confirm }, []])
  // An answer decided while none was open is not for the one that is open now.
  const none = await page.answerDialog(true, undefined, null).then(() => undefined, (error: unknown) => error as ScreenRefusal)
  assert.deepEqual([none?.detail, answersWritten(socket)], [{ reason: 'dialog_changed', dialog: confirm }, []])
  // Named as the one that is open, it is answered. With none open, an answer for none is refused as it is without the word.
  assert.deepEqual([await page.answerDialog(false, undefined, page.dialog), answersWritten(socket)], [confirm, [{ accept: false }]])
  const gone = await page.answerDialog(true, undefined, null).then(() => undefined, (error: unknown) => error as ScreenRefusal)
  assert.deepEqual([gone?.code, gone?.detail], ['bad_request', { reason: 'no_dialog' }])
  // One that was decided for a dialog, with none open now, is for a dialog that has gone.
  const went = await page.answerDialog(true, undefined, first).then(() => undefined, (error: unknown) => error as ScreenRefusal)
  assert.deepEqual([went?.code, went?.detail, answersWritten(socket).length], ['bad_request', { reason: 'dialog_changed' }, 1])
  page.close()
})

test('a dialog gets one answer at a time: of two sent at once one is written and the other is refused, and what the page shows next is left unanswered', async () => {
  const confirm = { type: 'confirm', message: 'Cancel the booking?' }
  const leaving = { type: 'beforeunload', message: '' }
  // On a page in a real window, where each answer waits on the helper first, and on a page with no window.
  for (const bound of [true, false]) {
    const made = dialogPage(confirm, { then: leaving })
    const { session, window } = bound ? { session: fronted(made).session, window: 7 } : watched(made)
    await session.cdp(agent, { window, method: 'Runtime.evaluate', params: { expression: '1' } })
    made.socket.event('Page.javascriptDialogOpening', confirm)
    made.socket.sent.splice(0)
    const answer = () => session.act(agent, { act: 'dialog', window, name: 'accept', dialog: 'confirm' }).then(result => result.answered, (error: unknown) => error as ScreenRefusal)
    const both = await Promise.all([answer(), answer()])
    const refused = both.filter((end): end is ScreenRefusal => end instanceof ScreenRefusal)
    assert.deepEqual([both.filter(end => !(end instanceof ScreenRefusal)), answersWritten(made.socket), made.page.dialog], [[{ ...confirm, accepted: true }], [{ accept: true }], leaving], String(bound))
    // The other accept would have left the page. It is refused as an answer to a dialog that is no longer the same, with nothing written.
    assert.deepEqual(refused.map(end => [end.code, end.retryable, end.sent, end.detail?.reason]), [['bad_request', false, false, 'dialog_changed']], String(bound))
    // The question the page asks next is answered when an answer is decided for it.
    assert.deepEqual([(await session.act(agent, { act: 'dialog', window, name: 'dismiss', dialog: 'beforeunload' })).answered, answersWritten(made.socket).length], [{ ...leaving, accepted: false }, 2], String(bound))
    await session.close()
  }

  // An answer that is out and has not come back: a second one to the same dialog is not written.
  const held = new DialogSocket()
  held.respond = m => m.method === 'Page.handleJavaScriptDialog' ? undefined : onePage(m)
  const slow = new CdpBackend({ wsUrl: 'ws://page/1', bundle: 'com.example.harbor', title: 'Ferry booking', webSocket: () => held })
  const out = /^an answer to this dialog is already on its way to the page from another call and has not come back: a second one would go to whatever the page shows once the first has landed\. Nothing was answered by this one\. Read what the page shows \(windows lists a dialog\) once that call has ended, then answer that$/
  await slow.viewport()
  held.event('Page.javascriptDialogOpening', confirm)
  held.sent.splice(0)
  const first = slow.answerDialog(true)
  const second = await slow.answerDialog(false).then(() => undefined, (error: unknown) => error as ScreenRefusal)
  await written()
  assert.deepEqual([second?.code, second?.retryable, second?.detail, answersWritten(held)], ['bad_request', false, { reason: 'dialog_changed' }, [{ accept: true }]])
  assert.match(second!.message, out)
  // The first comes back, and the page goes on.
  held.event('Page.javascriptDialogClosed', { result: true })
  held.release()
  assert.deepEqual([await first, slow.dialog], [confirm, undefined])
  // An answer that was sent by its method name counts the same while it is out.
  held.event('Page.javascriptDialogOpening', leaving)
  held.sent.splice(0)
  const byName = slow.send('Page.handleJavaScriptDialog', { accept: false })
  await written()
  const beside = await slow.answerDialog(true).then(() => undefined, (error: unknown) => error as ScreenRefusal)
  assert.deepEqual([beside?.code, beside?.detail, answersWritten(held)], ['bad_request', { reason: 'dialog_changed' }, [{ accept: false }]])
  assert.match(beside!.message, out)
  held.event('Page.javascriptDialogClosed', { result: false })
  held.release()
  await byName
  slow.close()

  // An answer whose reply was lost has ended, and is not out any more: the caller reads the page, as it was told to,
  // and what it answers then is written, as before.
  const quiet = new DialogSocket()
  let lose = true
  quiet.respond = m => {
    if (m.method !== 'Page.handleJavaScriptDialog') return onePage(m)
    if (lose) return undefined
    queueMicrotask(() => quiet.event('Page.javascriptDialogClosed', { result: true }))
    return {}
  }
  const lost = watched({ socket: quiet, page: new CdpBackend({ wsUrl: 'ws://page/1', bundle: 'com.example.harbor', title: 'Ferry booking', webSocket: () => quiet, timeoutMs: 60 }) })
  await lost.page.viewport()
  quiet.event('Page.javascriptDialogOpening', confirm)
  quiet.sent.splice(0)
  const unanswered = await lost.session.act(agent, { act: 'dialog', window: lost.window, name: 'accept' }).then(() => undefined, (error: unknown) => error as ScreenRefusal)
  assert.deepEqual([unanswered?.code, unanswered?.detail?.reason, (await lost.session.windows(agent))[0]?.dialog], ['timeout', 'delivery_unknown', confirm])
  lose = false
  assert.deepEqual([(await lost.session.act(agent, { act: 'dialog', window: lost.window, name: 'accept' })).answered, answersWritten(quiet).length], [{ ...confirm, accepted: true }, 2])
  await lost.session.close()
})

test('a caller that leaves dismisses the dialog it judged and no other: one that takes its place while the window is read is judged for itself, and is the one that is said', async () => {
  const confirm = { type: 'confirm', message: 'Cancel the booking?' }
  const why = { type: 'prompt', message: 'Why are you cancelling?', defaultPrompt: '' }
  const onExit = (trail: AuditEntry[]) => acts(trail).filter(([, , detail]) => (detail as { onExit?: unknown } | undefined)?.onExit === true)
  // A person answers the dialog in the window, and the page asks its next question.
  const answeredInWindow = (socket: DialogSocket, then?: Record<string, unknown>) => () => {
    socket.event('Page.javascriptDialogClosed', { result: true })
    if (then) socket.event('Page.javascriptDialogOpening', then)
  }
  // The session's own click raised the confirm, so it is one this caller dismisses as it leaves. The window has
  // changed since it was read, so it is read again first.
  const raised = async () => {
    const made = fronted()
    assert.deepEqual((await made.session.intent(agent, { verb: 'click', window: 7, target: { selector: '#cancel' }, strategy: 'cdp' })).dialog, confirm)
    made.desk.emit({ event: 'window_changed', window: 7 })
    made.socket.sent.splice(0)
    return made
  }

  // Left alone, it is dismissed and said.
  const plain = await raised()
  assert.deepEqual([await plain.session.leaveDialogs(agent), answersWritten(plain.socket)], [{ dismissed: [{ window: 7, ...confirm }], left: [] }, [{ accept: false }]])

  // Answered in the window while the window is read, with a prompt after it that the person is to fill in: the
  // prompt did not come of anything this session sent, so it is left, and it is the one that is said.
  const swapped = await raised()
  swapped.duringRead(answeredInWindow(swapped.socket, why))
  assert.deepEqual([await swapped.session.leaveDialogs(agent), answersWritten(swapped.socket), swapped.page.dialog, onExit(swapped.trail)],
    [{ dismissed: [], left: [{ window: 7, ...why, reason: 'not_raised_here' }] }, [], why, []])

  // Answered in the window, and the page asks nothing more: no dialog is open, so none is dismissed, none is said as
  // left, and no dismissal is on the trail.
  const answered = await raised()
  answered.duringRead(answeredInWindow(answered.socket))
  assert.deepEqual([await answered.session.leaveDialogs(agent), answersWritten(answered.socket), onExit(answered.trail)], [{ dismissed: [], left: [] }, [], []])

  // What is said as left is what is open: a dialog the page raised by itself, answered in the window while the
  // window is read, is not named in place of the one that came after it.
  const own = fronted()
  await own.session.cdp(agent, { window: 7, method: 'Runtime.evaluate', params: { expression: '1' } })
  own.socket.event('Page.javascriptDialogOpening', SIGN_OUT)
  own.socket.sent.splice(0)
  own.duringRead(answeredInWindow(own.socket, why))
  assert.deepEqual([await own.session.leaveDialogs(agent), answersWritten(own.socket)], [{ dismissed: [], left: [{ window: 7, ...why, reason: 'not_raised_here' }] }, []])

  // The dismissal is held to the dialog that was judged up to the write: one that takes its place as the dismissal
  // goes to be written is not dismissed either.
  const last = await raised()
  const answer = last.page.answerDialog.bind(last.page)
  last.page.answerDialog = (accept, text, checked) => { answeredInWindow(last.socket, why)(); return answer(accept, text, checked) }
  assert.deepEqual([await last.session.leaveDialogs(agent), answersWritten(last.socket), last.page.dialog, onExit(last.trail)],
    [{ dismissed: [], left: [{ window: 7, ...why, reason: 'not_raised_here' }] }, [], why, []])
  for (const made of [plain, swapped, answered, own, last]) await made.session.close()

  // A page that shows another dialog every time a dismissal goes to be written is not followed for ever: it is
  // taken on as often as a page that goes on opening dialogs has them dismissed, and the one open then is left.
  const restless = watched()
  await restless.page.viewport()
  let nth = 0
  const again = (): void => restless.socket.event('Page.javascriptDialogOpening', { type: 'alert', message: `Again ${nth}` })
  again()
  restless.socket.sent.splice(0)
  const dismiss = restless.page.answerDialog.bind(restless.page)
  let asked = 0
  restless.page.answerDialog = (accept, text, checked) => {
    asked += 1
    if (nth < 8) { nth += 1; restless.socket.event('Page.javascriptDialogClosed', { result: true }); again() }
    return dismiss(accept, text, checked)
  }
  assert.deepEqual([await restless.session.leaveDialogs(agent), asked, answersWritten(restless.socket)],
    [{ dismissed: [], left: [{ window: restless.window, type: 'alert', message: 'Again 4', reason: 'more_dialogs' }] }, 4, []])
  await restless.session.close()
})

test('a dialog says its words up to a limit, a prompt accepted with no text still returns all of what it held, and the question before leaving a page says which answer leaves', async () => {
  const long = 'Sailing '.repeat(12_500)
  const { socket, page } = dialogPage()
  await page.viewport()
  socket.event('Page.javascriptDialogOpening', { type: 'prompt', message: long, defaultPrompt: long })
  assert.deepEqual([page.dialog?.message.length, page.dialog?.defaultPrompt?.length, page.dialog?.message.endsWith('Sailing Sailing …')], [1025, 1025, true])
  // Every refusal while it is open carries the dialog: some two thousand characters, not two hundred thousand.
  const refused = await page.evaluate('1').then(() => undefined, (error: unknown) => error as ScreenRefusal)
  assert.deepEqual([refused?.code, JSON.stringify(refused?.detail).length < 2_500, refused!.message.length < 400], ['dialog_open', true, true])
  socket.calls()
  await page.answerDialog(true)
  assert.equal(socket.sent.find(m => m.method === 'Page.handleJavaScriptDialog')?.params.promptText, long)
  // The limit counts characters, not halves of one.
  socket.event('Page.javascriptDialogOpening', { type: 'alert', message: '\u{1F6A2}'.repeat(2_000) })
  assert.deepEqual([Array.from(page.dialog!.message).length, page.dialog!.message.endsWith('\u{1F6A2}…')], [1025, true])
  await page.answerDialog(true)
  // A short message is whole.
  socket.event('Page.javascriptDialogOpening', SAVED)
  assert.deepEqual(page.dialog, SAVED)
  await page.answerDialog(true)

  socket.event('Page.javascriptDialogOpening', { type: 'beforeunload', message: '' })
  await assert.rejects(page.evaluate('1'), (error: unknown) => error instanceof ScreenRefusal && /until it is answered: act dialog with name accept to leave the page or dismiss to stay on it$/.test(error.message))
})

test('a method sent to a page by its name is not written after a stop, whatever the method, and one that only lets go is', async () => {
  for (const [method, params] of [['Page.navigate', { url: 'https://ferry.example/' }], ['Page.reload', {}], ['DOM.getDocument', {}]] as const) {
    const cancel = new AbortController()
    const { page, heard } = scriptedPage(onePage)
    const registry = new CapabilityRegistry({ helper: new OneWindow() })
    const window = registry.attachCdp(page)
    const session = new DesktopSession({ registry, userActive: () => false })
    const send = page.send.bind(page)
    // The cancel comes once the call has its window and its lease, as the method is about to be written.
    page.send = async (name, sent, reply) => { if (name === method) cancel.abort(); return send(name, sent, reply) }
    try {
      await assert.rejects(session.during(() => session.cdp(agent, { window, method, params }), cancel.signal), (error: unknown) => error instanceof ScreenRefusal && error.code === 'stopped' && error.detail?.reason === 'cancelled', method)
      assert.ok(!heard().flat().includes(method), method)
    } finally { await session.close() }
  }

  const stop = (): ScreenRefusal => new ScreenRefusal('stopped', 'The user stopped Agent A', { retryable: false, detail: { reason: 'agent_stopped' } })
  const { page, heard } = scriptedPage(() => ({}))
  // Asked before every method: nothing is written but what lets go of a key or a button.
  await assert.rejects(untilStopped(stop, () => page.send('Page.navigate', { url: 'https://ferry.example/' }), true), refusal('stopped'))
  await untilStopped(stop, () => page.send(KEY, { type: 'keyUp', key: 'a' }), true)
  await untilStopped(stop, () => page.mouse('mouseReleased', 1, 1), true)
  // Within an act it is asked before input only, as before: a read goes on.
  await untilStopped(stop, () => page.send('Runtime.evaluate', { expression: '1' }))
  await assert.rejects(untilStopped(stop, () => page.send(KEY, { type: 'keyDown', key: 'a' })), refusal('stopped'))
  assert.deepEqual(heard(), [['up a', 'mouseReleased', 'Runtime.evaluate']])
})

// What a dialog says goes only to a caller that may read the page

/**
 * What a dialog says and what its prompt came filled with, in these tests. Each has a quote mark, a line break and
 * a word of the sentences a refusal is written in, so that nothing here passes because a sentence was cut well.
 */
const SAYS = 'Kelp ledger "Q7-481516" answered\nfor the page at pier nine'
const FILLED = 'tide-4 "kelp"\ndismiss 23-skidoo'
const ASKS = { type: 'prompt', message: SAYS, defaultPrompt: FILLED }
/** Every run of twelve characters of the two, as it is and as JSON writes it. */
const PIECES = [SAYS, FILLED].flatMap(text => Array.from({ length: text.length - 11 }, (_, at) => text.slice(at, at + 12))).flatMap(piece => [piece, JSON.stringify(piece).slice(1, -1)])
/**
 * Nothing of what the dialog said is in what a caller was given, or in a trail: in no text and no key of it at any
 * depth, and nowhere in what it is written out as. A refusal is looked at as it was thrown and as it is serialized.
 */
function saysNothing(given: unknown, where: string): void {
  const texts: string[] = [JSON.stringify(given) ?? '']
  const walk = (value: unknown): void => {
    if (typeof value === 'string') texts.push(value)
    else if (value instanceof Error) { texts.push(value.message, value.stack ?? ''); walk({ ...value }) }
    else if (Array.isArray(value)) value.forEach(walk)
    else if (value !== null && typeof value === 'object') for (const [key, inner] of Object.entries(value)) { texts.push(key); walk(inner) }
  }
  walk(given)
  for (const piece of PIECES) assert.equal(texts.some(text => text.includes(piece)), false, `${where}: ${JSON.stringify(piece)}`)
}

type Effect = 'allow' | 'prompt' | 'deny'
/**
 * The callers these tests are about, by what policy says of a read of a window's text, each with the word a dialog
 * is told with where its words are not given: one that may read, one that may not, and one whose read a person
 * would be asked for.
 */
const READS = [['allow', undefined], ['deny', 'policy_denied'], ['prompt', 'needs_approval']] as const
/** The dialog as a caller is told of it: whole, or its kind with the word. */
const toldAs = (word: string | undefined, dialog: { type: string } = ASKS) => word ? { type: dialog.type, axWithheld: word } : dialog
/** A policy whose one profile lists windows, looks and acts, and reads a window's text as `ax` says. */
const crew = (ax: Effect, effects: Partial<Record<'observe.pixels' | 'act.background' | 'act.foreground', Effect>> = {}): SessionOptions['policy'] => ({
  defaultProfile: 'crew',
  profiles: { crew: { name: 'crew', effects: { 'observe.metadata': 'allow', 'observe.ax': ax, 'observe.pixels': 'allow', 'act.background': 'allow', 'act.foreground': 'allow', 'act.sensitive': 'prompt', ...effects } } },
})
/** A person who says yes to whatever is asked, and what was asked. */
function person() {
  const asked: string[] = []
  return { asked, approvals: { requestApproval: async (request: { actionClass: string }) => { asked.push(request.actionClass); return { approved: true } } } }
}
/** A session on a page with no window whose dialogs say SAYS, for a caller whose read of a window's text is `ax`. */
function crewOn(ax: Effect, made = dialogPage(ASKS), options: Partial<SessionOptions> = {}) {
  const { asked, approvals } = person()
  return { ...watched(made, { policy: crew(ax), approvals, ...options }), asked }
}
/** The refusal a call ended in. */
const refusedWith = (run: Promise<unknown>): Promise<ScreenRefusal> => run.then(() => assert.fail('the call was not refused'), (error: unknown) => { assert.ok(error instanceof ScreenRefusal, String(error)); return error })
/** The page raises the dialog by itself, on a connection that is watching. */
async function raise(made: { socket: DialogSocket; page: CdpBackend }, dialog: Record<string, unknown> = ASKS): Promise<void> {
  await made.page.viewport()
  made.socket.event('Page.javascriptDialogOpening', dialog)
}

/** The refusal of a call that a prompt kept from the page, as the page words it for a caller that may read: with what the dialog says. */
const KEPT_OUT = `the page is showing a JavaScript prompt: "${SAYS}". Nothing else reaches the page until it is answered: act dialog with name accept or dismiss, and text to fill it in`
/** A refusal of a dialog as a caller that is not given its words gets it: what its code, its reason and the kind stand for, and why the words are not there. */
const unread = (codeAndReason: string, said: string, word: string) => `${codeAndReason}. ${said} What the dialog says is withheld: this caller is not given the text of the window's accessibility tree (${word}).`
const SHOWS_PROMPT = 'The page is showing a JavaScript prompt, and nothing else reaches the page until it is answered: act dialog with name accept or dismiss, and text to fill it in.'
const OPENED_PART_WAY = ' It opened part-way through this call, which is not one to send again whole: detail says what went out before it, and the rest was not sent. Answer the dialog, then check the page before anything is sent again.'
/** A call that a prompt kept from the page, as each caller gets it refused: what is thrown, serialized. */
const keptOut = (word: string | undefined, more: Record<string, unknown> = {}) => word
  ? { code: 'dialog_open', message: unread('dialog_open: not_sent', SHOWS_PROMPT, word), retryable: false, ...more, detail: { reason: 'not_sent', dialog: toldAs(word), axWithheld: word } }
  : { code: 'dialog_open', message: KEPT_OUT, retryable: false, ...more, detail: { reason: 'not_sent', dialog: ASKS } }

test('the window list tells of a page\'s dialog by its kind to a caller that may not read the page: for a page of its own, on a window\'s line, and in a wait for windows', async () => {
  for (const [ax, word] of READS) {
    const dialog = toldAs(word)
    // A page with no window of its own.
    const alone = crewOn(ax)
    await raise(alone)
    const listed = await alone.session.windows(agent)
    assert.deepEqual(listed, [{ window: alone.window, frame: { x: 0, y: 0, width: 800, height: 600 }, bundle: 'com.example.harbor', app: 'CDP page', title: 'Ferry booking', dialog, onScreen: true }], ax)
    // A wait for a window gives that list, and so does the refusal of a wait for the window to go.
    const waited = await alone.session.waitWindows(agent, { titleContains: 'Ferry', waitMs: 0 })
    const stayed = await refusedWith(alone.session.waitWindows(agent, { titleContains: 'Ferry', waitMs: 0, gone: true }))
    assert.deepEqual([waited.windows, stayed.code, stayed.detail?.windows], [listed, 'timeout', listed], ax)

    // A page that shows in a real window says it on that window's line.
    const bound = dialogPage(ASKS)
    const registry = new CapabilityRegistry({ helper: new OneWindow() })
    registry.attachCdp(bound.page, { window: 7 })
    const { asked, approvals } = person()
    const native = new DesktopSession({ registry, userActive: () => false, policy: crew(ax), approvals })
    await raise(bound)
    const lines = await native.windows(agent)
    assert.deepEqual(lines.map(w => [w.window, w.dialog]), [[7, dialog]], ax)

    if (word) saysNothing([listed, waited, stayed, lines, alone.trail], `the window list, ${ax}`)
    assert.deepEqual([alone.asked, asked], [[], []], 'nobody is asked')
  }
})

test('a caller that leaves is told the dialog it dismissed, and the one it left open, by its kind where it may not read the page', async () => {
  for (const [ax, word] of READS) {
    const dialog = toldAs(word)
    // Its own click raised the dialog, and it may answer: the dialog is dismissed.
    const own = crewOn(ax)
    await own.session.act(agent, { act: 'click', window: own.window, target: { point: { x: 60, y: 22 } } })
    const dismissed = await own.session.leaveDialogs(agent)
    assert.deepEqual([dismissed, own.page.dialog], [{ dismissed: [{ window: own.window, ...dialog }], left: [] }, undefined], ax)
    // A caller that may not act leaves it open, and says why.
    const idle = crewOn(ax, dialogPage(ASKS), { policy: crew(ax, { 'act.background': 'deny', 'act.foreground': 'deny' }) })
    await raise(idle)
    const left = await idle.session.leaveDialogs(agent)
    assert.deepEqual([left, idle.page.dialog], [{ dismissed: [], left: [{ window: idle.window, ...dialog, reason: 'policy_denied' }] }, ASKS], ax)

    if (word) saysNothing([dismissed, left, own.trail, idle.trail], `a caller that leaves, ${ax}`)
    assert.deepEqual([own.asked, idle.asked], [[], []], 'nobody is asked')
  }
})

test('an act tells of the dialog it raised, and of the one it answered, by its kind to a caller that may not read the page, and says why on its answer and on the trail', async () => {
  for (const [ax, word] of READS) {
    const dialog = toldAs(word), why = word ? { axWithheld: word } : {}
    const { session, window, trail, asked } = crewOn(ax)
    const click = await session.act(agent, { act: 'click', window, target: { point: { x: 60, y: 22 } } })
    assert.deepEqual(click, { methodUsed: 'cdp', raw: {}, dialog, pressesSent: 1, releasesSent: 1, sent: true, ...why }, ax)
    // The answer says which kind it answered and how, and the page took the text.
    const answer = await session.act(agent, { act: 'dialog', window, name: 'accept', text: 'reef-7-wren' })
    assert.deepEqual(answer, { methodUsed: 'cdp', raw: {}, answered: { ...dialog, accepted: true }, sent: true, ...why }, ax)
    assert.deepEqual(acts(trail), [
      ['ok', undefined, { window, act: 'click', target: { point: { x: 60, y: 22 } }, methodUsed: 'cdp', ...why }],
      ['ok', undefined, { window, act: 'dialog', methodUsed: 'cdp', answer: 'accept', dialog: 'prompt', textLength: 11, ...why }],
    ], ax)
    // The picture after an act that raised a dialog cannot be taken, and says why as the act's answer says the dialog.
    const again = await session.act(agent, { act: 'click', window, target: { point: { x: 60, y: 22 } }, afterShot: true })
    assert.deepEqual([again.dialog, again.afterShot], [dialog, { error: { code: 'dialog_open', message: word ? unread('dialog_open: not_sent', SHOWS_PROMPT, word) : KEPT_OUT } }], ax)

    // An act that went to a window by its events: the page that shows there heard the dialog open.
    const bound = dialogPage()
    const desk = new OneWindow()
    const request = desk.request.bind(desk)
    desk.request = async op => { if (op === 'act') bound.socket.event('Page.javascriptDialogOpening', ASKS); return request(op) }
    const registry = new CapabilityRegistry({ helper: desk })
    registry.attachCdp(bound.page, { window: 7 })
    const made = person(), lines: AuditEntry[] = []
    const native = new DesktopSession({ registry, userActive: () => false, policy: crew(ax), approvals: made.approvals, audit: { record: entry => { lines.push(entry) } } })
    await bound.page.viewport()
    const pressed = await native.act(agent, { act: 'click', window: 7, target: { point: { x: 60, y: 22 } }, method: 'event' })
    assert.deepEqual([pressed.dialog, pressed.axWithheld, (acts(lines)[0]![2] as { axWithheld?: string }).axWithheld], [dialog, word, word], ax)

    if (word) saysNothing([click, answer, again, pressed, trail, lines], `an act, ${ax}`)
    assert.deepEqual([asked, made.asked], [[], []], 'nobody is asked')
  }
})

test('an act that a dialog refuses, ends part-way or has no answer for is refused in a sentence of the kind to a caller that may not read the page, and its picture afterwards says no more', async () => {
  const at = { point: { x: 60, y: 22 } }
  for (const [ax, word] of READS) {
    const dialog = toldAs(word), why = word ? { axWithheld: word } : {}
    const { session, window, trail, asked, socket } = crewOn(ax)
    // The click that aims the text raises the dialog: the act ended part-way, with what went out before it.
    const partWay = await refusedWith(session.act(agent, { act: 'type', window, target: at, text: 'Bo Reed', confirm: true }))
    assert.deepEqual([partWay.code, partWay.retryable, partWay.sent, partWay.detail], ['dialog_open', false, true, { reason: 'delivery_unknown', dialog, pressesSent: 1, releasesSent: 1, typedChars: 0, ...why }], ax)
    assert.equal(partWay.message, word ? unread('dialog_open: delivery_unknown', SHOWS_PROMPT + OPENED_PART_WAY, word)
      : `${KEPT_OUT}. It opened part-way through this act, which is not one to send again whole: detail says what went out before it, and the rest was not sent. Answer the dialog, then read the page`, ax)
    // With the dialog open nothing reaches the page.
    socket.calls()
    const kept = await refusedWith(session.act(agent, { act: 'keys', window, keys: ['return'] }))
    assert.deepEqual([kept.toJSON(), socket.calls()], [keptOut(word, { sent: false }), []], ax)
    // The picture after an act that was let through is refused by the dialog too, and says it as the act does.
    const pictured = await refusedWith(session.act(agent, { act: 'keys', window, keys: ['return'], afterShot: true }))
    assert.deepEqual(pictured.detail?.afterShot, { error: { code: 'dialog_open', message: word ? unread('dialog_open: not_sent', SHOWS_PROMPT, word) : KEPT_OUT } }, ax)

    // An answer that names another kind than the page shows answers nothing: under a rule that asks nobody, and
    // under one that asks a person, who is not asked about it.
    const other = await refusedWith(session.act(agent, { act: 'dialog', window, name: 'accept', dialog: 'confirm' }))
    const asking = crewOn(ax, dialogPage(ASKS), { policy: { ...crew(ax), bundles: { 'com.example.harbor': 'prompt' } } })
    await raise(asking)
    const unasked = await refusedWith(asking.session.act(agent, { act: 'dialog', window: asking.window, name: 'accept', dialog: 'confirm' }))
    for (const changed of [other, unasked]) {
      assert.deepEqual([changed.code, changed.retryable, changed.detail], ['bad_request', false, { reason: 'dialog_changed', dialog, ...why }], ax)
      assert.equal(changed.message, word
        ? unread('bad_request: dialog_changed', 'Nothing was answered: the page shows a JavaScript prompt now, which is not the dialog, or not the kind, that this answer was for. An answer to the one it shows is an act dialog of its own, with name accept or dismiss, and text to fill it in.', word)
        : 'the page shows a JavaScript prompt, and this answer is for a confirm. Nothing was answered. Read what the page shows (windows lists a dialog), then answer that', ax)
    }

    // The dialog went before the answer came, in the window or by an earlier answer whose reply was lost.
    const gone = new DialogSocket()
    gone.respond = m => m.method === 'Page.handleJavaScriptDialog' ? { error: { code: -32602, message: 'No dialog is showing' } } : onePage(m)
    const late = crewOn(ax, { socket: gone, page: new CdpBackend({ wsUrl: 'ws://page/1', bundle: 'com.example.harbor', title: 'Ferry booking', webSocket: () => gone }) })
    await raise(late)
    const none = await refusedWith(late.session.act(agent, { act: 'dialog', window: late.window, name: 'accept' }))
    assert.deepEqual([none.code, none.retryable, none.detail], ['bad_request', false, { reason: 'no_dialog', dialog, ...why }], ax)
    assert.equal(none.message, word
      ? unread('bad_request: no_dialog', 'Nothing was answered now: the dialog this answer was for, a JavaScript prompt, was no longer open. It was answered before this answer arrived, by an earlier answer whose reply was lost or by a person in the browser window, and the page is not held by it.', word)
      : 'the dialog is no longer open: it was answered before this answer arrived, by an earlier answer whose reply was lost or by a person in the browser window. Nothing was answered now, and the page is not held by it. Read the page', ax)

    if (word) saysNothing([partWay, kept, pictured, other, unasked, none, trail, asking.trail, late.trail], `a refused act, ${ax}`)
    assert.deepEqual([asked, asking.asked, late.asked], [[], [], []], 'nobody is asked')
  }
})

test('an intent tells of a dialog by its kind to a caller that may not read the page: the one it raised, and the one that refused it or ended it, in its error and in its attempts', async () => {
  for (const [ax, word] of READS) {
    const dialog = toldAs(word), why = word ? { axWithheld: word } : {}
    const { session, window, trail, asked } = crewOn(ax)
    // Its click raised the dialog.
    const raised = await session.intent(agent, { verb: 'click', window, target: { selector: '#cancel' } })
    assert.deepEqual([raised.ok, raised.backendUsed, raised.dialog, raised.error], [true, 'cdp', dialog, undefined], ax)
    // With the dialog open the next one is refused: its error and the attempt that met the dialog say the kind.
    const refused = await session.intent(agent, { verb: 'click', window, target: { selector: '#cancel' } })
    assert.deepEqual([refused.ok, refused.triedBackends, refused.dialog, refused.error], [false, ['cdp'], dialog, keptOut(word)], ax)
    assert.deepEqual(refused.attempts.map(({ ms: _, ...attempt }) => attempt), [{ backend: 'cdp', ok: false, code: 'dialog_open', message: word ? unread('dialog_open', SHOWS_PROMPT, word) : KEPT_OUT }], ax)

    // A field is clicked and then given its text: the dialog that the click raises ends the intent part-way.
    const form = crewOn(ax)
    const set = await form.session.intent(agent, { verb: 'set_field', window: form.window, target: { selector: '#name' }, text: 'Bo Reed', strategy: 'cdp' })
    assert.deepEqual([set.ok, set.dialog, set.error?.code, set.error?.retryable, set.error?.detail], [false, dialog, 'dialog_open', false, { reason: 'delivery_unknown', dialog, pressesSent: 1, releasesSent: 1, typedChars: 0, ...why }], ax)
    assert.equal(set.error?.message, word ? unread('dialog_open: delivery_unknown', SHOWS_PROMPT + OPENED_PART_WAY, word)
      : `${KEPT_OUT}. It opened part-way through this act, which is not one to send again whole: detail says what went out before it, and the rest was not sent. Answer the dialog, then read the page`, ax)
    // An attempt keeps the code and the sentence of what ended it, and no detail: its sentence has no reason to say.
    assert.deepEqual(set.attempts.map(attempt => [attempt.code, attempt.message]), [['dialog_open', word ? unread('dialog_open', SHOWS_PROMPT, word) : set.error?.message]], ax)

    if (word) saysNothing([raised, refused, set, trail, form.trail], `an intent, ${ax}`)
    assert.deepEqual([asked, form.asked], [[], []], 'nobody is asked')
  }
})

test('a method sent to a page by its name, a look at the page and a pointer model on it are refused in a sentence of the kind to a caller that may not read the page, and a method that raised a dialog is told its kind', async () => {
  for (const [ax, word] of READS) {
    const dialog = toldAs(word)
    const { session, window, trail, asked, socket, registry } = crewOn(ax)
    registry.vla = pointerModel().vla
    // A method that raises a dialog has no reply: what there is to say beside it is the dialog.
    const usual = socket.respond
    socket.respond = m => { if (m.method === 'Page.navigate') { queueMicrotask(() => socket.event('Page.javascriptDialogOpening', ASKS)); return undefined } return usual(m) }
    assert.deepEqual([await session.dialogOn(agent, window), await session.cdp(agent, { window, method: 'Page.navigate', params: { url: 'https://ferry.example/' } }), await session.dialogOn(agent, window)], [undefined, undefined, dialog], ax)
    // With it open, each of the three is refused as a call that the dialog kept from the page.
    const method = await refusedWith(session.cdp(agent, { window, method: 'Runtime.evaluate', params: { expression: '1' } }))
    const look = await refusedWith(session.look(agent, { window }))
    const model = await refusedWith(session.vla(agent, { window, instruction: 'press the Cancel booking button' }))
    for (const refused of [method, look, model]) assert.deepEqual(refused.toJSON(), keptOut(word), ax)
    // A window with no page has no dialog to tell of.
    assert.deepEqual(await session.dialogOn(agent, window - 40), undefined, ax)
    // A page whose window cannot be read just then: who may read it is not known, so its dialog's words go to
    // nobody, and the word is that refusal's code.
    const dark = new OneWindow()
    const answers = dark.request.bind(dark)
    dark.request = async op => { if (op === 'windows') throw new ScreenRefusal('unavailable', 'the helper did not answer'); return answers(op) }
    const bound = dialogPage(ASKS)
    const desk = new CapabilityRegistry({ helper: dark })
    desk.attachCdp(bound.page, { window: 7 })
    await raise(bound)
    assert.deepEqual(await new DesktopSession({ registry: desk, userActive: () => false, policy: crew(ax) }).dialogOn(agent, 7), { type: 'prompt', axWithheld: 'unavailable' }, ax)

    if (word) saysNothing([method, look, model, await session.dialogOn(agent, window), trail], `a method, a look and a pointer model, ${ax}`)
    assert.deepEqual(asked, [], 'nobody is asked')
  }
})

test('a call that a person lets read the page says what its dialog says in that one answer, and no answer after it does: a read, an act with a check of an element, an intent with one', async () => {
  // A caller whose read of a window's text a person is asked for, and a person who says yes.
  const { session, window, asked } = crewOn('prompt')
  await session.act(agent, { act: 'click', window, target: { point: { x: 60, y: 22 } } })
  // The read was asked for and let through. The page gives no text while its dialog is open, and the refusal of
  // that read is the page's own, with what the dialog says: this one call was let read the page.
  const read = await refusedWith(session.ax(agent, { window }))
  assert.deepEqual([read.toJSON(), asked], [{ code: 'dialog_open', message: KEPT_OUT, retryable: false, detail: { reason: 'not_sent', dialog: ASKS } }, ['observe.ax']])
  // The yes was for that read. What comes after it is told the kind, with nobody asked again.
  const listed = await session.windows(agent)
  const kept = await refusedWith(session.act(agent, { act: 'keys', window, keys: ['return'] }))
  const answer = await session.act(agent, { act: 'dialog', window, name: 'dismiss' })
  assert.deepEqual([listed[0]?.dialog, kept.toJSON(), answer.answered, asked], [toldAs('needs_approval'), keptOut('needs_approval', { sent: false }), { ...toldAs('needs_approval'), accepted: false }, ['observe.ax']])
  saysNothing([listed, kept, answer], 'after a read that was let through')

  // An act that checks an element reads the page for it, and a person is asked for that read. With their yes
  // this act was let read the page, so its answer says the dialog it raised whole. The next answer does not.
  const check = { ax: { exactName: 'Cancel booking', exists: true }, waitMs: 0 }
  const checked = await session.act(agent, { act: 'click', window, target: { point: { x: 60, y: 22 } }, expect: check })
  assert.deepEqual([checked.dialog, checked.axWithheld, asked, (await session.windows(agent))[0]?.dialog], [ASKS, undefined, ['observe.ax', 'observe.ax'], toldAs('needs_approval')])
  // So does an intent that a person let read the page for its check.
  const other = crewOn('prompt')
  const routed = await other.session.intent(agent, { verb: 'click', window: other.window, target: { selector: '#cancel' }, expect: check })
  assert.deepEqual([routed.dialog, other.asked, (await other.session.windows(agent))[0]?.dialog], [ASKS, ['observe.ax'], toldAs('needs_approval')])
  // A caller whose read policy denies is refused the check before anything is sent, and is told nothing of the page.
  const denied = crewOn('deny')
  await raise(denied)
  const refused = await refusedWith(denied.session.act(agent, { act: 'click', window: denied.window, target: { point: { x: 60, y: 22 } }, expect: check }))
  assert.deepEqual([refused.code, denied.socket.calls().some(call => call.startsWith('mouse'))], ['policy_denied', false])
  saysNothing([refused, denied.trail], 'a check that policy denies')
})

test('an act that went to a window says the dialog it raised on the page that shows there, where the page\'s connection heard it open', async () => {
  const dialog = { type: 'alert', message: 'Tide is in' }
  const bound = dialogPage()
  const desk = new OneWindow()
  // The window's button raises an alert when it is pressed, by window events as by any other way.
  const request = desk.request.bind(desk)
  desk.request = async op => { if (op === 'act') bound.socket.event('Page.javascriptDialogOpening', dialog); return request(op) }
  const registry = new CapabilityRegistry({ helper: desk })
  registry.attachCdp(bound.page, { window: 7 })
  const session = new DesktopSession({ registry, userActive: () => false })
  // One read over DevTools first: this connection has asked for the page's events by the time the act begins.
  await session.cdp(agent, { window: 7, method: 'Runtime.evaluate', params: { expression: '1' } })
  const click = await session.act(agent, { act: 'click', window: 7, target: { point: { x: 60, y: 22 } }, method: 'event' })
  assert.deepEqual(click.dialog, dialog)
  assert.deepEqual((await session.act(agent, { act: 'dialog', window: 7, name: 'accept' })).answered, { ...dialog, accepted: true })
  // It came of this session's own act, so a caller that leaves with it open dismisses it, as it does one a click over DevTools raised.
  assert.deepEqual((await session.act(agent, { act: 'click', window: 7, target: { point: { x: 60, y: 22 } }, method: 'event' })).dialog, dialog)
  assert.deepEqual(await session.leaveDialogs(agent), { dismissed: [{ window: 7, ...dialog }], left: [] })
})

test('the first act of a session that goes to a window is heard by the page that shows there, which is asked for its events and nothing else', async () => {
  const dialog = { type: 'alert', message: 'Tide is in' }
  // A window with a page attached, whose button raises an alert when it is pressed, by window events as by any
  // other way. As a browser does, the page tells of it only to a connection that has asked for its events.
  const desk = (options: Partial<SessionOptions> = {}) => {
    const bound = dialogPage()
    const helper = new OneWindow()
    let watching = false
    const send = bound.socket.send.bind(bound.socket)
    bound.socket.send = data => { if ((JSON.parse(data) as Sent).method === 'Page.enable') watching = true; send(data) }
    const request = helper.request.bind(helper)
    helper.request = async op => { if (op === 'act' && watching) bound.socket.event('Page.javascriptDialogOpening', dialog); return request(op) }
    const registry = new CapabilityRegistry({ helper })
    registry.attachCdp(bound.page, { window: 7 })
    return { ...bound, session: new DesktopSession({ registry, userActive: () => false, ...options }) }
  }
  const click = { act: 'click', window: 7, target: { point: { x: 60, y: 22 } }, method: 'event' } as const
  // Nothing has been said to the page. The act says the dialog, and the answer that comes next reaches it.
  const first = desk()
  assert.equal(first.page.connected, false)
  assert.deepEqual([(await first.session.act(agent, click)).dialog, first.socket.calls()], [dialog, ['Page.enable']])
  assert.deepEqual([(await first.session.act(agent, { act: 'dialog', window: 7, name: 'accept' })).answered, first.socket.calls()[0]], [{ ...dialog, accepted: true }, 'Page.handleJavaScriptDialog'])
  // The events are asked for once: the next act writes nothing to the page.
  assert.deepEqual([(await first.session.act(agent, click)).dialog, first.socket.calls()], [dialog, []])
  // A caller that leaves with it open dismisses it: it came of this session's own act.
  assert.deepEqual(await first.session.leaveDialogs(agent), { dismissed: [{ window: 7, ...dialog }], left: [] })
  // An intent that goes to the window is heard the same way.
  const meant = desk()
  const result = await meant.session.intent(agent, { verb: 'click', window: 7, target: { point: { x: 60, y: 22 } }, strategy: 'event' })
  assert.deepEqual([result.dialog, meant.socket.calls()], [dialog, ['Page.enable']])
  assert.deepEqual(await meant.session.leaveDialogs(agent), { dismissed: [{ window: 7, ...dialog }], left: [] })
  // The page is asked once the rules have let the input through, and not before. Where a person is asked first,
  // nothing has been said to the page by the time they are, for an act and for an intent, and after a no the input
  // does not go. (What a session reads of a page after a refusal, to name what a person must clear, comes later.)
  for (const how of ['act', 'intent'] as const) {
    const asked: unknown[] = []
    let pageNow = (): unknown => undefined
    const kept = desk({ policy: { bundles: { 'com.example.harbor': 'prompt' } }, approvals: { requestApproval: async () => { asked.push(pageNow()); return { approved: false } } } })
    pageNow = () => [kept.page.connected, kept.socket.sent.length]
    const refused = how === 'act' ? await code(kept.session.act(agent, click))
      : (await kept.session.intent(agent, { verb: 'click', window: 7, target: { point: { x: 60, y: 22 } }, strategy: 'event' })).error?.code
    assert.deepEqual([refused, asked], ['approval_denied', [[false, 0]]], how)
  }
  // A page that does not answer, as one held by a dialog from before this connection does not, holds no act back:
  // it is asked once and waited for a moment, and the act goes to the window.
  const mute = new DialogSocket()
  mute.respond = () => undefined
  const held = new CapabilityRegistry({ helper: new OneWindow() })
  held.attachCdp(new CdpBackend({ wsUrl: 'ws://page/1', bundle: 'com.example.harbor', title: 'Ferry booking', webSocket: () => mute, stallMs: 20 }), { window: 7 })
  const patient = new DesktopSession({ registry: held, userActive: () => false })
  assert.deepEqual([(await patient.act(agent, click)).dialog, (await patient.act(agent, click)).dialog, mute.calls()], [undefined, undefined, ['Page.enable']])
  // A call over DevTools after it finds the page as it is: it is refused as a page that is not answering, by the
  // request for the events that the act made, and nothing more is written.
  const asked = await held.cdpFor(7)!.send('Runtime.evaluate', { expression: '1' }).then(() => undefined, (error: unknown) => error as ScreenRefusal)
  assert.deepEqual([asked?.code, asked?.detail?.reason, mute.calls()], ['timeout', 'page_not_answering', []])
  // A page that cannot be reached holds none back either.
  const away = new CapabilityRegistry({ helper: new OneWindow() })
  away.attachCdp(new CdpBackend({ wsUrl: 'ws://page/1', bundle: 'com.example.harbor', title: 'Ferry booking', webSocket: () => { throw new Error('refused') } }), { window: 7 })
  assert.equal((await new DesktopSession({ registry: away, userActive: () => false }).act(agent, click)).dialog, undefined)
})

test('an intent click that a dialog ends part-way says what the act says, and nothing about sending the click again', async () => {
  // A click of two whose first release raises the dialog: a press and a release are out, and the second click is not.
  const acted = watched(dialogAt(mouseEvent('mouseReleased')))
  const refused = await acted.session.act(agent, { act: 'click', window: acted.window, target: { point: { x: 60, y: 22 } }, count: 2 }).then(() => undefined, (error: unknown) => error as ScreenRefusal)
  assert.ok(endedPartWay({ pressesSent: 1, releasesSent: 1 })(refused))
  assert.equal(refused!.sent, true)
  const meant = watched(dialogAt(mouseEvent('mouseReleased')))
  const result = await meant.session.intent(agent, { verb: 'click', window: meant.window, target: { selector: '#book' }, count: 2, strategy: 'cdp' })
  assert.deepEqual([result.ok, result.sent, result.error?.code, result.error?.retryable, result.error?.message, result.dialog], [false, true, 'dialog_open', false, refused!.message, SAVED])
  // The act's detail, with where the route found its target.
  assert.deepEqual(result.error?.detail, { point: { x: 60, y: 22 }, ...refused!.detail })
  assert.doesNotMatch(result.error!.message, /send the click again|may have happened|No other route/)
  assert.deepEqual(inputTo(meant.socket), ['mouseMoved', 'mousePressed', 'mouseReleased'])
  // The same where the press raised it and the button never came up.
  const down = watched(dialogAt(mouseEvent('mousePressed')))
  const pressed = await down.session.intent(agent, { verb: 'click', window: down.window, target: { selector: '#book' }, strategy: 'cdp' })
  assert.deepEqual([pressed.sent, pressed.error?.code, pressed.error?.retryable, pressed.error?.detail], [true, 'dialog_open', false, { point: { x: 60, y: 22 }, reason: 'delivery_unknown', dialog: SAVED, pressesSent: 1, releasesSent: 0 }])
  assert.match(pressed.error!.message, /not one to send again whole: detail says what went out before it, and the rest was not sent\. Answer the dialog, then read the page$/)
  // It came of this session's input: a caller that leaves dismisses it.
  assert.deepEqual(await meant.session.leaveDialogs(agent), { dismissed: [{ window: meant.window, ...SAVED }], left: [] })
})

const DIALOG_PAGE = `<!doctype html><title>Ferry booking</title>
<style>button { position: absolute; left: 20px; width: 200px; height: 30px }</style>
<button id="cancel" style="top: 20px">Cancel booking</button>
<button id="rename" style="top: 70px">Passenger name</button>
<button id="save" style="top: 120px">Save</button>
<script>
  const said = []
  window.__said = () => said
  document.getElementById('cancel').onclick = () => said.push('confirm ' + confirm('Cancel the booking for the 9:40 sailing?'))
  document.getElementById('rename').onclick = () => said.push('prompt ' + JSON.stringify(prompt('Passenger name', 'Ada')))
  document.getElementById('save').onclick = () => { alert('Saved'); said.push('alert over'); said.push('confirm ' + confirm('Print the ticket?')) }
</script>`

/**
 * The same page, asking before it is left once Edit was clicked. It listens for that from its start, as pages that
 * ask do. A browser asks a page before leaving it only if it has heard by then that the page listens, and that word
 * travels apart from the answer to a click. A page that began to listen in the click itself can be left unasked by
 * a call sent as soon as the click is answered: the first form of this test did that, and failed on a slow machine.
 */
const ASKING_PAGE = `${DIALOG_PAGE}
<button id="edit" style="top: 170px">Edit</button>
<script>
  let unsaved = false
  addEventListener('beforeunload', event => { if (unsaved) { event.preventDefault(); event.returnValue = 'unsaved' } })
  document.getElementById('edit').onclick = () => { unsaved = true; said.push('unsaved') }
</script>`

test('a real page: a dialog comes back on the click that raised it, the page is refused until it is answered, and the answer is what the page gets', needsChrome, async () => {
  const chrome = await headlessChrome()
  try {
    const page = await chrome.open(ASKING_PAGE)
    const registry = new CapabilityRegistry()
    const window = registry.attachCdp(page)
    const session = new DesktopSession({ registry })
    const said = () => page.evaluate<string[]>('window.__said()')
    const click = async (id: string) => {
      const at = (await page.locate({ selector: `#${id}` }))!
      const started = Date.now()
      const result = await session.act(agent, { act: 'click', window, target: { point: { x: at.x, y: at.y } } })
      return { dialog: result.dialog, ms: Date.now() - started }
    }
    const answer = async (name: 'accept' | 'dismiss', text?: string) => {
      const result = await session.act(agent, { act: 'dialog', window, name, ...(text !== undefined ? { text } : {}) })
      return [result.answered?.type, result.answered?.accepted, result.dialog?.type]
    }
    const code = (run: Promise<unknown>) => run.then(() => 'ok', (error: unknown) => error instanceof ScreenRefusal ? error.code : String(error))

    // confirm: reported on the click, in the time of a click and not of a call that is never answered.
    const asked = await click('cancel')
    assert.deepEqual(asked.dialog, { type: 'confirm', message: 'Cancel the booking for the 9:40 sailing?' })
    assert.ok(asked.ms < 5_000, `the click took ${asked.ms} ms`)
    assert.deepEqual((await session.windows(agent)).map(w => [w.title, w.dialog?.type, w.frame.width > 0]), [['Ferry booking', 'confirm', true]])
    const started = Date.now()
    assert.deepEqual([
      await code(session.ax(agent, { window })), await code(session.look(agent, { window })), await code(session.act(agent, { act: 'type', window, text: 'x' })),
      await code(session.cdp(agent, { window, method: 'Runtime.evaluate', params: { expression: '1' } })),
      (await session.intent(agent, { verb: 'click', window, target: { selector: '#save' } })).error?.code,
    ], Array(5).fill('dialog_open'))
    assert.ok(Date.now() - started < 2_000, 'refused at once, with nothing sent to wait on')
    assert.deepEqual(await answer('accept'), ['confirm', true, undefined])
    assert.deepEqual(await said(), ['confirm true'])
    await click('cancel')
    assert.deepEqual(await answer('dismiss'), ['confirm', false, undefined])

    // prompt: the text given, what it held, or nothing.
    assert.deepEqual((await click('rename')).dialog, { type: 'prompt', message: 'Passenger name', defaultPrompt: 'Ada' })
    await answer('accept', 'Bo Reed')
    await click('rename')
    await answer('accept')
    await click('rename')
    await answer('dismiss')
    assert.deepEqual((await said()).slice(1), ['confirm false', 'prompt "Bo Reed"', 'prompt "Ada"', 'prompt null'])

    // One dialog after another: the answer to the first comes back with the second.
    assert.deepEqual((await click('save')).dialog, { type: 'alert', message: 'Saved' })
    assert.deepEqual(await answer('accept'), ['alert', true, 'confirm'])
    assert.deepEqual((await session.windows(agent))[0]?.dialog, { type: 'confirm', message: 'Print the ticket?' })
    assert.deepEqual(await answer('dismiss'), ['confirm', false, undefined])
    assert.deepEqual((await said()).slice(-2), ['alert over', 'confirm false'])
    assert.equal(await code(session.act(agent, { act: 'dialog', window, name: 'accept' })), 'bad_request', 'none is open now')

    // By name too: the intent that raised it succeeded, and says what the page now waits on.
    const named = await session.intent(agent, { verb: 'click', window, target: { selector: '#cancel' } })
    assert.deepEqual([named.ok, named.backendUsed, named.dialog], [true, 'cdp', { type: 'confirm', message: 'Cancel the booking for the 9:40 sailing?' }])
    assert.deepEqual(await answer('accept'), ['confirm', true, undefined])

    // Leaving a page that asks first: the raw call that raised the question ends with it. Dismiss stays, accept leaves.
    assert.equal((await click('edit')).dialog, undefined)
    assert.equal((await said()).at(-1), 'unsaved', 'the click reached the page, which asks from here on')
    const leave = async () => [await session.cdp(agent, { window, method: 'Page.navigate', params: { url: 'about:blank' } }), (await session.windows(agent))[0]?.dialog?.type]
    assert.deepEqual(await leave(), [undefined, 'beforeunload'])
    assert.deepEqual(await answer('dismiss'), ['beforeunload', false, undefined])
    assert.deepEqual((await said()).at(-1), 'unsaved', 'still on the page')
    assert.deepEqual(await leave(), [undefined, 'beforeunload'])
    assert.deepEqual(await answer('accept'), ['beforeunload', true, undefined])
    for (let i = 0; i < 200 && await page.evaluate('location.href').catch(() => '') !== 'about:blank'; i += 1) await new Promise(r => setTimeout(r, 25))
    assert.equal(await page.evaluate('location.href'), 'about:blank')
  } finally { await chrome.stop() }
})

test('a real page: a caller that leaves dismisses the dialog it raised, one that may not act leaves it, and a connection that closes on one sends nothing', needsChrome, async () => {
  const chrome = await headlessChrome()
  try {
    const first = await chrome.open(DIALOG_PAGE)
    const registry = new CapabilityRegistry()
    const window = registry.attachCdp(first)
    const session = new DesktopSession({ registry })
    const at = (await first.locate({ selector: '#cancel' }))!
    const dialog = { type: 'confirm', message: 'Cancel the booking for the 9:40 sailing?' }
    assert.deepEqual((await session.act(agent, { act: 'click', window, target: { point: { x: at.x, y: at.y } } })).dialog, dialog)
    // A caller that may only look leaves the dialog as it is, and says so.
    assert.deepEqual(await new DesktopSession({ registry, policy: { defaultProfile: 'readonly' } }).leaveDialogs(agent), { dismissed: [], left: [{ window, ...dialog, reason: 'policy_denied' }] })
    assert.equal(first.dialog?.type, 'confirm')
    // The caller whose click raised it may answer it. As it leaves, the dialog is dismissed, not left to hold the page for whoever comes next.
    assert.deepEqual(await session.leaveDialogs(agent), { dismissed: [{ window, ...dialog }], left: [] })
    registry.detachCdp(window)
    const second = new CdpBackend({ wsUrl: first.wsUrl })
    try {
      assert.deepEqual(await second.evaluate('window.__said()'), ['confirm false'])

      // A connection that closes on an open dialog sends nothing, so the dialog stays: here one the page raised by itself.
      const leaver = new CdpBackend({ wsUrl: first.wsUrl })
      await leaver.evaluate('setTimeout(() => alert("Sailing 9:40 is full"), 0)')
      for (let i = 0; i < 200 && !leaver.dialog; i += 1) await new Promise(r => setTimeout(r, 25))
      assert.deepEqual(leaver.dialog, { type: 'alert', message: 'Sailing 9:40 is full' })
      leaver.close()
      const third = new CdpBackend({ wsUrl: first.wsUrl, stallMs: 400 })
      try {
        const started = Date.now()
        const held = await third.evaluate('1').then(() => undefined, (error: unknown) => error as ScreenRefusal)
        assert.deepEqual([held?.code, held?.detail?.reason], ['timeout', 'page_not_answering'])
        assert.ok(Date.now() - started < 3_000, 'said in the time it takes to notice, not after ten seconds of waiting')
        assert.equal(third.dialog, undefined, 'it did not see the dialog open, so it cannot name or answer it')
        await assert.rejects(third.answerDialog(false), refusal('bad_request'))
        // The way out the refusal names.
        await third.send('Page.reload')
        let title = ''
        for (let i = 0; i < 200 && title !== 'Ferry booking'; i += 1) { title = await third.evaluate<string>('document.readyState === "complete" ? document.title : ""').catch(() => ''); if (!title) await new Promise(r => setTimeout(r, 25)) }
        assert.equal(title, 'Ferry booking')
        assert.deepEqual(await third.evaluate('window.__said()'), [], 'a fresh page, free again')
      } finally { third.close() }
    } finally { second.close() }
  } finally { await chrome.stop() }
})

// How much of a page a read lists

/** A link or a button as the page scripts see it, in the list a fake page hands them. */
const control = (tag: 'a' | 'button', text: string) => Object.assign(field({}), {
  tagName: tag.toUpperCase(), type: '', innerText: text,
  matches: (selector: string) => selector.split(',').includes(tag),
})
/** A timetable of 401 sailings, each a link, and one button after them. */
const timetable = () => [...Array.from({ length: 401 }, (_, i) => control('a', `Sailing ${i + 1}`)), control('button', 'Book')]
const NOT_LISTED = /^… (\d+) more elements? not listed; use query, role or exactName, or raise maxBytes$/

test('a page read says how many elements it left out, and its filters reach every element', async () => {
  const registry = new CapabilityRegistry()
  const window = registry.attachCdp(formPage(timetable()))
  const session = new DesktopSession({ registry })
  const read = async (options: object = {}) => {
    const result = await session.ax(agent, { window, ...options })
    const lines = result.text ? result.text.split('\n') : []
    const left = NOT_LISTED.exec(lines.at(-1) ?? '')
    return { truncated: result.truncated, refs: result.refs, bytes: Buffer.byteLength(result.text), listed: left ? lines.length - 1 : lines.length, left: left ? Number(left[1]) : 0, first: lines[0], lines }
  }

  // The budget of every other read: 8192 bytes unless told otherwise. What did not fit is counted, and said.
  const usual = await read()
  assert.deepEqual([usual.truncated, usual.listed + usual.left, usual.first, usual.refs], [true, 402, 'a "Sailing 1" 10,10 200x24', usual.listed])
  assert.ok(usual.bytes <= 8192 && usual.bytes > 8000 && usual.listed > 100 && usual.left > 100, `${usual.bytes} bytes, ${usual.listed} listed, ${usual.left} left`)
  const small = await read({ maxBytes: 600 })
  assert.deepEqual([small.truncated, small.listed + small.left, small.bytes <= 600, small.listed > 5], [true, 402, true, true])
  const tiny = await read({ maxBytes: 1 })
  assert.deepEqual([tiny.truncated, tiny.bytes <= 512, tiny.listed > 5], [true, true, true], 'the smallest budget is 512 bytes')
  // With room for all of it there is no cut and no notice.
  const whole = await read({ maxBytes: 65536 })
  assert.deepEqual([whole.truncated, whole.listed, whole.left, whole.lines.at(-1)], [false, 402, 0, 'button "Book" offscreen 10,12040 200x24'])

  // A filter is applied before the cut, so it finds what an unfiltered read left out.
  assert.deepEqual((await read({ query: 'sailing 401' })).lines, ['a "Sailing 401" offscreen 10,12010 200x24'])
  for (const role of ['button', 'AXButton']) assert.deepEqual([(await read({ role })).lines, (await read({ role })).truncated], [['button "Book" offscreen 10,12040 200x24'], false], role)
  const links = await read({ role: 'link' })
  assert.deepEqual([links.truncated, links.listed + links.left], [true, 401])
  assert.deepEqual((await read({ role: 'a', query: 'sailing 40', maxBytes: 65536 })).lines.map(l => l.split('"')[1]), ['Sailing 40', 'Sailing 400', 'Sailing 401'])
  assert.deepEqual((await read({ exactName: 'Sailing 4' })).lines, ['a "Sailing 4" 10,100 200x24'], 'the whole name, not a part of it')
  assert.deepEqual((await read({ exactName: 'Book', role: 'link' })).lines, [])
  assert.deepEqual((await read({ role: 'a],[x' })).lines, [], 'a role is a word, never a piece of a selector')

  // What a page has none of is refused, not passed over.
  for (const none of [{ ref: 'e12' }, { menubar: true }, { skeleton: true }]) {
    await assert.rejects(session.ax(agent, { window, ...none }), (error: unknown) => refusal('bad_request')(error) && /^a page read does not take (ref|menubar|skeleton): .*Narrow it with query, role or exactName, and size it with maxBytes$/.test((error as Error).message), JSON.stringify(none))
  }

  // Waiting takes the same filters.
  const waited = await session.ax(agent, { window, role: 'button', exactName: 'Book', waitMs: 300 })
  assert.deepEqual([waited.text, waited.reads], ['button "Book" offscreen 10,12040 200x24', 1])
  await assert.rejects(session.ax(agent, { window, exactName: 'Sailing 402', waitMs: 100 }), refusal('timeout'))
  await assert.rejects(session.ax(agent, { window, query: 'book', ref: 'e12', waitMs: 100 }), refusal('bad_request'))
})

/** `matches` as a browser answers it, for the selectors a role stands for: a list of `tag[name=value]:not([name=value])`. */
const matchesSelector = (el: { tagName: string; getAttribute(name: string): string | null }, selector: string): boolean => selector.split(',').some(one => {
  if (one === '*') return true
  const [, tag, rest] = /^([a-z0-9-]*)(.*)$/.exec(one)!
  const tests = rest!.match(/:not\(\[[^\]]+\]\)|\[[^\]]+\]/g) ?? []
  assert.equal(tests.join(''), rest, `a selector this stand-in does not read: ${one}`)
  return (!tag || tag === el.tagName.toLowerCase()) && tests.every(test => {
    const [name, value] = test.replace(/^:not\(/, '').replace(/[[\])]/g, '').split('=')
    const has = value === undefined ? el.getAttribute(name!) !== null : el.getAttribute(name!) === value
    return has !== test.startsWith(':not(')
  })
})
/** An element of a page as its scripts see it: its tag, its attributes and the text it shows, one row below the last. */
const element = (tag: string, attrs: Record<string, string> = {}, text = '') => {
  const el = Object.assign(field(attrs), { tagName: tag.toUpperCase(), innerText: text })
  return Object.assign(el, { matches: (selector: string) => matchesSelector(el, selector) })
}
/** The lines of a read, without the lines that are no element. */
const listed = (text: string): string[] => text.split('\n').filter(line => line && !line.startsWith('…'))
const namesOf = async (page: CdpBackend, options: object): Promise<string[]> => listed((await page.outline(options)).text).map(line => line.split('"')[1]!)

test('a query on a page read is looked for in what a line says of its element, never in its place and size, so a wait for a number waits', async () => {
  const fields = [element('a', {}, 'Fares'), element('button', {}, 'Book'), field({ type: 'password', placeholder: 'Passphrase' }, 'harbour-9-gull')]
  const registry = new CapabilityRegistry()
  const window = registry.attachCdp(formPage(fields))
  const session = new DesktopSession({ registry })
  const lines = async (options: object) => listed((await session.ax(agent, { window, ...options })).text)
  assert.deepEqual(await lines({}), ['a "Fares" 10,10 200x24', 'button "Book" 10,40 200x24', 'input "Passphrase" secure filled 10,70 200x24'])
  // Every line ends in numbers, and none of them is something the element says.
  for (const query of ['24', '200', '200x24', 'x2', '10,', '10,40']) assert.deepEqual(await lines({ query }), [], query)
  // Its role, its name and the words for a credential field are.
  assert.deepEqual([await lines({ query: 'fares' }), await lines({ query: 'BUTTON' }), await lines({ query: 'secure filled' })],
    [['a "Fares" 10,10 200x24'], ['button "Book" 10,40 200x24'], ['input "Passphrase" secure filled 10,70 200x24']])

  // So a wait for a number is a wait. It ends when an element says the number, not at the first look at any line.
  await assert.rejects(session.ax(agent, { window, query: '24', waitMs: 100 }), refusal('timeout'))
  fields.push(element('a', {}, 'Sailing 24'))
  fields.forEach((f, row) => { f.row = row })
  const waited = await session.ax(agent, { window, query: '24', waitMs: 100 })
  assert.deepEqual([waited.text, waited.refs, waited.reads], ['a "Sailing 24" 10,100 200x24', 1, 1])

  // A page that answers with the text itself is searched the same way, in what comes before the place and size.
  const texted = Object.assign(formPage([]), { evaluate: async () => 'button "Save" 10,10 80x24\nlink "Help" offscreen 10,900 40x16' })
  assert.deepEqual([(await texted.outline({ query: '80x24' })).text, (await texted.outline({ query: '10,' })).text, (await texted.outline({ query: 'offscreen' })).text], ['', '', ''])
  assert.deepEqual([(await texted.outline({ query: 'HELP' })).text, (await texted.outline({ query: 'help' })).shown], ['link "Help" offscreen 10,900 40x16', 1])
})

test('a query and an exact name find a name as it is typed on a keyboard: straight quotes and plain hyphens for the typographic ones', async () => {
  const page = formPage([element('button', {}, 'Don\u2019t save'), element('a', {}, 'Wi\u2011Fi on board'), element('a', {}, 'Fares \u201Cfrom\u201D 4')])
  assert.deepEqual([await namesOf(page, { query: "don't" }), await namesOf(page, { query: 'wi-fi' }), await namesOf(page, { query: '"from"' })], [['Don\u2019t save'], ['Wi\u2011Fi on board'], ['Fares \u201Cfrom\u201D 4']])
  assert.deepEqual([await namesOf(page, { exactName: "Don't save" }), await namesOf(page, { exactName: 'Wi-Fi on board' })], [['Don\u2019t save'], ['Wi\u2011Fi on board']])
  // The other way round too, and the name as the page writes it finds it as before.
  assert.deepEqual([await namesOf(page, { query: 'don\u2019t' }), await namesOf(page, { exactName: 'Don\u2019t save' })], [['Don\u2019t save'], ['Don\u2019t save']])
  // An exact name is still the whole name, in the same case.
  assert.deepEqual([await namesOf(page, { exactName: "don't save" }), await namesOf(page, { exactName: "Don't" })], [[], []])
})

test('a role on a page read is taken in any case, with or without its prefix, and names what a window read names by it', async () => {
  const fields = [
    element('h1', {}, 'Timetable'), element('button', {}, 'Search'), element('input', { placeholder: 'Passenger' }),
    element('input', { type: 'checkbox', 'aria-label': 'Return trip' }), element('input', { type: 'radio', 'aria-label': 'Upper deck' }),
    element('input', { type: 'submit', 'aria-label': 'Book' }), element('textarea', { placeholder: 'Notes for this booking' }), element('div', { role: 'heading' }, 'Decks'),
    element('input', { type: 'range', 'aria-label': 'Bikes' }), element('input', { type: 'reset', 'aria-label': 'Clear' }), element('input', { type: 'file', 'aria-label': 'Ticket' }),
  ]
  // A document that answers a selector, which is how a target's lookup asks for the elements of a role.
  const world = formWorld(fields)
  const page = formPage(fields, { ...world, document: { ...world.document, querySelectorAll: (selector: string) => fields.filter(f => matchesSelector(f, selector)) } })
  for (const role of ['button', 'Button', 'AXButton', 'axbutton', 'AXBUTTON']) assert.deepEqual(await namesOf(page, { role }), ['Search', 'Book', 'Clear'], role)
  // A heading is one by its tag as well as by its role.
  for (const role of ['heading', 'AXHeading']) assert.deepEqual(await namesOf(page, { role }), ['Timetable', 'Decks'], role)
  // A text field takes text. A checkbox, a radio button, a slider and a button are inputs of other kinds, each
  // under its own role. An input that has no role word of its own is still an input, by its tag.
  for (const role of ['textfield', 'AXTextField']) assert.deepEqual(await namesOf(page, { role }), ['Passenger', 'Notes for this booking'], role)
  assert.deepEqual([await namesOf(page, { role: 'checkbox' }), await namesOf(page, { role: 'AXRadioButton' }), await namesOf(page, { role: 'radio' }), await namesOf(page, { role: 'AXSlider' })],
    [['Return trip'], ['Upper deck'], ['Upper deck'], ['Bikes']])
  assert.deepEqual(await namesOf(page, { role: 'input' }), ['Passenger', 'Return trip', 'Upper deck', 'Book', 'Bikes', 'Clear', 'Ticket'])
  // A target is aimed by the same role words.
  assert.deepEqual([(await page.locate({ name: 'Search', role: 'axbutton' }))?.y, (await page.locate({ name: 'Timetable', role: 'AXHeading' }))?.y, await page.locate({ name: 'Return trip', role: 'textfield' })], [52, 22, undefined])
  // So text typed at a name goes to the field that takes text, not to a button whose name is that word.
  assert.deepEqual([(await page.locate({ name: 'Book', role: 'textfield' }))?.tag, (await page.locate({ name: 'Book' }))?.tag], ['textarea', 'input'])
})

test('the result of a page read counts what its text lists and what it left out, as the read of a window does', async () => {
  const registry = new CapabilityRegistry()
  const window = registry.attachCdp(formPage(timetable()))
  const session = new DesktopSession({ registry })
  const usual = await session.ax(agent, { window })
  const left = Number(NOT_LISTED.exec(usual.text.split('\n').at(-1)!)![1])
  assert.deepEqual([usual.truncated, usual.refs, usual.omitted, usual.refs + left], [true, listed(usual.text).length, left, 402])
  // A read with room for all of it left nothing out, and a search that found nothing listed nothing.
  const whole = await session.ax(agent, { window, maxBytes: 65536 })
  assert.deepEqual([whole.truncated, whole.refs, 'omitted' in whole], [false, 402, false])
  const none = await session.ax(agent, { window, query: 'no such sailing' })
  assert.deepEqual([none.text, none.refs, 'omitted' in none], ['', 0, false])
  // A wait hands on the counts of the read that ended it.
  const links = await session.ax(agent, { window, role: 'link', waitMs: 100 })
  assert.deepEqual([links.truncated, links.refs + links.omitted!, links.reads], [true, 401, 1])
})

test('a line of a page read says offscreen for an element outside the viewport, and no search finds that word', async () => {
  // A viewport 600 high, and a sailing every 30: the twenty-first is the first below it.
  const page = formPage(timetable())
  const lines = (await page.outline({ maxBytes: 65536 })).text.split('\n')
  assert.deepEqual(lines.slice(18, 22), ['a "Sailing 19" 10,550 200x24', 'a "Sailing 20" 10,580 200x24', 'a "Sailing 21" offscreen 10,610 200x24', 'a "Sailing 22" offscreen 10,640 200x24'])
  assert.equal(lines.filter(line => / offscreen \d+,\d+ \d+x\d+$/.test(line)).length, 382)
  // It says where an element is, as the numbers after it do. It is not something the element says.
  assert.deepEqual([(await page.outline({ query: 'offscreen' })).total, (await page.outline({ query: 'screen' })).total], [0, 0])
  // Above the viewport and beside it are outside it too. An element that only reaches into it is in it.
  const at = (left: number, top: number) => Object.assign(element('a', {}, 'Fares'), { getBoundingClientRect: () => ({ left, top, right: left + 200, bottom: top + 24, width: 200, height: 24 }) })
  const around = formPage([at(10, -40), at(10, -20), at(-300, 10), at(-150, 10), at(900, 10), at(700, 10)])
  assert.deepEqual((await around.outline()).text.split('\n').map(line => line.includes(' offscreen ')), [true, false, true, false, true, false])
})

test('a page read says in a line of its own how many names it cut, before the line for what it left out', async () => {
  const long = (i: number) => element('a', {}, `Sailing ${i} ` + 'by way of the outer reef '.repeat(4))
  // One cut name on a whole read.
  const one = await formPage([element('a', {}, 'Fares'), long(1)]).outline()
  assert.deepEqual([one.text.split('\n').at(-1), one.clipped, one.truncated], ['… 1 text cut short', 1, false])
  // A cut read makes room for both lines, counts only the names it shows, and stays inside its bytes.
  const cut = await formPage(Array.from({ length: 30 }, (_, i) => long(i + 1))).outline({ maxBytes: 1024 })
  const tail = cut.text.split('\n').slice(-2)
  assert.deepEqual([cut.truncated, tail[0], cut.clipped, cut.shown + Number(NOT_LISTED.exec(tail[1]!)![1])], [true, `… ${cut.shown} texts cut short`, cut.shown, 30])
  assert.ok(cut.shown > 3 && Buffer.byteLength(cut.text) <= 1024, `${cut.shown} shown in ${Buffer.byteLength(cut.text)} bytes`)
  // No name cut, no such line.
  assert.equal((await formPage(timetable()).outline({ maxBytes: 600 })).text.split('\n').filter(line => line.startsWith('…')).length, 1)
})

test('the bytes of a page read: maxBytes 0 is the smallest budget, a read that fills its bytes exactly is whole, and a long role attribute hides nothing', async () => {
  // As for a window: 0 is a number, and the smallest budget is 512 bytes. Only a read that names no size has 8192.
  const tiny = await formPage(timetable()).outline({ maxBytes: 0 })
  assert.deepEqual([tiny.truncated, Buffer.byteLength(tiny.text) <= 512, tiny.shown > 5], [true, true, true])
  assert.ok(Buffer.byteLength((await formPage(timetable()).outline({ maxBytes: Number.NaN })).text) > 8000)

  // Thirty sailings are more than the smallest budget. A budget of exactly their bytes holds them all, and one byte less does not.
  const thirty = () => formPage(timetable().slice(0, 30))
  const all = (await thirty().outline({ maxBytes: 65536 })).text
  const exact = await thirty().outline({ maxBytes: Buffer.byteLength(all) })
  assert.deepEqual([Buffer.byteLength(all) > 512, exact.truncated, exact.text === all], [true, false, true])
  assert.equal((await thirty().outline({ maxBytes: Buffer.byteLength(all) - 1 })).truncated, true)

  // One element cannot take the bytes of the rest: a role attribute is shown to 40 characters.
  const odd = formPage([element('div', { role: 'x'.repeat(70_000) }, 'Odd'), ...timetable().slice(0, 5)])
  assert.deepEqual((await odd.outline()).text.split('\n').slice(0, 2), [`${'x'.repeat(40)} "Odd" 10,10 200x24`, 'a "Sailing 1" 10,40 200x24'])
  assert.deepEqual([(await odd.outline()).truncated, (await odd.outline()).shown], [false, 6])
})

test('an empty exact name names no element of a page', async () => {
  const page = formPage([element('input', {}), element('a', {}, 'Fares')])
  assert.deepEqual((await page.outline()).text.split('\n'), ['input "" 10,10 200x24', 'a "Fares" 10,40 200x24'])
  assert.deepEqual([(await page.outline({ exactName: '' })).text, (await page.outline({ exactName: '' })).total], ['', 0])
})

test('a real page of 401 links and a button: the read is cut where it says, and a filter finds the rest', needsChrome, async () => {
  const chrome = await headlessChrome()
  try {
    const page = await chrome.open(`<!doctype html><title>Ferry timetable</title><style>a { display: block; height: 20px }</style>
      ${Array.from({ length: 401 }, (_, i) => `<a href="#s${i + 1}">Sailing ${i + 1}</a>`).join('')}
      <button id="book">Book</button><div role="tab
        list"><span role="tab">Morning</span></div>`)
    const registry = new CapabilityRegistry()
    const window = registry.attachCdp(page)
    const session = new DesktopSession({ registry })
    const read = async (options: object = {}) => {
      const result = await session.ax(agent, { window, ...options })
      const lines = result.text ? result.text.split('\n') : []
      const left = NOT_LISTED.exec(lines.at(-1) ?? '')
      return { truncated: result.truncated, refs: result.refs, omitted: result.omitted, bytes: Buffer.byteLength(result.text), listed: left ? lines.length - 1 : lines.length, left: left ? Number(left[1]) : 0, names: lines.map(l => l.split('"')[1]), lines }
    }
    const usual = await read()
    assert.deepEqual([usual.truncated, usual.listed + usual.left, usual.names[0], usual.bytes <= 8192], [true, 404, 'Sailing 1', true])
    assert.ok(usual.listed > 100 && usual.left > 100, `${usual.listed} listed, ${usual.left} left`)
    // The result counts what the text says: the lines it lists, and the elements its last line says it left out.
    assert.deepEqual([usual.refs, usual.omitted], [usual.listed, usual.left])
    const whole = await read({ maxBytes: 65536 })
    assert.deepEqual([whole.truncated, whole.listed, whole.left, whole.names.slice(-3)], [false, 404, 0, ['Book', 'Morning', 'Morning']])
    assert.deepEqual([whole.refs, whole.omitted], [404, undefined])
    // The first link is in the viewport and the last is far below it, which its line says before its place.
    assert.deepEqual([/ offscreen /.test(whole.lines[0]!), / offscreen \d+,\d+ \d+x\d+$/.test(whole.lines[400]!)], [false, true])
    // A number is looked for in what an element says, never in where it is: every link here is 20 high.
    assert.deepEqual((await read({ query: '20', maxBytes: 65536 })).names, [20, 120, ...Array.from({ length: 10 }, (_, i) => 200 + i), 220, 320].map(n => `Sailing ${n}`))
    await assert.rejects(session.ax(agent, { window, query: 'x20', waitMs: 100 }), refusal('timeout'))
    // One element is one line, whatever its role attribute holds.
    assert.match(whole.lines.at(-2)!, /^tab list "Morning" /)

    assert.deepEqual((await read({ query: 'sailing 401' })).names, ['Sailing 401'])
    assert.deepEqual([(await read({ role: 'button' })).names, (await read({ role: 'AXButton' })).names, (await read({ role: 'tab' })).names], [['Book'], ['Book'], ['Morning']])
    const links = await read({ role: 'link' })
    assert.deepEqual([links.truncated, links.listed + links.left], [true, 401])
    assert.deepEqual((await read({ exactName: 'Sailing 4' })).names, ['Sailing 4'])
    assert.deepEqual((await read({ role: 'link', query: 'sailing 39', maxBytes: 65536 })).names, ['Sailing 39', ...Array.from({ length: 10 }, (_, i) => `Sailing ${390 + i}`)])
    await assert.rejects(session.ax(agent, { window, ref: 'e12' }), refusal('bad_request'))
    const waited = await session.ax(agent, { window, role: 'button', waitMs: 500 })
    assert.deepEqual([waited.text.split('"')[1], waited.truncated], ['Book', false])
  } finally { await chrome.stop() }
})

test('a real page: a filter takes a name as it is typed and a role as a window read names it, and a number that names an element finds it', needsChrome, async () => {
  const chrome = await headlessChrome()
  try {
    // The typographic characters are written as entities: the page is loaded from a URL that names no character set.
    const page = await chrome.open(`<!doctype html><title>Ferry booking</title>
      <h1>Timetable</h1><h4>Decks</h4>
      <button type="button">Don&rsquo;t save</button> <a href="#wifi">Wi&#8209;Fi on board</a>
      <input placeholder="Passenger"> <input type="checkbox" aria-label="Return trip"> <input type="radio" aria-label="Upper deck">
      <input type="range" aria-label="Bikes" min="0" max="10" value="3"> <input type="submit" value="Book"> <textarea placeholder="Notes for this booking"></textarea>
      <ferry-slider id="cars" role="slider" style="display:block;width:200px;height:24px"></ferry-slider>`)
    await page.evaluate('document.getElementById("cars").value = 50; 0')
    const names = (options: object = {}) => namesOf(page, options)
    const dont = 'Don\u2019t save', wifi = 'Wi\u2011Fi on board'
    assert.deepEqual(await names(), ['Timetable', dont, wifi, 'Passenger', 'Return trip', 'Upper deck', 'Bikes', 'Book', 'Notes for this booking', '50'])
    // A straight quote and a plain hyphen find the typographic ones, in a search and in an exact name.
    assert.deepEqual([await names({ query: "don't" }), await names({ exactName: "Don't save" }), await names({ query: 'wi-fi' }), await names({ exactName: 'Wi-Fi on board' })], [[dont], [dont], [wifi], [wifi]])
    // A role in any case, with or without its prefix. A text field takes text, and the other inputs have their own roles.
    for (const role of ['button', 'axbutton', 'AXButton']) assert.deepEqual(await names({ role }), [dont, 'Book'], role)
    assert.deepEqual([await names({ role: 'AXHeading' }), await names({ role: 'textfield' }), await names({ role: 'checkbox' }), await names({ role: 'AXRadioButton' }), await names({ role: 'slider' })],
      [['Timetable'], ['Passenger', 'Notes for this booking'], ['Return trip'], ['Upper deck'], ['Bikes', '50']])
    // A target is aimed by the same role words: a heading by its tag, and text typed at a name goes to the field that
    // takes text, not to the button of that name.
    assert.deepEqual([(await page.locate({ name: 'Decks', role: 'AXHeading' }))?.tag, (await page.locate({ name: 'Book', role: 'textfield' }))?.tag, (await page.locate({ name: 'Book' }))?.tag], ['h4', 'textarea', 'input'])
    // The number a read prints as the name of a control the page built is a name a target finds it by.
    assert.deepEqual([(await page.locate({ name: '50' }))?.tag, (await page.locate({ name: '50' }))?.text], ['ferry-slider', '50'])
  } finally { await chrome.stop() }
})

/** A page that is not there whose document answers a selector: a page read asks it for the elements it lists, and a target's lookup for those of a role. */
const answering = (parts: ReturnType<typeof element>[]) => {
  const world = formWorld(parts)
  return formPage(parts, { ...world, document: { ...world.document, querySelectorAll: (selector: string) => parts.filter(part => part.matches(selector)) } })
}
/** An element that holds something, as a browser answers for its `value`: a number for a slider, a progress bar, a meter and a list item, a string for a button. */
const holding = (value: unknown, tag: string, attrs: Record<string, string> = {}, text = '') => Object.assign(element(tag, attrs, text), { value })
/** What a target finds on such a page: the tag of the element and its row, counted from 0. */
const rowOf = async (page: CdpBackend, query: Parameters<CdpBackend['locate']>[0]) => { const found = await page.locate(query); return found && `${found.tag} ${(found.y - 22) / 30}` }

test('a name that is a number finds the element that shows the number, and one that only holds it where a page read names it by the number: by the whole of it, with no label and no text, and nothing that a read leaves out', async () => {
  const item = (text: string) => holding(0, 'li', {}, text), button = (text: string) => holding('', 'button', {}, text)
  const slider = (value = 50, attrs: Record<string, string> = {}) => holding(value, 'ferry-slider', { role: 'slider', ...attrs })
  // A list of pages above a keypad. Every list item holds a number, 0, and none of them is the 0 that was asked for.
  const keypad = answering([item('Timetable'), item('Fares'), button('1'), button('0')])
  assert.deepEqual([await rowOf(keypad, { name: '0' }), await rowOf(keypad, { text: '0' }), await rowOf(keypad, { name: '1' })], ['button 3', 'button 3', 'button 2'])
  // A meter at 3 beside the button that says 3, and a slider at 50 beside the button that says 50: what shows the
  // words goes first. Where the slider is meant, its role says so.
  assert.equal(await rowOf(answering([holding(3, 'meter'), button('3')]), { name: '3' }), 'button 1')
  const beside = answering([slider(), button('50')])
  assert.deepEqual([await rowOf(beside, { name: '50' }), await rowOf(beside, { text: '50' }), await rowOf(beside, { name: '50', role: 'slider' })], ['button 1', 'button 1', 'ferry-slider 0'])
  // Alone, the slider is found by the number a read prints as its name, and only by the whole of it.
  const alone = answering([slider()])
  assert.deepEqual(await namesOf(alone, {}), ['50'])
  assert.deepEqual([await rowOf(alone, { name: '50' }), await rowOf(alone, { text: '50' }), await rowOf(alone, { name: '5' }), await rowOf(alone, { name: '0' })], ['ferry-slider 0', 'ferry-slider 0', undefined, undefined])
  assert.deepEqual([await rowOf(answering([slider(0.5)]), { name: '0.5' }), await rowOf(answering([slider(0.5)]), { name: '.5' })], ['ferry-slider 0', undefined])
  // A whole name goes before a text that only has the words in it, as a label does.
  const loading = answering([element('p', {}, '10 cars on deck'), holding(0, 'progress', { role: 'progressbar' })])
  assert.deepEqual([await rowOf(loading, { name: '0' }), await rowOf(loading, { name: '10' })], ['progress 1', 'p 0'])
  // What a read names otherwise, or does not list, is not found by the number it holds. Each is alone on its page,
  // so nothing else there has the number, and the read and the lookup say the same of every one.
  const cases: [what: string, part: () => ReturnType<typeof holding>, number: string, named: boolean][] = [
    ['a slider that nothing else names', () => slider(), '50', true],
    ['a progress bar with a role, at zero', () => holding(0, 'progress', { role: 'progressbar' }), '0', true],
    ['a slider with a label', () => slider(50, { 'aria-label': 'Volume' }), '50', false],
    ['a control with a text of its own', () => holding(2, 'ferry-step', { role: 'spinbutton' }, 'Cars'), '2', false],
    ['a meter with no role, which a read does not list', () => holding(3, 'meter'), '3', false],
    ['a progress bar with no role', () => holding(0, 'progress'), '0', false],
    ['a list item', () => item('Timetable'), '0', false],
    ['a control for a one-time code', () => holding(737, 'ferry-code', { role: 'spinbutton', autocomplete: 'one-time-code' }), '737', false],
  ]
  for (const [what, part, number, named] of cases) {
    const page = answering([part()])
    assert.deepEqual([(await namesOf(page, { exactName: number })).length === 1, await rowOf(page, { name: number }) !== undefined], [named, named], what)
  }
  // Its label and its text are what such an element is found by.
  assert.deepEqual([await rowOf(answering([slider(50, { 'aria-label': 'Volume' })]), { name: 'volume' }), await rowOf(answering([holding(2, 'ferry-step', { role: 'spinbutton' }, 'Cars')]), { name: 'cars' })], ['ferry-slider 0', 'ferry-step 0'])
})

test('the number of a list item is its place in the list and names nothing: a page read gives an item with a role and no text no name, and no target finds an item by a number', async () => {
  // A menu as a list: a rule between its items, an item that shows a picture and no text, to which the page gave
  // the place 3, and an item with a text. Below it a progress bar at zero, which a read does name by its number.
  const page = answering([holding(0, 'li', { role: 'separator' }), holding(3, 'li', { role: 'menuitem' }), holding(0, 'li', { role: 'menuitem' }, 'Fares'), holding(0, 'progress', { role: 'progressbar' })])
  assert.deepEqual(listed((await page.outline()).text), ['separator "" 10,10 200x24', 'menuitem "" 10,40 200x24', 'menuitem "Fares" 10,70 200x24', 'progressbar "0" 10,100 200x24'])
  assert.deepEqual([await namesOf(page, { exactName: '0' }), await namesOf(page, { exactName: '3' }), await namesOf(page, { query: '3' })], [['0'], [], []])
  // A target by a number finds the bar, and no item: not by its role either, and not alone on a page.
  assert.deepEqual([await rowOf(page, { name: '0' }), await rowOf(page, { name: '0', role: 'progressbar' }), await rowOf(page, { name: '0', role: 'separator' }), await rowOf(page, { name: '3' }), await rowOf(page, { name: '3', role: 'menuitem' })],
    ['progress 3', 'progress 3', undefined, undefined, undefined])
  assert.equal(await rowOf(answering([holding(0, 'li', { role: 'separator' })]), { name: '0' }), undefined)
})

test('a real page: a click by a name that is a number is heard by the button that shows it, on a page with list items, a progress bar and meters, and only what a read names by a number is found by one', needsChrome, async () => {
  const chrome = await headlessChrome()
  try {
    const page = await chrome.open(`<!doctype html><title>Ferry booking</title><body style="margin: 0; font: 16px/24px sans-serif">
      <ul style="margin: 0"><li><a href="#timetable" style="display: block">Timetable</a></li><li>Fares</li></ul>
      <ol style="margin: 0"><li value="3">Car deck</li></ol>
      <div><button id="one" type="button">1</button> <button id="zero" type="button">0</button> <button id="three" type="button">3</button></div>
      <div><progress id="load" value="0" max="10"></progress> <meter id="tide" value="3" max="10"></meter> <meter id="swell" value="6" max="10"></meter></div>
      <ul role="menu" style="margin: 0; padding: 0; list-style: none"><li role="menuitem">Day ticket</li><li id="rule" role="separator" style="height: 4px; background: gray"></li></ul>
      <ferry-slider id="cars" role="slider" style="display: block; width: 200px; height: 24px"></ferry-slider>
      <ferry-slider id="bikes" role="slider" aria-label="Bikes" style="display: block; width: 200px; height: 24px"></ferry-slider>
      <script>
        const clicks = []
        window.__clicks = () => clicks.splice(0)
        document.addEventListener('click', event => clicks.push(event.target.id || event.target.tagName.toLowerCase()))
        document.getElementById('zero').addEventListener('click', () => { document.title = 'Zero pressed' })
        document.getElementById('cars').value = 50
        document.getElementById('bikes').value = 7
      </script>`)
    // What the page itself answers for `value`: a number for every list item, 0 where the page gave it no place,
    // as for the bar and the meters.
    assert.deepEqual(await page.evaluate('Array.from(document.querySelectorAll("li,progress,meter"), e => e.tagName.toLowerCase() + " " + typeof e.value + " " + e.value)'),
      ['li number 0', 'li number 0', 'li number 3', 'progress number 0', 'meter number 3', 'meter number 6', 'li number 0', 'li number 0'])
    const registry = new CapabilityRegistry()
    const window = registry.attachCdp(page)
    const session = new DesktopSession({ registry })
    const clicks = () => page.evaluate<string[]>('window.__clicks()')
    const click = async (target: { name?: string; text?: string }) => {
      const result = await session.intent(agent, { verb: 'click', window, target, strategy: 'cdp' })
      return [result.ok, result.sent, result.error?.detail?.reason, await clicks()]
    }
    // The number that was asked for is on a button, and that button hears the click: not the first list item, whose
    // middle is on its link, and no meter. The page is where it was, and the button did what it does.
    assert.deepEqual(await click({ name: '0' }), [true, true, undefined, ['zero']])
    assert.deepEqual(await click({ text: '0' }), [true, true, undefined, ['zero']])
    assert.deepEqual([await page.evaluate('location.hash'), await page.evaluate('document.title')], ['', 'Zero pressed'])
    assert.deepEqual(await click({ name: '3' }), [true, true, undefined, ['three']])
    assert.deepEqual(await click({ name: '1' }), [true, true, undefined, ['one']])
    // The slider that a read names 50 is found by it. The slider with a label is not found by the 7 it holds, nor a
    // meter by its 6, nor the first slider by a part of its number: nothing is sent.
    assert.deepEqual(await click({ name: '50' }), [true, true, undefined, ['cars']])
    for (const name of ['7', '6', '5']) assert.deepEqual(await click({ name }), [false, false, 'target_not_found', []], name)
    assert.deepEqual(await click({ name: 'Bikes' }), [true, true, undefined, ['bikes']])
    // A read lists the link, the buttons, the menu and the sliders. The rule of the menu has no name, where its
    // place in the list would be one, and the slider with a label is named by the label. No target finds the rule by
    // a 0, where nothing else of its role is on the page.
    assert.deepEqual(await namesOf(page, {}), ['Timetable', '1', '0', '3', 'Day ticket', 'Day ticket', '', '50', 'Bikes'])
    assert.equal(await page.locate({ name: '0', role: 'separator' }), undefined)
  } finally { await chrome.stop() }
})

test('a form value is no name: what an element holds finds it only where a page read names it by that, a button, a checkbox and a radio button are named by nothing a form sends for them, and a range is found by its number after what shows it', async () => {
  const button = (text: string) => holding('', 'button', {}, text)
  // Each kind of control with what a browser answers for its `value`: the line a read gives it, whether the words
  // of that value find it alone on a page, and what they find where a button beside it shows them.
  const kinds: [kind: string, control: () => ReturnType<typeof holding>, words: string, line: string, alone: boolean, beside: 'the control' | 'the button'][] = [
    ['a button with a text, whose form value is 1', () => holding('1', 'button', { value: '1' }, 'Add a bike'), '1', 'button "Add a bike"', false, 'the button'],
    ['a button with no text, whose form value is del', () => holding('del', 'button', { value: 'del' }), 'del', 'button ""', false, 'the button'],
    ['an input that is a submit button and says Book', () => holding('Book', 'input', { type: 'submit' }), 'book', 'input "Book"', true, 'the control'],
    ['an input that is a button and says Clear', () => holding('Clear', 'input', { type: 'button' }), 'clear', 'input "Clear"', true, 'the control'],
    ['an input that is a reset button and says Start again', () => holding('Start again', 'input', { type: 'reset' }), 'start again', 'input "Start again"', true, 'the control'],
    ['a checkbox the page gave no value, for which a form sends on', () => holding('on', 'input', { type: 'checkbox' }), 'on', 'input ""', false, 'the button'],
    ['a checkbox with a label, whose form value is 1', () => holding('1', 'input', { type: 'checkbox', 'aria-label': 'Return trip' }), '1', 'input "Return trip"', false, 'the button'],
    ['a radio button whose form value is upper', () => holding('upper', 'input', { type: 'radio' }), 'upper', 'input ""', false, 'the button'],
    ['a range at 3', () => holding('3', 'input', { type: 'range' }), '3', 'input "3"', true, 'the button'],
    ['a range with a label, at 3', () => holding('3', 'input', { type: 'range', 'aria-label': 'Bikes' }), '3', 'input "Bikes"', false, 'the button'],
    ['a select whose chosen option sends 0', () => holding('0', 'select', {}, 'All routes\nExpress'), '0', 'select "All routes Express"', false, 'the button'],
    ['a select to which the browser gives no text', () => holding('0', 'select'), '0', 'select ""', false, 'the button'],
    ['an option in a list, which sends 2', () => holding('2', 'option', { value: '2' }, 'Express'), '2', '', false, 'the button'],
    ['a control the page built, with a role, that holds express', () => holding('express', 'ferry-toggle', { role: 'switch' }), 'express', 'switch "express"', true, 'the control'],
    ['a control the page built with no role, which a read does not list', () => holding('express', 'ferry-toggle'), 'express', '', false, 'the button'],
    ['a field that holds Ada Lark', () => holding('Ada Lark', 'input', { placeholder: 'Passenger' }), 'ada lark', 'input "Ada Lark"', true, 'the control'],
    ['a field with a label, that holds Ada Lark', () => holding('Ada Lark', 'input', { 'aria-label': 'Passenger' }), 'ada lark', 'input "Passenger"', false, 'the button'],
    ['a number field that holds 1', () => holding('1', 'input', { type: 'number' }), '1', 'input "1"', true, 'the control'],
    ['a text area that holds Window seat', () => holding('Window seat', 'textarea'), 'window seat', 'textarea "Window seat"', true, 'the control'],
  ]
  for (const [kind, control, words, line, alone, beside] of kinds) {
    const one = answering([control()])
    assert.deepEqual([listed((await one.outline()).text), await rowOf(one, { name: words }) !== undefined], [line ? [`${line} 10,10 200x24`] : [], alone], kind)
    assert.equal(await rowOf(answering([control(), button(words)]), { name: words }), beside === 'the control' ? `${control().tagName.toLowerCase()} 0` : 'button 1', kind)
  }
  // The range is the one found where its role says so, and by the whole of its number only.
  const range = (value: string) => holding(value, 'input', { type: 'range' })
  assert.deepEqual([await rowOf(answering([range('3'), button('3')]), { name: '3', role: 'slider' }), await rowOf(answering([range('30')]), { name: '3' }), await rowOf(answering([range('30')]), { name: '30' })], ['input 0', undefined, 'input 0'])
  // A field that a read names by what it holds is found by a part of it, as by a part of any label. One with a
  // label is found by the label, and an option by the text it shows.
  const who = () => holding('Ada Lark', 'input', { placeholder: 'Passenger' }), labelled = () => holding('Ada Lark', 'input', { 'aria-label': 'Passenger' })
  assert.deepEqual([await rowOf(answering([who()]), { name: 'lark' }), await rowOf(answering([labelled()]), { name: 'lark' }), await rowOf(answering([labelled()]), { name: 'passenger' }), await rowOf(answering([holding('2', 'option', { value: '2' }, 'Express')]), { name: 'express' })],
    ['input 0', undefined, 'input 0', 'option 0'])
})

test('a real page: words find the button that shows them and not a checkbox, a radio button, a button or a select by what a form sends for it, a range after the button that shows its number, and a field by what it holds only where a read names it so', needsChrome, async () => {
  const chrome = await headlessChrome()
  try {
    const page = await chrome.open(`<!doctype html><title>Ferry booking</title><body style="margin: 0; font: 16px/24px sans-serif">
      <div><input id="mail" type="checkbox"> <button id="on" type="button">On</button></div>
      <div><button id="add" type="button" value="1">Add a bike</button> <button id="one" type="button">1</button></div>
      <div><input id="book" type="submit" value="Book"> <input id="upper" type="radio" value="upper"> <button id="up" type="button">Upper</button></div>
      <div><input id="bikes" type="range" min="0" max="10" value="3"> <button id="three" type="button">3</button></div>
      <div><select id="route"><option value="0">All routes</option><option value="9">Express</option></select> <button id="zero" type="button">0</button></div>
      <div><input id="who" placeholder="Passenger" value="Ada Lark"> <input id="seat" aria-label="Seat" value="12A"></div>
      <div><textarea id="notes">Window seat</textarea></div>
      <script>
        const clicks = []
        window.__clicks = () => clicks.splice(0)
        document.addEventListener('click', event => clicks.push(event.target.id || event.target.tagName.toLowerCase()))
      </script>`)
    // What the page itself answers for the `value` of each control: text, the form value where it shows none.
    assert.deepEqual(await page.evaluate('["mail", "add", "book", "upper", "bikes", "route", "who", "seat", "notes"].map(id => typeof document.getElementById(id).value + " " + document.getElementById(id).value)'),
      ['string on', 'string 1', 'string Book', 'string upper', 'string 3', 'string 0', 'string Ada Lark', 'string 12A', 'string Window seat'])
    const registry = new CapabilityRegistry()
    const window = registry.attachCdp(page)
    const session = new DesktopSession({ registry })
    const clicks = () => page.evaluate<string[]>('window.__clicks()')
    const click = async (target: { name?: string; role?: string }) => {
      const result = await session.intent(agent, { verb: 'click', window, target, strategy: 'cdp' })
      return [result.ok, result.sent, result.error?.detail?.reason, await clicks()]
    }
    // The words are on a button, and that button hears the click: not the checkbox for which a form sends "on",
    // not the button whose form value is 1, not the radio button, not the select whose chosen option sends 0.
    assert.deepEqual(await click({ name: 'On' }), [true, true, undefined, ['on']])
    assert.deepEqual(await click({ name: '1' }), [true, true, undefined, ['one']])
    assert.deepEqual(await click({ name: 'Upper' }), [true, true, undefined, ['up']])
    assert.deepEqual(await click({ name: '0' }), [true, true, undefined, ['zero']])
    // An input that is a button shows its value, and is found by it as before.
    assert.deepEqual(await click({ name: 'Book' }), [true, true, undefined, ['book']])
    // A field is found by what it holds where a read names it so. One with a label is found by the label, and by
    // what it holds nothing is found and nothing is sent.
    assert.deepEqual(await click({ name: 'Ada Lark' }), [true, true, undefined, ['who']])
    assert.deepEqual(await click({ name: '12A' }), [false, false, 'target_not_found', []])
    assert.deepEqual(await click({ name: 'Seat' }), [true, true, undefined, ['seat']])
    assert.deepEqual(await click({ name: 'Window seat' }), [true, true, undefined, ['notes']])
    // The number of the range is on a button too: the button first, and the range where its role is asked for.
    assert.deepEqual(await click({ name: '3' }), [true, true, undefined, ['three']])
    assert.deepEqual(await click({ name: '3', role: 'slider' }), [true, true, undefined, ['bikes']])
    // The lines of a read. The checkbox and the radio button have no name, where on is what a form sends for the
    // one and upper for the other, and the button with a text is named by the text. The select is named by the
    // text the browser gives it, never by the 0 its chosen option sends. The text area is named by its text where
    // the browser gives it one, and by what it holds where not. The range says where the last click left it.
    const [options, typed, bikes] = await page.evaluate<string[]>('[document.getElementById("route").innerText, document.getElementById("notes").innerText, document.getElementById("bikes").value].map(text => text.replace(/\\s+/g, " ").trim())')
    assert.deepEqual(await namesOf(page, {}), ['', 'On', 'Add a bike', '1', 'Book', '', 'Upper', bikes, '3', options, '0', 'Ada Lark', 'Seat', typed || 'Window seat'])
  } finally { await chrome.stop() }
})

test('the name attribute finds a field that takes text, as a whole and after what shows the words, and it finds no checkbox, radio button, button, select or range', async () => {
  const button = (text: string) => holding('', 'button', {}, text)
  // A form whose labels are not linked to its fields: the word Email is shown beside a field, and only the
  // field's name attribute ties the two.
  const mail = () => holding('', 'input', { name: 'email' })
  const form = answering([element('span', {}, 'Email'), mail()])
  assert.deepEqual([await rowOf(form, { name: 'Email' }), await rowOf(form, { name: 'Email', role: 'textfield' }), await rowOf(answering([mail()]), { name: 'email' })], ['span 0', 'input 1', 'input 0'])
  // As a whole only. A text area is found as an input is, and so is a field whose content is withheld.
  assert.deepEqual([await rowOf(answering([mail()]), { name: 'mail' }), await rowOf(answering([holding('', 'textarea', { name: 'notes' })]), { name: 'Notes' }), await rowOf(answering([holding('tide-4-kelp', 'input', { type: 'password', name: 'passphrase' })]), { name: 'passphrase' })],
    [undefined, 'textarea 0', 'input 0'])
  // After a label that equals the words and after an element that a number names, and before a label that only
  // has the words in it.
  assert.equal(await rowOf(answering([mail(), holding('', 'input', { placeholder: 'Email' })]), { name: 'email' }), 'input 1')
  assert.equal(await rowOf(answering([holding('', 'input', { name: '5' }), holding(5, 'ferry-slider', { role: 'slider' })]), { name: '5' }), 'ferry-slider 1')
  assert.equal(await rowOf(answering([holding('', 'input', { placeholder: 'Your email address' }), mail()]), { name: 'email' }), 'input 1')
  // What takes no text is never found by its name attribute. Radio buttons share one, and a checkbox named save
  // is not the button that says Save.
  const never: [kind: string, part: () => ReturnType<typeof holding>][] = [
    ['a checkbox', () => holding('on', 'input', { type: 'checkbox', name: 'save' })],
    ['a radio button', () => holding('on', 'input', { type: 'radio', name: 'save' })],
    ['a button', () => holding('', 'button', { name: 'save' }, 'Keep')],
    ['an input that is a button', () => holding('Keep', 'input', { type: 'submit', name: 'save' })],
    ['a select', () => holding('0', 'select', { name: 'save' }, 'All routes')],
    ['a range', () => holding('3', 'input', { type: 'range', name: 'save' })],
  ]
  for (const [kind, part] of never) {
    assert.deepEqual([await rowOf(answering([part()]), { name: 'save' }), await rowOf(answering([part(), button('Save')]), { name: 'Save' })], [undefined, 'button 1'], kind)
  }
})

test('a word that is only part of the name attribute of a field finds no field for a set_field, and what shows the word is not pressed for it: beside a button that says the word, or plain text that does, nothing is clicked and nothing is typed', async () => {
  // A page on a connection that keeps what it was sent. Its search for a target is the page's own script, run here
  // against these elements, and after a click for the keyboard it says that what was clicked has it. An answer
  // ends with what the page was sent, and with the element that lies where it was pressed.
  const pageOf = (parts: ReturnType<typeof element>[]) => {
    const world = formWorld(parts)
    const scripts = { ...world, document: {
      querySelectorAll: (selector: string) => parts.filter(part => part.matches(selector)), querySelector: () => null,
      elementFromPoint: (_x: number, y: number) => parts.find(part => { const r = part.getBoundingClientRect(); return y >= r.top && y < r.bottom }) ?? null,
    } }
    const { page, sockets } = scriptedPage(call => {
      if (call.method !== 'Runtime.evaluate') return {}
      const asked = String(call.params.expression)
      if (asked.startsWith('((q, x, y) =>')) return { result: { value: true } }
      return asked.startsWith('(q =>') ? { result: { value: runInNewContext(asked, scripts) } } : onePage(call)
    })
    const registry = new CapabilityRegistry()
    const window = registry.attachCdp(page)
    const session = new DesktopSession({ registry })
    let seen = 0
    return async (name: string, how: object = {}) => {
      const result = await session.intent(agent, { verb: 'set_field', window, target: { name }, text: 'Bo Reed', ...how })
      const input = sockets.flatMap(socket => socket.sent).filter(call => call.method.startsWith('Input.')).slice(seen)
      seen += input.length
      const pressed = input.filter(call => call.params.type === 'mousePressed').map(call => parts[(call.params.y - 22) / 30]?.tagName.toLowerCase())
      return [result.ok, result.error?.code, result.error?.retryable, result.sent, result.error?.detail, result.error?.message, brief(input), pressed]
    }
  }
  const named = (name: string) => holding('', 'input', { name })
  const says = (text: string) => holding('', 'button', {}, text)
  const ways = [{}, { strategy: 'cdp' }, { submit: true }, { strategy: 'cdp', submit: true }]
  const none = (words: string, has: string) => [false, 'not_found', false, false, { reason: 'target_not_found' },
    `"${words}" was not found: no field that takes text has those words. ${has} To fill a field, name it by a selector. Words find only an input, a text area or an editable element, and only by what it carries itself, such as a placeholder or an aria-label, or by its label element`, [], []]
  const filled = [true, undefined, undefined, true, undefined, undefined, ['mouseMoved', 'mousePressed', 'mouseReleased', 'insert Bo Reed'], ['input']]

  // A search field that only its name attribute names, beside the button that says Search. The word is a part of
  // the attribute and not the whole of it, so it finds no field. It is on the button, which is not pressed for a
  // field: no click, no text, and no Return of a submit, which would press the button again. The sentence says
  // what has the word by its kind alone, and the way on is a selector: a part of the attribute is no name for it.
  const search = pageOf([named('search_query'), says('Search')])
  const button = 'a button has them, and a set_field does not press it: nothing was clicked and nothing was typed. To press it, send an intent click.'
  for (const how of ways) assert.deepEqual(await search('Search', how), none('Search', button), JSON.stringify(how))
  // The same where plain text shows the word beside the field.
  const mail = pageOf([element('span', {}, 'Email'), named('user_email')])
  const word = 'another element has them, and a set_field does not press it: nothing was clicked and nothing was typed.'
  for (const how of ways) assert.deepEqual(await mail('Email', how), none('Email', word), JSON.stringify(how))
  // The whole of the attribute still finds its field, beside the word and beside a button that says it, and so
  // does a part of a placeholder: the field is what is clicked, and the text goes into it.
  assert.deepEqual(await pageOf([element('span', {}, 'Email'), named('email')])('Email'), filled)
  assert.deepEqual(await pageOf([named('search'), says('Search')])('Search'), filled)
  assert.deepEqual(await pageOf([holding('', 'input', { name: 'q', placeholder: 'Search the timetable' }), says('Search')])('Search'), filled)
})

test('a real page: words find the button that shows them and not a checkbox, a radio button or a button of that name attribute, and a field whose label is not linked to it is still found and filled by its name attribute', needsChrome, async () => {
  const chrome = await headlessChrome()
  try {
    const page = await chrome.open(`<!doctype html><title>Ferry booking</title><body style="margin: 0; font: 16px/24px sans-serif">
      <div><span id="word">Email</span> <input id="mail" name="email"></div>
      <div><input id="keep" type="checkbox" name="save"> <button id="save" type="button">Save</button></div>
      <div><input id="lower" type="radio" name="deck"> <input id="upper" type="radio" name="deck"> <button id="deck" type="button">Deck</button></div>
      <div><button id="go" type="button" name="search">Go</button> <button id="search" type="button">Search</button></div>
      <div><select id="route" name="line"><option>All routes</option></select></div>
      <div><input id="query" name="search_query"></div>
      <div><span id="pier">Harbour</span> <input id="harbour" name="home_harbour"></div>
      <script>
        const clicks = []
        window.__clicks = () => clicks.splice(0)
        document.addEventListener('click', event => clicks.push(event.target.id || event.target.tagName.toLowerCase()))
      </script>`)
    const registry = new CapabilityRegistry()
    const window = registry.attachCdp(page)
    const session = new DesktopSession({ registry })
    const clicks = () => page.evaluate<string[]>('window.__clicks()')
    const click = async (target: { name?: string; role?: string }) => {
      const result = await session.intent(agent, { verb: 'click', window, target, strategy: 'cdp' })
      return [result.ok, result.sent, result.error?.detail?.reason, await clicks()]
    }
    // The words are on a button, and it hears the click: not the checkbox named save, not the first of the radio
    // buttons named deck, not the button named search that says Go.
    assert.deepEqual(await click({ name: 'Save' }), [true, true, undefined, ['save']])
    assert.deepEqual(await click({ name: 'Deck' }), [true, true, undefined, ['deck']])
    assert.deepEqual(await click({ name: 'Search' }), [true, true, undefined, ['search']])
    // A select is not found by its name attribute, and nothing is sent.
    assert.deepEqual(await click({ name: 'Line' }), [false, false, 'target_not_found', []])
    // The word Email is shown beside its field and is not linked to it. A click by it goes to the word, and with
    // the role of a text field to the field, which only its name attribute ties to the word.
    assert.deepEqual(await click({ name: 'Email' }), [true, true, undefined, ['word']])
    assert.deepEqual(await click({ name: 'Email', role: 'textfield' }), [true, true, undefined, ['mail']])
    // So text for the field by that word still goes into the field, and the field is what hears the click.
    const set = await session.intent(agent, { verb: 'set_field', window, target: { name: 'Email' }, text: 'ada@ferry.example', strategy: 'cdp' })
    assert.deepEqual([set.ok, await clicks(), await page.evaluate('document.getElementById("mail").value')], [true, ['mail'], 'ada@ferry.example'])
    // A word that is only a part of a field's name attribute finds no field. It is on the button that says Search,
    // and as plain text beside the field named home_harbour: neither is pressed for a set_field, with a Return to
    // follow or without. Nothing is sent, the page hears no click and both fields stay empty.
    const fill = async (name: string, how: object = {}) => {
      const result = await session.intent(agent, { verb: 'set_field', window, target: { name }, text: 'Lark', strategy: 'cdp', ...how })
      return [name, result.ok, result.error?.code, result.error?.detail?.reason, result.sent, (await clicks()).join(' '), await page.evaluate('["query", "harbour"].map(id => document.getElementById(id).value).join("|")')]
    }
    const none = (name: string) => [name, false, 'not_found', 'target_not_found', false, '', '|']
    assert.deepEqual([await fill('Search'), await fill('Search', { submit: true }), await fill('Harbour'), await fill('Harbour', { submit: true })], [none('Search'), none('Search'), none('Harbour'), none('Harbour')])
    // By the whole of its name attribute a field is found and filled as before, and by a selector.
    assert.deepEqual(await fill('home_harbour'), ['home_harbour', true, undefined, undefined, true, 'harbour', '|Lark'])
    const named = await session.intent(agent, { verb: 'set_field', window, target: { selector: '#query' }, text: 'Lark', strategy: 'cdp' })
    assert.deepEqual([named.ok, await clicks(), await page.evaluate('document.getElementById("query").value')], [true, ['query'], 'Lark'])
  } finally { await chrome.stop() }
})

/** A piece of a page's text as its scripts see it: a node that is no element. */
const textNode = (text: string) => ({ nodeType: 3, textContent: text })
/**
 * A block of a page with what stands in it, in order: elements, and the text between them. Each part knows what
 * comes after it and what it stands in, the block's own text is the text between its elements, and the block holds
 * them. The block is a tag, or a tag with its attributes. Gives the block and its elements, in the order of the
 * document.
 */
const blockOf = (tag: string | [tag: string, attrs: Record<string, string>], ...inside: (ReturnType<typeof element> | string)[]): ReturnType<typeof element>[] => {
  const parts = inside.filter((part): part is ReturnType<typeof element> => typeof part !== 'string')
  const nodes: object[] = inside.map(part => typeof part === 'string' ? textNode(part) : part)
  const [name, attrs]: [string, Record<string, string>] = typeof tag === 'string' ? [tag, {}] : tag
  const block = Object.assign(element(name, attrs, inside.map(part => typeof part === 'string' ? part : part.innerText).join(' ')), { childNodes: nodes as never[] })
  nodes.forEach((node, at) => Object.assign(node, { nextSibling: nodes[at + 1] ?? null, parentElement: block }))
  block.contains = (other: unknown) => other === block || parts.includes(other as ReturnType<typeof element>)
  return [block, ...parts]
}
/** A checkbox, or a radio button, with the attributes the page wrote on it. A form sends `on` for one the page gave no value. */
const box = (attrs: Record<string, string> = {}, kind: 'checkbox' | 'radio' = 'checkbox') => holding(attrs.value ?? 'on', 'input', { type: kind, ...attrs })

test('a checkbox or a radio button with no label is named by the text right after it where that text is the page\'s own word for it, its value or its name attribute: a read prints it, the words find the control and not the block around it, and a word the page does not show there names nothing', async () => {
  const button = (text: string) => holding('', 'button', {}, text)
  // Two checkboxes in a paragraph, each with its word after it and the same word as its value. A read prints the
  // word, and it finds the box: by a name, by a text, in any case, and with the role of a checkbox.
  const extras = answering(blockOf('p', box({ name: 'extra', value: 'Bike' }), ' Bike', element('br'), box({ name: 'extra', value: 'Cabin' }), ' Cabin'))
  assert.deepEqual(await namesOf(extras, {}), ['Bike', 'Cabin'])
  assert.deepEqual([await rowOf(extras, { name: 'Cabin' }), await rowOf(extras, { text: 'cabin' }), await rowOf(extras, { name: 'Bike' }), await rowOf(extras, { name: 'Cabin', role: 'checkbox' }), await rowOf(extras, { name: 'Cabin', role: 'radio' })],
    ['input 3', 'input 3', 'input 1', 'input 3', undefined])
  // Two radio buttons on one line of a block, and one alone in a block whose whole text is its word: the block
  // says the word too, and the control is what the word finds.
  const decks = answering(blockOf('div', box({ name: 'deck', value: 'Upper' }, 'radio'), ' Upper ', box({ name: 'deck', value: 'Lower' }, 'radio'), ' Lower'))
  assert.deepEqual(await namesOf(decks, {}), ['Upper', 'Lower'])
  assert.deepEqual([await rowOf(decks, { name: 'Lower' }), await rowOf(decks, { name: 'Upper' }), await rowOf(decks, { name: 'Lower', role: 'radio' }), await rowOf(decks, { name: 'Lower', role: 'radiobutton' })], ['input 2', 'input 1', 'input 2', 'input 2'])
  assert.equal(await rowOf(answering(blockOf('div', box({ value: 'Lower' }, 'radio'), ' Lower')), { name: 'Lower' }), 'input 1')
  // A checkbox whose name attribute is the word after it, with a form value that is shown nowhere, and one with
  // no value. The caption is a label: a part of it finds the control before the block that only has the words in
  // its text. The form value finds nothing.
  const letters: Record<string, string>[] = [{ name: 'newsletter', value: 'yes' }, { name: 'newsletter' }]
  for (const attrs of letters) {
    const news = answering(blockOf('div', box(attrs), ' Newsletter'))
    assert.deepEqual([await namesOf(news, {}), await rowOf(news, { name: 'Newsletter' }), await rowOf(news, { name: 'news' }), await rowOf(news, { name: 'yes' }), await rowOf(news, { name: 'on' }), await rowOf(news, { name: 'yes', role: 'checkbox' })],
      [['Newsletter'], 'input 1', 'input 1', undefined, undefined, undefined], JSON.stringify(attrs))
  }
  // What is no caption: the control has no name in a read, and with its role the word finds nothing. The text has
  // to be the whole of the page's word, it has to come after the control, and it has to be text of the block
  // itself. A value the page did not write is not its word, and a control that has a label has its name.
  const none: [what: string, parts: () => ReturnType<typeof element>[], names: string[]][] = [
    ['a text that says more than the word', () => blockOf('li', box({ value: 'cabin' }), ' Cabin (2 berths)'), ['']],
    ['a word that says more than the text', () => blockOf('li', box({ value: 'Cabin class' }), ' Cabin'), ['']],
    ['a word that stands before its box', () => blockOf('p', 'Bike ', box({ value: 'Bike' }), ' Cabin ', box({ value: 'Cabin' })), ['', '']],
    ['a word in an element of its own', () => blockOf('div', box({ value: 'Cabin' }), element('span', {}, 'Cabin')), ['']],
    ['on, which a form sends for a checkbox the page gave no value', () => blockOf('div', box(), ' On'), ['']],
    ['a checkbox with an aria-label', () => blockOf('div', box({ value: 'Cabin', 'aria-label': 'Berth' }), ' Cabin'), ['Berth']],
    ['a checkbox with a label element', () => blockOf('div', Object.assign(box({ value: 'Cabin' }), { labels: [{ innerText: 'Berth' }] as never[] }), ' Cabin'), ['']],
  ]
  for (const [what, parts, names] of none) {
    assert.deepEqual([await namesOf(answering(parts()), {}), await rowOf(answering(parts()), { name: 'Cabin', role: 'checkbox' }), await rowOf(answering(parts()), { name: 'on', role: 'checkbox' })], [names, undefined, undefined], what)
  }
  // Only a checkbox and a radio button are named so. A field that takes text is not: the word after it is found
  // as the text it is.
  assert.equal(await rowOf(answering(blockOf('div', holding('', 'input', { name: 'cabin' }), ' Cabin')), { name: 'Cabin' }), 'div 0')
  // A form value or a name attribute that is not the text after the control still names nothing, with text around
  // it: the button that says the word is what the word finds.
  const unshown: Record<string, string>[] = [{ value: 'Stern' }, { name: 'stern' }]
  for (const attrs of unshown) {
    assert.equal(await rowOf(answering([...blockOf('div', box(attrs), ' Keep a copy'), button('Stern')]), { name: 'Stern' }), 'button 2', JSON.stringify(attrs))
  }
  // A captioned checkbox beside a button that says the same word: the checkbox, whichever comes first, since a
  // label is tried before a text. A checkbox with a label element is found the same way.
  const captioned = () => blockOf('div', box({ value: 'Quiet' }), ' Quiet')
  assert.deepEqual([await rowOf(answering([...captioned(), button('Quiet')]), { name: 'Quiet' }), await rowOf(answering([button('Quiet'), ...captioned()]), { name: 'Quiet' }),
    await rowOf(answering([button('Quiet'), Object.assign(box(), { labels: [{ innerText: 'Quiet' }] as never[] })]), { name: 'Quiet' })], ['input 1', 'input 2', 'input 1'])
})

test('the words on an input that is a button find it beside its aria-label, and what a field or a range with an aria-label holds still finds nothing', async () => {
  for (const type of ['submit', 'button', 'reset']) {
    const go = answering([holding('Go', 'input', { type, 'aria-label': 'Search the timetable' })])
    assert.deepEqual([await namesOf(go, {}), await rowOf(go, { name: 'Go' }), await rowOf(go, { name: 'search the timetable' }), await rowOf(go, { name: 'Go', role: 'button' })], [['Search the timetable'], 'input 0', 'input 0', 'input 0'], type)
  }
  // What an image button, a field and a range with a label hold is not drawn on them as words, and what a
  // credential control holds is never read.
  const held: [what: string, part: () => ReturnType<typeof holding>, words: string][] = [
    ['an image button', () => holding('Go', 'input', { type: 'image', 'aria-label': 'Search the timetable' }), 'Go'],
    ['a field', () => holding('Ada Lark', 'input', { 'aria-label': 'Passenger' }), 'Ada Lark'],
    ['a range', () => holding('3', 'input', { type: 'range', 'aria-label': 'Bikes' }), '3'],
    ['a field for a passphrase', () => holding('tide-4-kelp', 'input', { type: 'password', 'aria-label': 'Passphrase' }), 'tide-4-kelp'],
    ['an input that is a button and is marked as a credential', () => holding('tide-4-kelp', 'input', { type: 'submit', autocomplete: 'current-password', 'aria-label': 'Sign in' }), 'tide-4-kelp'],
  ]
  for (const [what, part, words] of held) assert.equal(await rowOf(answering([part()]), { name: words }), undefined, what)
})

test('a real page: a click by the word right after a checkbox or a radio button with no label presses the control and not the block around it, a read prints the word, a form value that the page does not show there finds nothing, and the words on an input that is a button find it beside its aria-label', needsChrome, async () => {
  const chrome = await headlessChrome()
  try {
    const page = await chrome.open(`<!doctype html><title>Ferry booking</title><body style="margin: 0; font: 16px/24px sans-serif">
      <p id="extras" style="margin: 0"><input id="bike" type="checkbox" name="extra" value="Bike"> Bike<br><input id="cabin" type="checkbox" name="extra" value="Cabin"> Cabin</p>
      <div id="decks"><input id="upper" type="radio" name="deck" value="Upper"> Upper <input id="lower" type="radio" name="deck" value="Lower"> Lower</div>
      <div id="news"><input id="letter" type="checkbox" name="newsletter" value="yes"> Newsletter</div>
      <div id="side"><input id="aft" type="radio" value="Aft"><!-- port or starboard --> Aft</div>
      <div id="copy"><input id="keep" type="checkbox" value="Stern"> Keep a copy <button id="stern" type="button">Stern</button></div>
      <div id="both"><button id="hush" type="button">Quiet</button> <input id="quiet" type="checkbox" value="Quiet"> Quiet</div>
      <form onsubmit="return false"><input id="go" type="submit" value="Go" aria-label="Search the timetable"></form>
      <script>
        const clicks = []
        window.__clicks = () => clicks.splice(0)
        document.addEventListener('click', event => clicks.push(event.target.id || event.target.tagName.toLowerCase()))
      </script>`)
    const registry = new CapabilityRegistry()
    const window = registry.attachCdp(page)
    const session = new DesktopSession({ registry })
    const state = () => page.evaluate<string>('window.__clicks().join(" ") + " | " + Array.from(document.querySelectorAll("input"), e => e.checked ? e.id : "").filter(Boolean).join(" ")')
    const click = async (target: { name?: string; role?: string }) => {
      const result = await session.intent(agent, { verb: 'click', window, target, strategy: 'cdp' })
      return [result.ok, result.sent, result.error?.detail?.reason, await state()]
    }
    // The word after a checkbox in a paragraph of two, and after a radio button on a line of two: the control hears
    // the click and is set, not the block the word stands in. With the role of the control as well.
    assert.deepEqual(await click({ name: 'Cabin' }), [true, true, undefined, 'cabin | cabin'])
    assert.deepEqual(await click({ name: 'Bike', role: 'checkbox' }), [true, true, undefined, 'bike | bike cabin'])
    assert.deepEqual(await click({ name: 'Lower' }), [true, true, undefined, 'lower | bike cabin lower'])
    assert.deepEqual(await click({ name: 'Upper', role: 'radio' }), [true, true, undefined, 'upper | bike cabin upper'])
    // A checkbox whose name attribute is the word after it, and a radio button alone in a block whose whole text
    // is its word, with a comment of the page between the two. The form value that the page shows nowhere finds
    // nothing, and nothing is sent.
    assert.deepEqual(await click({ name: 'Newsletter' }), [true, true, undefined, 'letter | bike cabin upper letter'])
    assert.deepEqual(await click({ name: 'Aft' }), [true, true, undefined, 'aft | bike cabin upper letter aft'])
    assert.deepEqual(await click({ name: 'yes' }), [false, false, 'target_not_found', ' | bike cabin upper letter aft'])
    // A form value that is not the text after its checkbox does not take the click from the button that says the
    // word. A captioned checkbox goes before a button that says the same word and stands before it, as a
    // checkbox with a label element does.
    assert.deepEqual(await click({ name: 'Stern' }), [true, true, undefined, 'stern | bike cabin upper letter aft'])
    assert.deepEqual(await click({ name: 'Quiet' }), [true, true, undefined, 'quiet | bike cabin upper letter aft quiet'])
    // The words on an input that is a button find it, and so does its label.
    assert.deepEqual(await click({ name: 'Go' }), [true, true, undefined, 'go | bike cabin upper letter aft quiet'])
    assert.deepEqual(await click({ name: 'Search the timetable' }), [true, true, undefined, 'go | bike cabin upper letter aft quiet'])
    // The lines of a read: each captioned control by its caption, the checkbox whose form value is no caption by
    // nothing, the input that is a button by its label.
    assert.deepEqual(await namesOf(page, {}), ['Bike', 'Cabin', 'Upper', 'Lower', 'Newsletter', 'Aft', '', 'Stern', 'Quiet', 'Quiet', 'Search the timetable'])
  } finally { await chrome.stop() }
})

test('words that an element with no press of its own shows are given on to the one checkbox or radio button with no label that the page calls by them, by its value or its name attribute: not where two elements have the words, not past a button, a link or a label that says them, and past an element that a label names by them only where the control comes first', async () => {
  const button = (text: string) => holding('', 'button', {}, text)
  const cabins = () => blockOf('p', 'Bike ', box({ value: 'Bike' }), ' Cabin ', box({ value: 'Cabin' }))
  // The page shows the word where a press does nothing, and calls one control by it. None of these controls has a
  // caption: the word is only a part of the text after the box, or stands before it, or in an element of its own.
  const given: [what: string, parts: () => ReturnType<typeof element>[], words: string, found: string][] = [
    ['a value that is one word of the text after the box', () => blockOf('p', box({ name: 'vehicle', value: 'Bike' }), ' I have a bike'), 'Bike', 'input 1'],
    ['a name attribute that is one word of the text after the box', () => blockOf('div', box({ name: 'terms' }), ' I agree to the terms'), 'terms', 'input 1'],
    ['a name attribute beside a form value of 1', () => blockOf('div', box({ name: 'remember', value: '1' }), ' Remember me'), 'remember', 'input 1'],
    ['a word that stands before its box', cabins, 'Bike', 'input 1'],
    ['the word before the second box', cabins, 'Cabin', 'input 2'],
    ['a word in an element of its own after a radio button', () => blockOf('div', box({ value: 'Lower' }, 'radio'), element('span', {}, 'Lower')), 'Lower', 'input 1'],
    ['a word in the next cell of a table', () => [...blockOf('td', box({ name: 'newsletter' })), element('td', {}, 'Newsletter')], 'Newsletter', 'input 1'],
    ['a heading above a box that stands apart from it', () => [element('h2', {}, 'Newsletter'), element('p', {}, 'Sailings and fares, once a month'), box({ name: 'newsletter' })], 'Newsletter', 'input 2'],
    ['a box before a picture whose alt text is the word', () => [box({ value: 'Kennel' }), element('img', { alt: 'Kennel' })], 'Kennel', 'input 0'],
    ['a box inside an element whose title is the word', () => blockOf(['div', { title: 'Kennel' }], box({ value: 'Kennel' })), 'Kennel', 'input 1'],
    ['a passphrase field that holds the word, which is not read', () => [element('span', {}, 'Harbour'), holding('harbour', 'input', { type: 'password' }), box({ value: 'harbour' })], 'Harbour', 'input 2'],
  ]
  for (const [what, parts, words, found] of given) {
    // A read gives such a control no name, and with a role only elements of that role are looked at.
    assert.deepEqual([await rowOf(answering(parts()), { name: words }), await rowOf(answering(parts()), { text: words }), await rowOf(answering(parts()), { name: words, role: 'checkbox' }), (await namesOf(answering(parts()), { role: 'input' })).join('')], [found, found, undefined, ''], what)
  }
  // Where the element that shows the words stays: two elements have them, or it takes a press, or a label equals
  // them, or the control is not one the page calls so.
  const labelled = (attrs: Record<string, string>) => Object.assign(box(attrs), { labels: [{ innerText: 'Berth' }] as never[] })
  const stays: [what: string, parts: () => ReturnType<typeof element>[], words: string, found: string | undefined][] = [
    ['two boxes of a group that share the name', () => blockOf('p', 'Extras: ', box({ name: 'extras', value: '1' }), ' Kayak ', box({ name: 'extras', value: '2' }), ' Tent'), 'Extras', 'p 0'],
    ['a field and a box that both have the word', () => [element('span', {}, 'Trailer'), holding('', 'input', { name: 'trailer' }), box({ value: 'trailer' })], 'Trailer', 'span 0'],
    ['a button whose form value is the word, and a box', () => [element('span', {}, 'Trailer'), holding('trailer', 'button', { value: 'trailer' }, 'Add'), box({ value: 'trailer' })], 'Trailer', 'span 0'],
    ['a button that says the word', () => [...blockOf('div', box({ value: 'Pets' }), ' Animals on board'), button('Pets')], 'Pets', 'button 2'],
    ['a link that says the word', () => [box({ name: 'zone' }, 'radio'), element('a', { href: '#zone' }, 'Zone')], 'Zone', 'a 1'],
    ['a label element that says the word', () => [box({ value: 'Sauna' }), element('label', {}, 'Sauna')], 'Sauna', 'label 1'],
    ['text inside a button', () => [box({ value: 'Sauna' }), ...blockOf('button', element('span', {}, 'Sauna'))], 'Sauna', 'span 2'],
    ['text in an element the page gave a click handler', () => [box({ value: 'Sauna' }), element('div', { onclick: 'book()' }, 'Sauna')], 'Sauna', 'div 1'],
    ['a picture whose alt text is the word, before the box', () => [element('img', { alt: 'Kennel' }), box({ value: 'Kennel' })], 'Kennel', 'img 0'],
    ['on, which a form sends for a checkbox the page gave no value', () => [element('span', {}, 'On'), box()], 'On', 'span 0'],
    ['a box with a label element', () => [element('span', {}, 'Cabin'), labelled({ value: 'Cabin' })], 'Cabin', 'span 0'],
    ['a box with an aria-label', () => [element('span', {}, 'Cabin'), box({ value: 'Cabin', 'aria-label': 'Berth' })], 'Cabin', 'span 0'],
    ['a word that nothing on the page shows', () => [box({ name: 'extra', value: 'Bike' })], 'extra', undefined],
    ['a value that only has the words in it', () => [element('span', {}, 'Cab'), box({ value: 'Cabin' })], 'Cab', 'span 0'],
    ['a value that is only a part of the words', () => [element('span', {}, 'Cabin class'), box({ value: 'Cabin' })], 'Cabin class', 'span 0'],
    ['a name attribute that only has the words in it, on a box with a form value', () => [element('span', {}, 'News'), box({ name: 'newsletter', value: '1' })], 'News', 'span 0'],
  ]
  for (const [what, parts, words, found] of stays) assert.equal(await rowOf(answering(parts()), { name: words }), found, what)
  // Everything that takes a press keeps the words: a control, a summary, an editing host, what the page made
  // focusable, and each role that is pressed.
  const pressed: [tag: string, attrs: Record<string, string>][] = [['summary', {}], ['select', {}], ['textarea', {}], ['div', { tabindex: '0' }], ['div', { contenteditable: 'true' }],
    ...['button', 'link', 'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'option', 'textbox', 'combobox', 'slider', 'spinbutton'].map((role): [string, Record<string, string>] => ['div', { role }])]
  for (const [tag, attrs] of pressed) assert.equal(await rowOf(answering([box({ value: 'Sauna' }), element(tag, attrs, 'Sauna')]), { name: 'Sauna' }), `${tag} 1`, JSON.stringify([tag, attrs]))
  assert.equal(await rowOf(answering([box({ value: 'Sauna' }), holding('', 'input', { placeholder: 'Sauna' })]), { name: 'Sauna' }), 'input 1')
})

test('a real page: a click by a word that only plain text shows presses the one checkbox or radio button with no label that the page calls by it, and not where two share the word, a hidden input has it, a button or a link says it, a picture before the box is labelled with it or the text is shown as pressable', needsChrome, async () => {
  const chrome = await headlessChrome()
  try {
    const page = await chrome.open(`<!doctype html><title>Ferry booking</title><body style="margin: 0; font: 16px/24px sans-serif">
      <p id="have" style="margin: 0"><input id="bike" type="checkbox" name="vehicle" value="Bike"> I have a bike</p>
      <div id="agree"><input id="terms" type="checkbox" name="terms"> I agree to the terms</div>
      <div id="stay"><input id="remember" type="checkbox" name="remember" value="1"> Remember me</div>
      <p id="before" style="margin: 0">Cabin <input id="cabin" type="checkbox" value="Cabin"> Deck <input id="deck" type="checkbox" value="Deck"></p>
      <table><tr><td><input id="letter" type="checkbox" name="newsletter"></td><td id="cell">Newsletter</td></tr></table>
      <div id="berths"><input id="lower" type="radio" name="berth" value="Lower"><span id="low">Lower</span></div>
      <p id="group" style="margin: 0">Extras: <input id="kayak" type="checkbox" name="extras" value="1"> Kayak <input id="tent" type="checkbox" name="extras" value="2"> Tent</p>
      <div><input type="hidden" name="pier" value="Quay"> <span id="quay">Quay</span></div>
      <div><input id="pets" type="checkbox" value="Pets"> Animals on board <button id="kennel" type="button">Pets</button></div>
      <div><input id="quiet" type="radio" name="zone"> A seat away from the bar <a id="zone" href="#zone">Zone</a></div>
      <div><img id="plan" alt="Car lane" width="24" height="24" src="data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw=="> <input id="car" type="checkbox" value="Car lane"> One car</div>
      <div><input id="van" type="checkbox" value="Van lane"> <img id="vans" alt="Van lane" width="24" height="24" src="data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw=="></div>
      <div><span id="tap" style="cursor: pointer">Sauna</span> <input id="sauna" type="checkbox" value="Sauna"> An hour in the evening</div>
      <div><span id="model">Trailer</span> <input id="tow" name="trailer"> <input id="hitch" type="checkbox" value="trailer"> With a hitch</div>
      <script>
        const clicks = []
        window.__clicks = () => clicks.splice(0)
        document.addEventListener('click', event => clicks.push(event.target.id || event.target.tagName.toLowerCase()))
      </script>`)
    const registry = new CapabilityRegistry()
    const window = registry.attachCdp(page)
    const session = new DesktopSession({ registry })
    const state = () => page.evaluate<string>('window.__clicks().join(" ") + " | " + Array.from(document.querySelectorAll("input"), e => e.checked ? e.id : "").filter(Boolean).join(" ")')
    const click = async (target: { name?: string; role?: string }) => {
      const result = await session.intent(agent, { verb: 'click', window, target, strategy: 'cdp' })
      return [result.ok, result.sent, result.error?.detail?.reason, await state()]
    }
    // The page's word for the box is one word of the text after it, or its name attribute is: the box hears the
    // click and is set, not the block the text stands in.
    assert.deepEqual(await click({ name: 'Bike' }), [true, true, undefined, 'bike | bike'])
    assert.deepEqual(await click({ name: 'terms' }), [true, true, undefined, 'terms | bike terms'])
    assert.deepEqual(await click({ name: 'remember' }), [true, true, undefined, 'remember | bike terms remember'])
    // The word stands before its box, in the next cell of a table, or in an element of its own after the box.
    assert.deepEqual(await click({ name: 'Cabin' }), [true, true, undefined, 'cabin | bike terms remember cabin'])
    assert.deepEqual(await click({ name: 'Deck' }), [true, true, undefined, 'deck | bike terms remember cabin deck'])
    assert.deepEqual(await click({ name: 'Newsletter' }), [true, true, undefined, 'letter | bike terms remember cabin deck letter'])
    assert.deepEqual(await click({ name: 'Lower' }), [true, true, undefined, 'lower | bike terms remember cabin deck letter lower'])
    // A picture after the box is labelled with the word: the box comes first in the document, as the first of
    // two that a label names is, and is the one pressed.
    assert.deepEqual(await click({ name: 'Van lane' }), [true, true, undefined, 'van | bike terms remember cabin deck letter lower van'])
    const set = 'bike terms remember cabin deck letter lower van'
    // Two boxes share the name of their group: nothing says which is meant, and the block that shows the word
    // hears the click. A hidden input is no element of the page that anything could press.
    assert.deepEqual(await click({ name: 'Extras' }), [true, true, undefined, `group | ${set}`])
    assert.deepEqual(await click({ name: 'Quay' }), [true, true, undefined, `quay | ${set}`])
    // A button and a link that say the word go first, over a box whose form value or name attribute it is. So
    // does a picture that is labelled with the word and stands before the box, and text that the page shows as
    // pressable.
    assert.deepEqual(await click({ name: 'Pets' }), [true, true, undefined, `kennel | ${set}`])
    assert.deepEqual(await click({ name: 'Zone' }), [true, true, undefined, `zone | ${set}`])
    assert.deepEqual(await click({ name: 'Car lane' }), [true, true, undefined, `plan | ${set}`])
    assert.deepEqual(await click({ name: 'Sauna' }), [true, true, undefined, `tap | ${set}`])
    // A field and a box both have the word: the text that shows it stays.
    assert.deepEqual(await click({ name: 'Trailer' }), [true, true, undefined, `model | ${set}`])
    // With a role only elements of that role are looked at, and a word that nothing shows finds nothing: no box is
    // found by its form value or its name attribute alone, and nothing is sent.
    assert.deepEqual(await click({ name: 'Bike', role: 'checkbox' }), [false, false, 'target_not_found', ` | ${set}`])
    assert.deepEqual(await click({ name: 'vehicle' }), [false, false, 'target_not_found', ` | ${set}`])
    // A read gives none of these boxes a name: the button and the link are the only names on the page.
    const names = await namesOf(page, {})
    assert.deepEqual([names.length, names.filter(Boolean)], [18, ['Pets', 'Zone']])
  } finally { await chrome.stop() }
})

// A click over DevTools looks at its point first

test('a click over DevTools asks the page what is at its point before the press: one that would land on something else, or on a password field, is not sent', async () => {
  // What the page says it has at the point of the click that comes next.
  let under: Record<string, unknown> = {}
  const { page, heard } = scriptedPage(call => {
    if (call.method !== 'Runtime.evaluate') return {}
    const asked = String(call.params.expression)
    if (asked.includes('"look":true')) return { result: { value: { x: 60, y: 22, frame: { x: 0, y: 12, width: 120, height: 20 }, tag: 'button', text: 'Save', under } } }
    return asked.startsWith('(secret =>') ? { result: { value: under } } : onePage(call)
  })
  const registry = new CapabilityRegistry()
  const window = registry.attachCdp(page)
  const session = new DesktopSession({ registry })
  // The input the page was sent since the last look at it.
  let seen = 0
  const input = () => { const all = heard().flat().filter(call => !/^(Runtime|Page)\./.test(call)); const fresh = all.slice(seen); seen = all.length; return fresh }
  const save = { verb: 'click', window, target: { selector: '#save' }, strategy: 'cdp' } as const
  const meant = async (how: object = {}) => {
    const result = await session.intent(agent, { ...save, ...how })
    return [result.ok, result.error?.code, result.error?.retryable, result.sent, result.error?.detail, result.triedBackends, input()]
  }
  const acted = async (how: object = {}) => {
    const error = await session.act(agent, { act: 'click', window, target: { point: { x: 60, y: 22 } }, ...how }).then(() => undefined, (thrown: unknown) => thrown as ScreenRefusal)
    return [error?.code, error?.retryable, error?.sent, error?.detail, error?.message, input()]
  }
  const field = 'To act on the field, name it: an intent with a selector or its label, and strategy cdp'

  // Something else is over the middle of the element. A click of any button or count is not sent, and says what is there.
  under = { covered: true, cover: { role: 'a', label: 'Island route' }, name: 'button "Save"' }
  const covered = [false, 'bad_point', false, false, { point: { x: 60, y: 22 }, reason: 'covered', cover: { role: 'a', label: 'Island route' } }, ['cdp'], []]
  for (const how of [{}, { button: 'right' }, { count: 2 }]) assert.deepEqual(await meant(how), covered, JSON.stringify(how))
  assert.equal((await session.intent(agent, save)).error?.message, 'a "Island route" is over the middle of button "Save", so a click there would go to it; nothing was clicked. Click that instead if it is what you mean, or scroll button "Save" clear of it')

  // A password field over it is not named, and neither is one inside the element at its middle.
  under = { covered: true, secure: true, cover: { role: 'input', label: 'Passphrase' }, name: 'button "Save"' }
  assert.deepEqual(await meant(), [false, 'bad_point', false, false, { point: { x: 60, y: 22 }, reason: 'secure_field' }, ['cdp'], []])
  assert.equal((await session.intent(agent, save)).error?.message, `a password field is over the middle of button "Save", so a click there would go to it; nothing was clicked. ${field}, or scroll button "Save" clear of it`)
  under = { secure: true, name: 'form "Sign in"' }
  assert.deepEqual(await meant({ count: 2 }), [false, 'bad_point', false, false, { point: { x: 60, y: 22 }, reason: 'secure_field' }, ['cdp'], []])
  assert.equal((await session.intent(agent, save)).error?.message, `a password field is at the middle of form "Sign in", so a click there would go to it; nothing was clicked. ${field}`)

  // A click at a bare point names no element, so nothing covers it. A password field under the point is not clicked
  // blind, with any button, count or key held, by an act or by an intent.
  under = { secure: true }
  const blind = ['bad_point', false, false, { reason: 'secure_field' }, `a password field is under that point; nothing was clicked. ${field}`, []]
  for (const how of [{}, { button: 'right' }, { count: 2 }, { mods: ['shift'] }, { act: 'press' }]) assert.deepEqual(await acted(how), blind, JSON.stringify(how))
  assert.deepEqual(await meant({ target: { point: { x: 60, y: 22 } } }), [false, 'bad_point', false, false, { point: { x: 60, y: 22 }, reason: 'secure_field' }, ['cdp'], []])

  // What a page says of itself is held to its limits here too: a role to 40 characters, a label to 512 bytes whole
  // and to 40 characters in the sentence.
  under = { covered: true, cover: { role: 'r'.repeat(90), label: 'é'.repeat(600) }, name: 'button "Save"' }
  const long = (await session.intent(agent, save)).error
  const cover = long?.detail?.cover as { role: string; label: string }
  assert.deepEqual([cover.role.length, Buffer.byteLength(cover.label), cover.label.length], [40, 512, 256])
  assert.ok(long!.message.startsWith(`${'r'.repeat(40)} "${'é'.repeat(40)}" is over the middle of button "Save"`), long!.message)
  input()

  // A frame of another origin shows a page nothing of its inside. The click goes, and its reply says what was not looked at.
  under = { unread: 'frame', name: 'iframe "Payment"' }
  const framed = await session.intent(agent, save)
  assert.deepEqual([framed.ok, framed.sent, framed.detail?.unlooked, framed.detail?.point, input()], [true, true, 'cross_origin_frame', { x: 60, y: 22 }, ['mouseMoved', 'mousePressed', 'mouseReleased']])
  under = { unread: 'frame' }
  const pointed = await session.act(agent, { act: 'click', window, target: { point: { x: 60, y: 22 } } })
  assert.deepEqual([pointed.unlooked, pointed.sent, input()], ['cross_origin_frame', true, ['mouseMoved', 'mousePressed', 'mouseReleased']])

  // Nothing in the way, or a page that says nothing of the point: the click goes as it did.
  for (const said of [{}, { name: 'button "Save"' }, 'button "Save" 10,10 120x24'] as unknown[]) {
    under = said as Record<string, unknown>
    const went = await session.intent(agent, { ...save, button: 'right' })
    assert.deepEqual([went.ok, went.detail?.unlooked, went.detail?.point, input()], [true, undefined, { x: 60, y: 22 }, ['mouseMoved', 'mousePressed', 'mouseReleased']], JSON.stringify(said))
    assert.deepEqual([(await session.act(agent, { act: 'click', window, target: { point: { x: 60, y: 22 } }, count: 2 })).unlooked, input().length], [undefined, 5])
  }
})

/**
 * A page with one field, on a connection that is not there. It answers a search for the field (LOCATE) with the
 * field's middle at 60,22 and whatever `found` adds, and says what it has at that point when it is asked to look there,
 * by a search or at a bare point (LOOK): `under`. After a click for the keyboard it says whether the field has it
 * (TOOK): `took`, and `asked` is what it was asked that about, the search and the point. All three are the test's to
 * set. `input()` is what the page was sent since the last call of it.
 */
function fieldPage() {
  const says: { under: Record<string, unknown>; found: Record<string, unknown>; took: unknown; asked: string[] } = { under: {}, found: {}, took: true, asked: [] }
  const { page, heard } = scriptedPage(call => {
    if (call.method !== 'Runtime.evaluate') return {}
    const asked = String(call.params.expression)
    if (asked.startsWith('((q, x, y) =>')) { says.asked.push(asked.slice(asked.lastIndexOf('})(') + 2)); return { result: { value: says.took } } }
    if (asked.startsWith('(q =>')) return { result: { value: { x: 60, y: 22, frame: { x: 0, y: 12, width: 120, height: 20 }, tag: 'input', text: '', ...says.found, ...(asked.includes('"look":true') ? { under: says.under } : {}) } } }
    return asked.startsWith('(secret =>') ? { result: { value: says.under } } : onePage(call)
  })
  const registry = new CapabilityRegistry()
  const window = registry.attachCdp(page)
  let seen = 0
  const input = () => { const all = heard().flat().filter(call => !/^(Runtime|Page)\./.test(call)); const fresh = all.slice(seen); seen = all.length; return fresh }
  return { says, page, window, session: new DesktopSession({ registry }), input }
}
const NAME_THE_FIELD = 'To act on the field, name it: an intent with a selector or its label, and strategy cdp'
/** The way on of a set_field whose words found no field: a selector. It does not send a caller back to a label, which leads to no field that another element names or that the page built. */
const FIELD_BY_SELECTOR = 'To fill a field, name it by a selector. Words find only an input, a text area or an editable element, and only by what it carries itself, such as a placeholder or an aria-label, or by its label element'

test('set_field over DevTools looks at the click that takes the keyboard to its field before it presses: one that would land on something else, or on a password field that is not the field, is not sent, and no text follows it', async () => {
  const { says, page, window, session, input } = fieldPage()
  const at = { x: 60, y: 22 }
  const set = async (target: { selector: string } | { name: string } | { point: { x: number; y: number } }, how: object = {}) => {
    const result = await session.intent(agent, { verb: 'set_field', window, target, text: 'Bo Reed', ...how })
    return [result.ok, result.error?.code, result.error?.retryable, result.sent, result.error?.detail, result.triedBackends, input()]
  }
  const named = [{ selector: '#name' }, { name: 'Passenger' }]

  // The field lies under the password box of a dialog the page shows: the click would go to the box, and the text
  // and the Return of a submit after it. By its selector or its name, with a strategy or none, nothing is sent.
  says.under = { covered: true, secure: true, cover: { role: 'input', label: 'Passphrase' }, name: 'input "Passenger"' }
  const boxed = [false, 'bad_point', false, false, { point: at, reason: 'secure_field' }, ['cdp'], []]
  for (const target of named) for (const how of [{}, { strategy: 'cdp' }, { submit: true }, { strategy: 'cdp', submit: true }]) {
    assert.deepEqual(await set(target, how), boxed, JSON.stringify([target, how]))
  }
  assert.equal((await session.intent(agent, { verb: 'set_field', window, target: { selector: '#name' }, text: 'Bo Reed' })).error?.message,
    `a password field is over the middle of input "Passenger", so a click there would go to it; nothing was clicked. ${NAME_THE_FIELD}, or scroll input "Passenger" clear of it`)
  // A link or a button that lies over the field would be pressed: it is named, and not clicked.
  says.under = { covered: true, cover: { role: 'a', label: 'Island route' }, name: 'input "Passenger"' }
  for (const target of named) {
    assert.deepEqual(await set(target, { submit: true }), [false, 'bad_point', false, false, { point: at, reason: 'covered', cover: { role: 'a', label: 'Island route' } }, ['cdp'], []], JSON.stringify(target))
  }
  // A password field inside what was named, at its middle, and one under a bare point.
  says.under = { secure: true, name: 'form "Sign in"' }
  assert.deepEqual(await set({ selector: '#name' }), boxed)
  says.under = { secure: true }
  assert.deepEqual(await set({ point: at }, { submit: true }), boxed)
  assert.equal((await session.intent(agent, { verb: 'set_field', window, target: { point: at }, text: 'Bo Reed' })).error?.message, `a password field is under that point; nothing was clicked. ${NAME_THE_FIELD}`)
  // The page's own method for it looks as well, and refuses the same way.
  const direct = await page.focus({ selector: '#name' }).then(() => undefined, (thrown: unknown) => thrown as ScreenRefusal)
  assert.deepEqual([direct?.code, direct?.retryable, direct?.detail, input()], ['bad_point', false, { reason: 'secure_field' }, []])

  // A password field that is named is the element its click is meant for: it takes the click and the text.
  says.found = { secure: true }
  says.under = { name: 'the password field' }
  const typed = ['mouseMoved', 'mousePressed', 'mouseReleased', 'insert Bo Reed']
  assert.deepEqual(await set({ selector: '#name' }, { strategy: 'cdp' }), [true, undefined, undefined, true, undefined, ['cdp'], typed])
  says.found = {}
  // Nothing in the way, or a page that says nothing of the point: the field is clicked and given its text, and the Return of a submit.
  for (const said of [{}, { name: 'input "Passenger"' }, 'input "Passenger" 10,10 120x24'] as unknown[]) {
    says.under = said as Record<string, unknown>
    assert.deepEqual(await set({ name: 'Passenger' }, { submit: true }), [true, undefined, undefined, true, undefined, ['cdp'], [...typed, 'down Enter', 'up Enter']], JSON.stringify(said))
  }
  // A frame of another origin shows a page nothing of its inside: the click and the text go, and the reply says what was not looked at.
  says.under = { unread: 'frame', name: 'iframe "Payment"' }
  const framed = await session.intent(agent, { verb: 'set_field', window, target: { selector: '#name' }, text: 'Bo Reed' })
  assert.deepEqual([framed.ok, framed.sent, framed.detail?.unlooked, input()], [true, true, 'cross_origin_frame', typed])
})

test('text and keys that an act aims at a point of a page look at the point before the click that aims them: a password field there is not clicked, and nothing is typed or pressed', async () => {
  const { says, window, session, input } = fieldPage()
  const target = { point: { x: 60, y: 22 } }
  // What an act came to: its refusal, or what it said of itself, and what the page was sent for it.
  const told = (act: Promise<{ unlooked?: string; sent?: boolean }>) => act.then(
    done => ['ok', done.unlooked, done.sent, input()],
    (thrown: unknown) => { const refused = thrown as ScreenRefusal; return [refused.code, refused.retryable, refused.sent, refused.detail, refused.message, input()] })
  const ways: [string, () => Promise<{ unlooked?: string; sent?: boolean }>, string[]][] = [
    ['text', () => session.act(agent, { act: 'type', window, target, text: 'ok' }), ['down o', 'up o', 'down k', 'up k']],
    ['text and a Return', () => session.act(agent, { act: 'type', window, target, text: 'ok', confirm: true }), ['down o', 'up o', 'down k', 'up k', 'down Enter', 'up Enter']],
    ['keys', () => session.act(agent, { act: 'keys', window, target, keys: ['escape'] }), ['down Escape', 'up Escape']],
    ['one key in text', () => session.act(agent, { act: 'keys', window, target, text: 's', mods: ['cmd'] }), ['down Meta', 'down s', 'up s', 'up Meta']],
  ]
  const click = ['mouseMoved', 'mousePressed', 'mouseReleased']

  // A password field is under the point. An act that clicks there is refused, and so is one that would click there
  // to type or to press keys: the refusal is the click's, and nothing at all is sent.
  says.under = { secure: true }
  const blind = ['bad_point', false, false, { reason: 'secure_field' }, `a password field is under that point; nothing was clicked. ${NAME_THE_FIELD}`, []]
  for (const [what, act] of ways) assert.deepEqual(await told(act()), blind, what)
  // Nothing in the way: the click goes, and the text or the keys after it.
  says.under = {}
  for (const [what, act, keys] of ways) assert.deepEqual(await told(act()), ['ok', undefined, true, [...click, ...keys]], what)
  // A frame of another origin shows a page nothing of its inside: the act goes, and says what was not looked at.
  says.under = { unread: 'frame' }
  for (const [what, act, keys] of ways) assert.deepEqual(await told(act()), ['ok', 'cross_origin_frame', true, [...click, ...keys]], what)
})

test('set_field over DevTools types only where the field it clicked has the keyboard after the click: a field that did not take it gets no text, and the refusal says that the click went out', async () => {
  const { says, page, window, session, input } = fieldPage()
  const at = { x: 60, y: 22 }
  const set = async (target: { selector: string } | { name: string } | { point: { x: number; y: number } }, how: object = {}) => {
    const result = await session.intent(agent, { verb: 'set_field', window, target, text: 'Bo Reed', ...how })
    return [result.ok, result.error?.code, result.error?.retryable, result.sent, result.error?.detail, result.triedBackends, input()]
  }
  const click = ['mouseMoved', 'mousePressed', 'mouseReleased']

  // The page says that the field does not have the keyboard after the click: it is disabled, or the page kept the
  // keyboard where it was. The click went out and nothing else: no text, and no Return of a submit.
  says.took = false
  says.under = { name: 'input "Port"' }
  const kept = [false, 'no_effect', false, true, { point: at, reason: 'focus_elsewhere', focusClick: true, pressesSent: 1, releasesSent: 1 }, ['cdp'], click]
  for (const target of [{ selector: '#port' }, { name: 'Port' }]) for (const how of [{}, { strategy: 'cdp' }, { submit: true }]) {
    assert.deepEqual(await set(target, how), kept, JSON.stringify([target, how]))
  }
  assert.equal((await session.intent(agent, { verb: 'set_field', window, target: { selector: '#port' }, text: 'Bo Reed' })).error?.message,
    'the click on the input went out and it did not take the keyboard, so nothing was selected and nothing was typed: the text would have gone to whatever has the keyboard. A field that is disabled takes none, and a page can keep the keyboard where it is. Read the page before sending anything else')
  input()
  // The field is said by its kind alone, in this tool's words, and never by its label: a caller that may press a
  // field need not be one that may read the page, and the click of a set_field goes to whatever a selector names.
  // What the page calls the element is not repeated, whatever it is: a role with a label, a role in the page's
  // own letters, a role or a tag that is no word of this tool's, a long name. A name that is no text names nothing.
  const clicked = async (name: unknown) => {
    says.under = { name }
    const told = (await session.intent(agent, { verb: 'set_field', window, target: { selector: '#port' }, text: 'Bo Reed' })).error!.message
    input()
    return told.replace(` went out and it did not take the keyboard, so nothing was selected and nothing was typed: the text would have gone to whatever has the keyboard. A field that is disabled takes none, and a page can keep the keyboard where it is. Read the page before sending anything else`, '').replace(/ went out and what is there did not take the keyboard, .*$/, '')
  }
  assert.deepEqual([
    await clicked('input "Cabin for the 09:40 sailing"'), await clicked('textarea "Notes"'), await clicked('label "Port"'), await clicked('TextBox "Port"'), await clicked('the password field'),
    await clicked('div "Cabin for the 09:40 sailing"'), await clicked('cabin-0940 "Port"'), await clicked('é'.repeat(300)), await clicked('Cabin for the 09:40 sailing'), await clicked(7), await clicked('  '),
  ], [
    'the click on the input', 'the click on the text area', 'the click on the label', 'the click on the text box', 'the click on the password field',
    'the click on the element', 'the click on the element', 'the click on the element', 'the click on the element', 'the click at that point', 'the click at that point',
  ])
  says.under = {}
  assert.deepEqual(await set({ point: at }, { submit: true }), kept)
  assert.match((await session.intent(agent, { verb: 'set_field', window, target: { point: at }, text: 'Bo Reed' })).error!.message, /^the click at that point went out and what is there did not take the keyboard, so nothing was selected and nothing was typed: /)
  input()
  // The page is asked about the element the search found, as the search found it, and about the point of the click.
  assert.deepEqual([...new Set(says.asked)], ['({"selector":"#port","role":"textfield"}, 60, 22)', '({"name":"Port","role":"textfield"}, 60, 22)', '(null, 60, 22)'])
  // The page's own method for it asks as well, and refuses the same way.
  says.under = { name: 'input "Port"' }
  const direct = await page.focus({ selector: '#port' }).then(() => undefined, (thrown: unknown) => thrown as ScreenRefusal)
  assert.deepEqual([direct?.code, direct?.retryable, direct?.detail, input()], ['no_effect', false, { reason: 'focus_elsewhere', focusClick: true, pressesSent: 1, releasesSent: 1 }, click])

  // The field has the keyboard, or the page says nothing against it: the text goes, and the Return of a submit.
  for (const said of [true, null, {}, 'input "Port" 10,10 120x24'] as unknown[]) {
    says.took = said
    assert.deepEqual(await set({ name: 'Port' }, { submit: true }), [true, undefined, undefined, true, undefined, ['cdp'], [...click, 'insert Bo Reed', 'down Enter', 'up Enter']], JSON.stringify(said))
  }
})

test('a page says whether the field that was clicked for the keyboard has it, and what the field holds is selected only then', async () => {
  // A page of rows, one element to a row, each 24 high from 10 down in steps of 30. `has` is what has the keyboard.
  // What was selected is written down, and how often the page was given a moment before it answered.
  type El = Record<string, any>
  const selected: string[] = []
  let waits = 0, meanwhile: (() => void) | undefined
  const make = (id: string, more: El = {}): El => Object.assign(field({ id }), { id, isContentEditable: false, select() { selected.push(id) }, closest: () => null, ...more })
  const who = make('who'), port = make('port'), cabin = make('cabin')
  // A paragraph in an editing host, a label whose control is the passenger field, and a frame with two fields in it.
  const para = make('para', { tagName: 'P', select: undefined })
  const note = make('note', { tagName: 'DIV', select: undefined, isContentEditable: true })
  note.contains = (other: unknown) => other === note || other === para
  const label = make('label', { tagName: 'LABEL', select: undefined, control: who })
  label.closest = () => label
  const mate = make('mate'), cook = make('cook')
  const inner: El = { body: { tagName: 'BODY', isContentEditable: false, contains: () => true }, elementFromPoint: (_x: number, y: number) => y < 12 ? mate : cook }
  for (const e of [mate, cook, inner.body]) e.ownerDocument = inner
  const crew = make('crew', { tagName: 'IFRAME', select: undefined, clientLeft: 0, clientTop: 0, contentDocument: inner })
  // A host with an open shadow root, and two fields in that: the rope above the middle of the host, the sail below.
  const rope = make('rope'), sail = make('sail')
  const shadow: El = { elementFromPoint: (_x: number, y: number) => y < row(hold) ? rope : sail, activeElement: rope }
  for (const e of [rope, sail]) e.getRootNode = () => shadow
  const hold = make('hold', { tagName: 'DIV', select: undefined, shadowRoot: shadow })
  const all = [who, port, cabin, para, note, label, crew, hold]
  const body: El = { tagName: 'BODY', isContentEditable: false, contains: () => true }
  const doc: El = {
    body, activeElement: body,
    querySelectorAll: (selector: string) => selector === 'input' ? all.filter(e => e.tagName === 'INPUT') : all,
    querySelector: (selector: string) => all.find(e => `#${e.id}` === selector) ?? null,
    elementFromPoint: (_x: number, y: number) => all.find(e => { const r = e.getBoundingClientRect(); return y >= r.top && y < r.bottom }) ?? body,
    execCommand: (command: string) => { selected.push(command) },
  }
  const world = { ...formWorld(all as never), document: doc, setTimeout: (again: () => void) => { waits += 1; meanwhile?.(); again() } }
  for (const e of [...all, body, rope, sail]) e.ownerDocument = doc
  const page = Object.assign(formPage([], world), { click: async () => ({}) })
  // The middle of a row, and what the page answers for a click there: whether the field has the keyboard, what was
  // selected, and how many moments it was given.
  const row = (e: El) => 22 + 30 * all.indexOf(e)
  const asked = async (query: { selector?: string }, y: number, has: El, then?: () => void) => {
    selected.length = 0; waits = 0; meanwhile = then; doc.activeElement = has
    return [await page.focusAt({ x: 100, y }, query), [...selected], waits]
  }
  assert.deepEqual({
    itself: await asked({ selector: '#who' }, row(who), who),
    // A field that is disabled was clicked: the keyboard stayed with the field that had it, or is nowhere.
    stayed: await asked({ selector: '#port' }, row(port), who),
    nowhere: await asked({ selector: '#port' }, row(port), body),
    atPoint: await asked({}, row(port), who),
    // The page handed the keyboard on a moment after the click.
    later: await asked({ selector: '#who' }, row(who), body, () => { if (waits === 2) doc.activeElement = who }),
    // With no search the field is what the page has at the point, or the editing host that is part of.
    pointed: await asked({}, row(cabin), cabin),
    edited: await asked({}, row(para), note),
    // A label's control, the element that was found whatever is at the point, and what is at the point when the
    // search finds nothing any more.
    labelled: await asked({ selector: '#label' }, row(label), who),
    found: await asked({ selector: '#who' }, row(cabin), who),
    gone: await asked({ selector: '#gone' }, row(cabin), cabin),
  }, {
    itself: [true, ['who'], 0], stayed: [false, [], 5], nowhere: [false, [], 5], atPoint: [false, [], 5], later: [true, ['who'], 2],
    pointed: [true, ['cabin'], 0], edited: [true, ['selectAll'], 0], labelled: [true, ['who'], 0], found: [true, ['who'], 0], gone: [true, ['cabin'], 0],
  })
  // In a frame of the page's own origin the same is asked inside it: the field at the point, and not the one beside
  // it that has the keyboard. A frame with nothing active has the keyboard nowhere, and one of another origin
  // shows nothing of its inside: the keyboard is in the frame, and no more can be told.
  const framed = async (y: number, has: El) => { inner.activeElement = has; return (await asked({ selector: '#crew' }, row(crew) - 12 + y, crew)).slice(0, 2) }
  assert.deepEqual([await framed(18, mate), await framed(18, cook), await framed(5, mate), await framed(18, inner.body)], [[false, []], [true, []], [true, []], [false, []]])
  Object.defineProperty(crew, 'contentDocument', { get() { throw new Error('a frame of another origin') } })
  assert.deepEqual(await asked({ selector: '#crew' }, row(crew), crew), [true, [], 0])
  // An open shadow root is asked the same way, at the same point: the field in it that is there, and not the one
  // beside it that has the keyboard. A closed one shows nothing of its inside, as a frame of another origin: the
  // keyboard is in its host, and no more can be told.
  const shadowed = async (y: number, has: El) => { shadow.activeElement = has; return (await asked({ selector: '#hold' }, row(hold) + y, hold)).slice(0, 2) }
  assert.deepEqual([await shadowed(6, rope), await shadowed(-6, rope), await shadowed(6, sail)], [[false, []], [true, []], [true, []]])
  hold.shadowRoot = null
  assert.deepEqual(await asked({ selector: '#hold' }, row(hold), hold), [true, [], 0])
})

test('set_field over DevTools presses only what text can go into: words that are on a button find no field, a selector that names a control of another kind is not pressed, and a click that left the keyboard on such a control is followed by no text and no Return', async () => {
  const { says, page, window, session, input } = fieldPage()
  const at = { x: 60, y: 22 }
  const set = async (target: { selector: string } | { name: string; role?: string } | { point: { x: number; y: number } }, how: object = {}) => {
    const result = await session.intent(agent, { verb: 'set_field', window, target, text: 'Bo Reed', ...how })
    return [result.ok, result.error?.code, result.error?.retryable, result.sent, result.error?.detail, result.triedBackends, input()]
  }
  const message = async (target: { selector: string } | { name: string } | { point: { x: number; y: number } }) => {
    const result = await session.intent(agent, { verb: 'set_field', window, target, text: 'Bo Reed', submit: true })
    input()
    return result.error?.message
  }
  const ways = [{}, { strategy: 'cdp' }, { submit: true }, { strategy: 'cdp', submit: true }]
  const click = ['mouseMoved', 'mousePressed', 'mouseReleased']

  // The page says of what the search found that it is not one for text: the words are on a button. That is no
  // field found. Nothing is pressed, with a strategy or none, with a Return to follow or without, and it ends there.
  says.found = { notField: { kind: 'button' } }
  const none = [false, 'not_found', false, false, { reason: 'target_not_found' }, ['cdp'], []]
  for (const target of [{ name: 'Search' }, { name: 'Search', role: 'button' }]) for (const how of ways) assert.deepEqual(await set(target, how), none, JSON.stringify([target, how]))
  const fill = FIELD_BY_SELECTOR
  assert.equal(await message({ name: 'Search' }),
    `"Search" was not found: no field that takes text has those words. a button has them, and a set_field does not press it: nothing was clicked and nothing was typed. To press it, send an intent click. ${fill}`)
  // What has the words is said by its kind alone. A heading is no control of any kind, a select is picked from
  // with choose, the label of a checkbox is the label of one, a file input is pressed by nothing here, and a
  // credential field is the password field, of whatever kind it is.
  const said = async (notField: object) => { says.found = { notField }; return (await message({ name: 'Search' }))!.replace('"Search" was not found: no field that takes text has those words. ', '').replace(` ${fill}`, '') }
  assert.deepEqual([
    await said({}), await said({ kind: 'select' }), await said({ kind: 'checkbox', label: true }), await said({ kind: 'file' }),
    await said({ secure: true }), await said({ kind: 'button', secure: true }),
  ], [
    'another element has them, and a set_field does not press it: nothing was clicked and nothing was typed.',
    'a select has them, and a set_field does not press it: nothing was clicked and nothing was typed. To pick one of its options, send an intent choose.',
    'the label of a checkbox has them, and a set_field does not press it: nothing was clicked and nothing was typed. To press it, send an intent click.',
    'a file input has them, and a set_field does not press it: nothing was clicked and nothing was typed.',
    'the password field has them, and a set_field does not press it: nothing was clicked and nothing was typed.',
    'the password field has them, and a set_field does not press it: nothing was clicked and nothing was typed. To press it, send an intent click.',
  ])

  // A selector names its element, and the page says that it is a control of another kind. It takes no text, so it
  // is not pressed either: the refusal is the one for an element that does not take an act, with the intent that fits.
  says.found = { notField: { kind: 'button' } }
  const control = [false, 'unavailable', false, false, { reason: 'unsupported_action' }, ['cdp'], []]
  for (const how of ways) assert.deepEqual(await set({ selector: '#go' }, how), control, JSON.stringify(how))
  assert.equal(await message({ selector: '#go' }), 'the element is a button, which takes no text, so a set_field does not press it: nothing was clicked and nothing was typed. To press it, send an intent click')
  says.found = { notField: { kind: 'select' } }
  assert.equal(await message({ selector: '#route' }), 'the element is a select, which takes no text, so a set_field does not press it: nothing was clicked and nothing was typed. To pick one of its options, send an intent choose')
  says.found = { notField: { kind: 'color' } }
  assert.equal(await message({ selector: '#hull' }), 'the element is a colour input, which takes no text, so a set_field does not press it: nothing was clicked and nothing was typed')
  says.found = { notField: { kind: 'option' } }
  assert.equal(await message({ selector: '#fast' }), 'the element is an option of a select, which takes no text, so a set_field does not press it: nothing was clicked and nothing was typed. To pick it, send an intent choose that names its select')
  says.found = { notField: { kind: 'checkbox', label: true, secure: true } }
  assert.equal(await message({ selector: '#pin' }), 'the password field is the label of a checkbox, which takes no text, so a set_field does not press it: nothing was clicked and nothing was typed. To press it, send an intent click')
  // Every kind in the words of a refusal, with the intent that fits it where one does. A kind the page words in
  // its own way is a control of another kind.
  const kinds: Record<string, string> = {}
  for (const kind of ['button', 'link', 'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'summary', 'select', 'option', 'slider', 'file', 'color', 'dial']) {
    says.found = { notField: { kind } }
    kinds[kind] = (await message({ selector: '#it' }))!.replace(/^the element is /, '').replace(', which takes no text, so a set_field does not press it: nothing was clicked and nothing was typed', '')
  }
  const press = '. To press it, send an intent click'
  assert.deepEqual(kinds, {
    button: `a button${press}`, link: `a link${press}`, checkbox: `a checkbox${press}`, radio: `a radio button${press}`, switch: `a switch${press}`, tab: `a tab${press}`,
    menuitem: `a menu item${press}`, menuitemcheckbox: `a menu item${press}`, menuitemradio: `a menu item${press}`, summary: `a summary${press}`,
    select: 'a select. To pick one of its options, send an intent choose', option: 'an option of a select. To pick it, send an intent choose that names its select',
    slider: 'a slider', file: 'a file input', color: 'a colour input', dial: 'a control of another kind',
  })
  // Nothing of the element is quoted. Nothing was sent for these answers, and a caller that may act on a page
  // need not be one that may read it, so a page that says more of the element than its kind is not repeated: a
  // name with the label in it, as a look gives one, a role or a kind in the page's own words. Not for words, and
  // not for a selector, where the caller gave nothing that the label could be part of.
  for (const more of [
    { name: 'button "Cancel the 09:40 sailing"', kind: 'button' }, { name: 'h2 "Cancel the 09:40 sailing"' }, { name: 7, kind: 'button' },
    { name: 'é'.repeat(300), role: 'Cancel the 09:40 sailing', label: 'Cancel the 09:40 sailing', kind: 'Cancel the 09:40 sailing', secure: 'Cancel the 09:40 sailing' },
  ]) {
    says.found = { notField: more }
    for (const target of [{ name: 'Search' }, { selector: '#go' }]) {
      const told = (await message(target))!
      assert.ok(!/Cancel|09:40|sailing|é|h2|\b7\b/.test(told), `${JSON.stringify(target)}: ${told}`)
      assert.match(told, 'name' in target ? /^"Search" was not found: no field that takes text has those words\. (a button|another element|a control of another kind) has them, / : /^the element is a (button|control of another kind), /)
    }
  }
  // The page's own method for it asks the same. Words on something else find no field, and a control that a
  // selector names is refused: nothing is pressed for either.
  says.found = { notField: { kind: 'button' } }
  const refused = await page.focus({ selector: '#go' }).then(() => undefined, (thrown: unknown) => thrown as ScreenRefusal)
  assert.deepEqual([refused?.code, refused?.retryable, refused?.detail, await page.focus({ name: 'Go' }), input()], ['unavailable', false, { reason: 'unsupported_action' }, false, []])

  // The element is pressed where the page says nothing against it: a field, a box around one, a bare point. After
  // the click the page says that a control of another kind has the keyboard. The click went out and nothing else:
  // no text, and no Return of a submit, which would press that control again. What the click did is not known.
  says.found = {}
  says.under = { name: 'div "Toolbar"' }
  says.took = { other: 'button' }
  const pressed = [false, 'unavailable', false, true, { point: at, reason: 'delivery_unknown', focusClick: true, pressesSent: 1, releasesSent: 1 }, ['cdp'], click]
  for (const target of [{ selector: '#bar' }, { name: 'Toolbar' }]) for (const how of ways) assert.deepEqual(await set(target, how), pressed, JSON.stringify([target, how]))
  assert.equal(await message({ selector: '#bar' }),
    'the click on the element went out and the keyboard is on a button after it, which takes no text, so nothing was selected, nothing was typed and no Return was sent. What the click did there is not known: read the page before sending anything else')
  says.under = {}
  says.took = { other: 'checkbox' }
  assert.deepEqual(await set({ point: at }, { submit: true }), pressed)
  assert.equal(await message({ point: at }),
    'the click at that point went out and the keyboard is on a checkbox after it, which takes no text, so nothing was selected, nothing was typed and no Return was sent. What the click did there is not known: read the page before sending anything else')
  // A kind the page words in its own way is said as a control of another kind, and the page's own method refuses the same way.
  says.took = { other: 'constructor' }
  assert.match((await message({ point: at }))!, /^the click at that point went out and the keyboard is on a control of another kind after it, which takes no text, /)
  const after = await page.focus({ selector: '#bar' }).then(() => undefined, (thrown: unknown) => thrown as ScreenRefusal)
  assert.deepEqual([after?.code, after?.retryable, after?.detail, input()], ['unavailable', false, { reason: 'delivery_unknown', focusClick: true, pressesSent: 1, releasesSent: 1 }, click])
  // The element that was clicked is said by its kind alone here too, and never by its label, whatever the page calls it.
  says.took = { other: 'link' }
  for (const [name, kind] of [['input "Cabin for the 09:40 sailing"', 'the input'], ['div "Cabin for the 09:40 sailing"', 'the element'], ['é'.repeat(300), 'the element']] as const) {
    says.under = { name }
    const told = await page.focus({ selector: '#bar' }).then(() => undefined, (thrown: unknown) => thrown as ScreenRefusal)
    assert.ok(told!.message.startsWith(`the click on ${kind} went out and the keyboard is on a link after it, `), told!.message)
    input()
  }
  says.under = {}
  // A page that names no kind has said nothing against the field: the text goes, and the Return of a submit.
  for (const took of [{ other: '' }, { other: 7 }, { kind: 'button' }] as unknown[]) {
    says.took = took
    assert.deepEqual(await set({ selector: '#bar' }, { submit: true }), [true, undefined, undefined, true, undefined, ['cdp'], [...click, 'insert Bo Reed', 'down Enter', 'up Enter']], JSON.stringify(took))
  }

  // What the page is asked. Both searches of a set_field are for a field, and the search of a click is not.
  const asks: string[] = []
  const plain = scriptedPage(call => {
    if (call.method !== 'Runtime.evaluate') return {}
    const asked = String(call.params.expression)
    if (!asked.startsWith('(q =>')) return onePage(call)
    asks.push(asked.slice(asked.lastIndexOf('})(') + 2))
    return { result: { value: null } }
  })
  const registry = new CapabilityRegistry()
  const board = registry.attachCdp(plain.page)
  const asking = new DesktopSession({ registry })
  await asking.intent(agent, { verb: 'set_field', window: board, target: { name: 'Search' }, text: 'Bo Reed', strategy: 'cdp' })
  await asking.intent(agent, { verb: 'click', window: board, target: { name: 'Search' }, strategy: 'cdp' })
  assert.deepEqual(asks, ['({"name":"Search","role":"textfield","look":true,"field":true})', '({"name":"Search","look":true,"field":true})', '({"name":"Search","look":true})'])
})

test('a page says of what a search for a field found whether text can go into it, before anything is scrolled: words find a field, a label of one or an editing host, a selector is held back only for a control of another kind, and a click finds what it found before', async () => {
  // Elements one to a row, as a page's scripts see them. `scrolls` counts what the page was asked to bring into view.
  type El = ReturnType<typeof element> & Record<string, any>
  let scrolls = 0
  const make = (id: string, tag: string, attrs: Record<string, string> = {}, text = '', more: Record<string, unknown> = {}): El =>
    Object.assign(element(tag, { id, ...attrs }, text), { isContentEditable: false, closest: () => null, scrollIntoView: () => { scrolls += 1 }, ...more })
  const labelOf = (id: string, text: string, control: El) => { const label: El = make(id, 'label', {}, text, { control }); label.closest = () => label; return label }
  const pageOf = (parts: El[]) => {
    const world = formWorld(parts as never)
    return formPage([], { ...world, document: {
      querySelectorAll: (selector: string) => parts.filter(part => part.matches(selector)),
      querySelector: (selector: string) => parts.find(part => `#${part.getAttribute('id')}` === selector) ?? null,
      elementFromPoint: (_x: number, y: number) => parts.find(part => { const r = part.getBoundingClientRect(); return y >= r.top && y < r.bottom }) ?? null,
    } })
  }
  // What a search says: the tag where the element is one to press, what is not a field where it is not, and
  // whether the point was looked at.
  const found = async (parts: El[], query: { name?: string; selector?: string; role?: string }, field = true) => {
    const at = await pageOf(parts).locate(query, { look: true, ...(field ? { field: true } : {}) })
    return !at ? undefined : at.notField ? [{ ...at.notField }, at.under === undefined] : [at.tag, at.under !== undefined]
  }
  const input = (id: string, attrs: Record<string, string> = {}) => make(id, 'input', attrs)
  const port = () => input('port')
  const boxed = () => { const box = input('trip', { type: 'checkbox' }); return [box, labelOf('label', 'Return trip', box)] }

  // By words. Text can go into a field, into an element with the role of one, and into an editing host or a
  // paragraph inside one. A label, or text inside a label, leads to its control where that takes text.
  assert.deepEqual({
    field: await found([input('q', { placeholder: 'Search' })], { name: 'Search' }),
    area: await found([make('note', 'textarea', { placeholder: 'Notes' })], { name: 'Notes' }),
    role: await found([make('find', 'div', { role: 'textbox', 'aria-label': 'Search' })], { name: 'Search' }),
    host: await found([make('log', 'div', { contenteditable: 'plaintext-only' }, 'Deck notes', { isContentEditable: true })], { name: 'Deck notes' }),
    inHost: await found([make('line', 'p', {}, 'Calm sea', { isContentEditable: true })], { name: 'Calm sea' }),
    label: await (async () => { const field = port(); return found([field, labelOf('label', 'Harbour of call', field)], { name: 'Harbour of call' }) })(),
    inLabel: await (async () => { const field = port(), label = labelOf('label', '', field); return found([field, label, make('words', 'span', {}, 'Harbour of call', { closest: () => label })], { name: 'Harbour of call' }) })(),
  }, { field: ['input', true], area: ['textarea', true], role: ['div', true], host: ['div', true], inHost: ['p', true], label: ['label', true], inLabel: ['span', true] })
  // Anything else that has the words is not pressed for a field, whatever role was asked for. A control of
  // another kind is named by its kind, and the label of one as the label. Nothing was looked at.
  assert.deepEqual({
    button: await found([make('go', 'button', {}, 'Search')], { name: 'Search' }),
    asButton: await found([make('go', 'button', {}, 'Search')], { name: 'Search', role: 'button' }),
    submit: await found([input('go', { type: 'submit', 'aria-label': 'Search' })], { name: 'Search' }),
    link: await found([make('fares', 'a', { href: '#fares' }, 'Fares')], { name: 'Fares' }),
    checkbox: await found([input('trip', { type: 'checkbox', 'aria-label': 'Return trip' })], { name: 'Return trip' }),
    select: await found([make('route', 'select', { 'aria-label': 'Route' }, 'All routes')], { name: 'Route' }),
    tab: await found([make('fares', 'div', { role: 'tab' }, 'Fares')], { name: 'Fares' }),
    labelOfBox: await found(boxed(), { name: 'Return trip' }),
    heading: await found([make('title', 'h2', {}, 'Search')], { name: 'Search' }),
    box: await found([make('bar', 'div', {}, 'Search')], { name: 'Search' }),
    built: await found([make('find', 'ferry-search', { 'aria-label': 'Search' })], { name: 'Search' }),
    // A control of another kind inside the label of a field is that control: a press on it does not reach the field.
    buttonInLabel: await (async () => { const field = port(), label = labelOf('label', 'Port', field); return found([field, label, make('help', 'button', {}, 'Help', { closest: () => label })], { name: 'Help' }) })(),
  }, {
    button: [{ kind: 'button' }, true], asButton: [{ kind: 'button' }, true], submit: [{ kind: 'button' }, true], link: [{ kind: 'link' }, true],
    checkbox: [{ kind: 'checkbox' }, true], select: [{ kind: 'select' }, true], tab: [{ kind: 'tab' }, true], labelOfBox: [{ kind: 'checkbox', label: true }, true],
    heading: [{}, true], box: [{}, true], built: [{}, true], buttonInLabel: [{ kind: 'button' }, true],
  })
  // By a selector the caller named the element. Only a control of another kind is held back, and the label of
  // one: a box around a field, an element the page built and a link with no address are pressed.
  assert.deepEqual({
    button: await found([make('go', 'button', {}, 'Go')], { selector: '#go' }),
    reset: await found([input('go', { type: 'reset' })], { selector: '#go' }),
    radio: await found([input('deck', { type: 'radio' })], { selector: '#deck' }),
    range: await found([input('bikes', { type: 'range' })], { selector: '#bikes' }),
    file: await found([input('ticket', { type: 'file' })], { selector: '#ticket' }),
    colour: await found([input('hull', { type: 'color' })], { selector: '#hull' }),
    select: await found([make('route', 'select', {}, 'All routes')], { selector: '#route' }),
    option: await found([make('fast', 'option', {}, 'Express')], { selector: '#fast' }),
    summary: await found([make('more', 'summary', {}, 'More')], { selector: '#more' }),
    asButton: await found([make('go', 'div', { role: 'button' }, 'Go')], { selector: '#go' }),
    asSwitch: await found([make('wifi', 'span', { role: 'switch', 'aria-label': 'Wi-Fi' })], { selector: '#wifi' }),
    labelOfBox: await found(boxed(), { selector: '#label' }),
  }, {
    button: [{ kind: 'button' }, true], reset: [{ kind: 'button' }, true], radio: [{ kind: 'radio' }, true],
    range: [{ kind: 'slider' }, true], file: [{ kind: 'file' }, true], colour: [{ kind: 'color' }, true],
    select: [{ kind: 'select' }, true], option: [{ kind: 'option' }, true], summary: [{ kind: 'summary' }, true],
    asButton: [{ kind: 'button' }, true], asSwitch: [{ kind: 'switch' }, true],
    labelOfBox: [{ kind: 'checkbox', label: true }, true],
  })
  // What is said of an element that is not pressed is nothing the page wrote: its kind in a word of this tool's,
  // whether it is the label of that kind, and whether it is a credential field. Its label, its role as the page
  // writes it and its tag are in no answer, whether words found it or a selector names it.
  const saidOf = async (parts: El[], query: { name?: string; selector?: string }) => JSON.stringify((await pageOf(parts).locate(query, { look: true, field: true }))?.notField)
  assert.deepEqual([
    await saidOf([make('go', 'button', { 'aria-label': 'Cancel the 09:40 sailing' }, 'Cancel')], { name: 'Cancel' }),
    await saidOf([make('go', 'div', { role: ' Button ', 'aria-label': 'Cancel the 09:40 sailing' })], { selector: '#go' }),
    await saidOf([make('fare', 'ferry-fare', { 'aria-label': 'Cancel the 09:40 sailing' })], { name: 'Cancel' }),
    await saidOf([make('pin', 'ferry-code', { 'aria-label': 'Boarding code', autocomplete: 'one-time-code' })], { name: 'Boarding code' }),
    await saidOf([make('pin', 'input', { type: 'checkbox', 'aria-label': 'Boarding code', autocomplete: 'one-time-code' })], { selector: '#pin' }),
  ], ['{"kind":"button"}', '{"kind":"button"}', '{}', '{"secure":true}', '{"kind":"checkbox","secure":true}'])
  assert.deepEqual({
    field: await found([port()], { selector: '#port' }),
    box: await found([make('bar', 'div', {}, 'Search')], { selector: '#bar' }),
    built: await found([make('find', 'ferry-search')], { selector: '#find' }),
    anchor: await found([make('top', 'a', {}, 'Top')], { selector: '#top' }),
    label: await (async () => { const field = port(); return found([field, labelOf('label', 'Port', field)], { selector: '#label' }) })(),
    // A control of another kind that is edited as text is one for text.
    edited: await found([make('go', 'div', { role: 'button' }, 'Go', { isContentEditable: true })], { selector: '#go' }),
  }, { field: ['input', true], box: ['div', true], built: ['ferry-search', true], anchor: ['a', true], label: ['label', true], edited: ['div', true] })
  // Every kind there is, by the selector of one element of it: its tag, the type of an input, or its role.
  const kindOf = async (tag: string, attrs: Record<string, string>) => (await pageOf([make('it', tag, attrs)]).locate({ selector: '#it' }, { look: true, field: true }))?.notField?.kind ?? null
  const kinds: [string | null, string, Record<string, string>][] = [
    ['button', 'button', {}], ['select', 'select', {}], ['option', 'option', {}], ['summary', 'summary', {}], ['link', 'a', { href: '#fares' }], ['link', 'area', { href: '#fares' }],
    ['checkbox', 'input', { type: 'checkbox' }], ['radio', 'input', { type: 'radio' }], ['slider', 'input', { type: 'range' }], ['file', 'input', { type: 'file' }], ['color', 'input', { type: 'color' }],
    ['button', 'input', { type: 'button' }], ['button', 'input', { type: 'submit' }], ['button', 'input', { type: 'reset' }], ['button', 'input', { type: 'image' }],
    ...['button', 'link', 'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'slider'].map((role): [string, string, Record<string, string>] => [role, 'div', { role }]),
    // A role is read whatever its case and the space around it.
    ['button', 'span', { role: ' Button ' }],
    // No kind: text goes into it, or a page script cannot tell what a press on it leads to.
    [null, 'input', {}], [null, 'input', { type: 'search' }], [null, 'input', { type: 'number' }], [null, 'textarea', {}], [null, 'div', { role: 'textbox' }], [null, 'input', { role: 'button' }],
    [null, 'div', {}], [null, 'a', {}], [null, 'area', {}], [null, 'div', { role: 'heading' }], [null, 'div', { role: 'searchbox' }], [null, 'details', {}], [null, 'label', {}], [null, 'ferry-search', {}],
  ]
  for (const [kind, tag, attrs] of kinds) assert.equal(await kindOf(tag, attrs), kind, `${tag} ${JSON.stringify(attrs)}`)
  // A search that is not for a field finds what it found before: a click's, the ends of a drag. And a search for
  // a field scrolls nothing for an element it does not press, where one that is pressed is brought into view.
  assert.deepEqual([await found([make('go', 'button', {}, 'Search')], { name: 'Search' }, false), await found([make('go', 'button', {}, 'Go')], { selector: '#go' }, false)], [['button', true], ['button', true]])
  const far = (tag: string, attrs: Record<string, string>) => make('far', tag, attrs, '', { getBoundingClientRect: () => ({ left: 10, top: 900, right: 210, bottom: 924, width: 200, height: 24 }) })
  scrolls = 0
  assert.deepEqual([await found([far('button', {})], { selector: '#far' }), scrolls, await found([far('input', {})], { selector: '#far' }), scrolls], [[{ kind: 'button' }, true], 0, ['input', true], 1])
})

test('a page says after the click for the keyboard when a control of another kind has it: nothing is selected, a control that hands the keyboard on to a field is waited for, and what a script cannot see into is taken as before', async () => {
  // A page of rows, one element to a row. `has` is what has the keyboard, and what was selected is written down.
  type El = ReturnType<typeof element> & Record<string, any>
  const selected: string[] = []
  let waits = 0, meanwhile: (() => void) | undefined
  const make = (id: string, tag: string, attrs: Record<string, string> = {}, more: Record<string, unknown> = {}): El =>
    Object.assign(element(tag, { id, ...attrs }), { id, isContentEditable: false, select() { selected.push(id) }, closest: () => null, ...more })
  const who = make('who', 'input'), go = make('go', 'button'), fares = make('fares', 'a', { href: '#fares' }), trip = make('trip', 'input', { type: 'checkbox' })
  const label = make('label', 'label', {}, { control: trip })
  label.closest = () => label
  const bar = make('bar', 'div'), menu = make('menu', 'div', { role: 'menuitem' }), built = make('built', 'ferry-search'), crew = make('crew', 'iframe')
  bar.contains = (other: unknown) => other === bar || other === go || other === who
  Object.defineProperty(crew, 'contentDocument', { get() { throw new Error('a frame of another origin') } })
  const mute: El = Object.assign(make('mute', 'button'), { matches: undefined })
  const all = [who, go, fares, trip, label, bar, menu, built, crew, mute]
  const body: El = { tagName: 'BODY', isContentEditable: false, contains: () => true } as never
  const doc: Record<string, any> = {
    body, activeElement: body,
    querySelectorAll: (selector: string) => all.filter(e => typeof e.matches === 'function' && e.matches(selector)),
    querySelector: (selector: string) => all.find(e => `#${e.id}` === selector) ?? null,
    elementFromPoint: (_x: number, y: number) => all.find(e => { const r = e.getBoundingClientRect(); return y >= r.top && y < r.bottom }) ?? body,
    execCommand: (command: string) => { selected.push(command) },
  }
  const world = { ...formWorld(all as never), document: doc, setTimeout: (again: () => void) => { waits += 1; meanwhile?.(); again() } }
  for (const e of [...all, body]) e.ownerDocument = doc
  const page = Object.assign(formPage([], world), { click: async () => ({}) })
  const row = (e: El) => 22 + 30 * all.indexOf(e)
  const asked = async (query: { selector?: string }, at: El, has: El, then?: () => void) => {
    selected.length = 0; waits = 0; meanwhile = then; doc.activeElement = has
    return [await page.focusAt({ x: 100, y: row(at) }, query), [...selected], waits]
  }
  assert.deepEqual({
    // The field has the keyboard: what it holds is selected at once.
    field: await asked({ selector: '#who' }, who, who),
    // A button, a link, an element with the role of a menu item, at a point or by a selector: each took the
    // keyboard and takes no text. The page is asked to the end of the wait, and nothing is selected.
    button: await asked({}, go, go),
    link: await asked({}, fares, fares),
    item: await asked({ selector: '#menu' }, menu, menu),
    // The label of a checkbox was pressed, and the checkbox has the keyboard.
    behindLabel: await asked({ selector: '#label' }, label, trip),
    // A box around a button and a field: the button in it took the keyboard, and then the field.
    inBox: await asked({ selector: '#bar' }, bar, go),
    handedOn: await asked({ selector: '#bar' }, bar, go, () => { if (waits === 2) doc.activeElement = who }),
    // What a script cannot see into is taken to have the keyboard for text, as before: an element the page
    // built, which can keep a field where no script sees it, a frame of another origin, and an element that
    // cannot be asked what it is.
    built: await asked({ selector: '#built' }, built, built),
    frame: await asked({ selector: '#crew' }, crew, crew),
    mute: await asked({}, mute, mute),
    // The keyboard stayed with a button that had it before, while a field that is disabled was clicked: it is
    // elsewhere, as before, and that is not the answer for a control that was pressed.
    elsewhere: await asked({ selector: '#who' }, who, go),
  }, {
    field: [true, ['who'], 0], button: [{ other: 'button' }, [], 5], link: [{ other: 'link' }, [], 5], item: [{ other: 'menuitem' }, [], 5],
    behindLabel: [{ other: 'checkbox' }, [], 5], inBox: [{ other: 'button' }, [], 5], handedOn: [true, ['who'], 2],
    built: [true, ['built'], 0], frame: [true, ['crew'], 0], mute: [true, ['mute'], 0], elsewhere: [false, [], 5],
  })
})

test('a click over DevTools whose point is outside the part of the page that shows is not sent, and an element that the page scrolled into view to find says so', async () => {
  const { says, window, session, input } = fieldPage()
  const at = { x: 60, y: 22 }
  const skip = { selector: '#skip' }

  // No scroll reaches the element: the page was asked to bring it into view and still has nothing at its middle.
  says.found = { scrolled: true }
  says.under = { away: true, name: 'a "Skip to the timetable"' }
  const parked = { point: at, reason: 'out_of_view', offscreen: true, scrolledIntoView: false }
  const click = await session.intent(agent, { verb: 'click', window, target: skip, strategy: 'cdp' })
  assert.deepEqual([click.ok, click.error?.code, click.error?.retryable, click.sent, click.error?.detail, click.triedBackends, input()], [false, 'bad_point', false, false, parked, ['cdp'], []])
  // The element is said by its kind alone: nothing was clicked, and what a page parks out of view is often text
  // it keeps for a reader of its own. Its label is not quoted, and a tag that is no word of this tool's is the element.
  assert.equal(click.error?.message, 'the middle of the link is outside the part of the page that shows and stayed there when the page was asked to scroll it into view, so a click there would not reach it; nothing was clicked. A page parks what a person is not meant to see that way. Read the page to tell, and where part of it shows, click that part at a point')
  says.under = { away: true, name: 'div "Skip to the timetable"' }
  assert.equal((await session.intent(agent, { verb: 'click', window, target: skip, strategy: 'cdp' })).error?.message, 'the middle of the element is outside the part of the page that shows and stayed there when the page was asked to scroll it into view, so a click there would not reach it; nothing was clicked. A page parks what a person is not meant to see that way. Read the page to tell, and where part of it shows, click that part at a point')
  says.under = { away: true, name: 'a "Skip to the timetable"' }
  const set = await session.intent(agent, { verb: 'set_field', window, target: skip, text: 'Bo Reed', submit: true })
  assert.deepEqual([set.ok, set.error?.code, set.error?.retryable, set.sent, set.error?.detail, input()], [false, 'bad_point', false, false, parked, []])

  // A bare point outside it, for an act that clicks there and for one that would click there to type or to press keys.
  says.found = {}
  says.under = { away: true }
  const outside = ['bad_point', false, false, { reason: 'out_of_view' }, 'that point is outside the part of the page that shows, so a click there would not reach anything the page shows; nothing was clicked. Aim at a point inside the page', []]
  const target = { point: at }
  for (const act of [() => session.act(agent, { act: 'click', window, target }), () => session.act(agent, { act: 'type', window, target, text: 'ok' }), () => session.act(agent, { act: 'keys', window, target, keys: ['escape'] })]) {
    const refused = await act().then(() => undefined, (thrown: unknown) => thrown as ScreenRefusal)
    assert.deepEqual([refused?.code, refused?.retryable, refused?.sent, refused?.detail, refused?.message, input()], outside)
  }

  // An element that came into view when the page was asked is clicked there, and the answer says that it was out of view.
  says.found = { scrolled: true }
  says.under = { name: 'button "Book"' }
  const brought = await session.intent(agent, { verb: 'click', window, target: { selector: '#book' }, strategy: 'cdp' })
  assert.deepEqual([brought.ok, brought.sent, brought.detail?.point, brought.detail?.offscreen, brought.detail?.scrolledIntoView, input()], [true, true, at, true, true, ['mouseMoved', 'mousePressed', 'mouseReleased']])
  const filled = await session.intent(agent, { verb: 'set_field', window, target: { selector: '#name' }, text: 'Bo Reed', strategy: 'cdp' })
  assert.deepEqual([filled.ok, filled.sent, filled.detail?.offscreen, filled.detail?.scrolledIntoView, input()], [true, true, true, true, ['mouseMoved', 'mousePressed', 'mouseReleased', 'insert Bo Reed']])
  // One that was in view says nothing of it.
  says.found = {}
  const near = await session.intent(agent, { verb: 'click', window, target: { selector: '#book' }, strategy: 'cdp' })
  assert.deepEqual([near.ok, near.detail?.offscreen, near.detail?.scrolledIntoView, input()], [true, undefined, undefined, ['mouseMoved', 'mousePressed', 'mouseReleased']])
})

test('a search of a page brings the middle of an element into view at once and says that it scrolled, and a look says when a point is outside the part of the page that shows', async () => {
  // A page of 800 by 600 that shows its content from `top` down. Each element is 200 wide, and scrolls itself to the
  // middle of the page as far as the page goes, which moves it up and down and never sideways.
  const view = { top: 0 }
  const asked: string[] = []
  const box = (id: string, top: number, height: number, left = 10) => Object.assign(field({ id }), {
    getBoundingClientRect() { const y = top - view.top; return { left, top: y, right: left + 200, bottom: y + height, width: 200, height } },
    scrollIntoView(how?: unknown) { asked.push(JSON.stringify(how)); view.top = Math.max(0, Math.min(2400, top + height / 2 - 300)) },
  })
  const boxes: Record<string, ReturnType<typeof box>> = { near: box('near', 20, 40), cut: box('cut', 590, 100), far: box('far', 2000, 40), parked: box('parked', 20, 40, -9999) }
  const root = field({})
  const world = {
    ...formWorld([]),
    document: {
      querySelectorAll: () => Object.values(boxes), querySelector: (selector: string) => boxes[selector.slice(1)] ?? null,
      // The page's own hit test: nothing outside the viewport, and nothing on its scroll bar, the last 15 pixels across.
      elementFromPoint: (x: number, y: number) => x < 0 || y < 0 || x >= 785 || y >= 600 ? null
        : Object.values(boxes).find(b => { const r = b.getBoundingClientRect(); return x >= r.left && x < r.right && y >= r.top && y < r.bottom }) ?? root,
    },
  }
  const page = formPage([], world)
  // Where a search found an element, whether it says that it scrolled, how far the page then is, what the element
  // was asked, and what a look there says.
  const sought = async (id: string) => {
    view.top = 0
    asked.length = 0
    const at = (await page.locate({ selector: `#${id}` }, { look: true }))!
    return [at.x, at.y, at.scrolled ?? false, view.top, [...asked], at.under?.away ?? false, at.under?.name]
  }
  const instant = '{"block":"center","inline":"center","behavior":"instant"}'
  assert.deepEqual({ near: await sought('near'), cut: await sought('cut'), far: await sought('far'), parked: await sought('parked') }, {
    // In view: nothing is scrolled.
    near: [110, 40, false, 0, [], false, 'input'],
    // The edge of the page cuts the element and its middle is below the edge. The middle is where a press goes, so
    // the element is scrolled as one that is wholly out of view is: at once, whatever the page's own way of scrolling.
    cut: [110, 300, true, 340, [instant], false, 'input'],
    far: [110, 300, true, 1720, [instant], false, 'input'],
    // No scroll reaches it. The page was asked, and the look says that nothing is there.
    parked: [-9899, 40, true, 0, [instant], true, 'input'],
  })
  // A bare point: outside the page on either side, on the page's scroll bar, and on the page.
  const said = async (x: number, y: number) => Object.keys(await page.under({ x, y }))
  assert.deepEqual([await said(-5, 10), await said(10, 600), await said(790, 10), await said(400, 300)], [['away'], ['away'], [], []])
})

test('a real page: an element whose middle is out of view is brought into view at once and clicked there, and one that no scroll reaches is not clicked', needsChrome, async () => {
  const chrome = await headlessChrome()
  try {
    const box = (left: string, top: string, height = 40) => `position: absolute; left: ${left}; top: ${top}; width: 200px; height: ${height}px`
    const page = await chrome.open(`<!doctype html><title>Ferry timetable</title><body style="margin: 0; height: 3000px">
      <button id="near" style="${box('20px', '20px')}">Near</button>
      <button id="cut" style="${box('20px', 'calc(100vh - 10px)', 100)}">Cut</button>
      <button id="far" style="${box('20px', '2000px')}">Far</button>
      <a id="skip" href="#timetable" style="${box('-9999px', '20px')}">Skip to the timetable</a>
      <script>
        const got = []
        window.__got = () => got.splice(0)
        for (const kind of ['mousedown', 'click']) document.addEventListener(kind, event => got.push(kind + ' ' + (event.target.id || String(event.target.nodeName).toLowerCase())), true)
      </script>`)
    const registry = new CapabilityRegistry()
    const window = registry.attachCdp(page)
    const session = new DesktopSession({ registry })
    // What a click on an element by its selector came to, from the top of the page: the answer, what it says of an
    // element that was out of view, every press and click the page heard and on what, and whether the page scrolled.
    const clicked = async (selector: string, glides = false) => {
      await page.evaluate(`(() => { document.documentElement.style.scrollBehavior = '${glides ? 'smooth' : 'auto'}'; scrollTo({ top: 0, left: 0, behavior: 'instant' }); window.__got(); return true })()`)
      const result = await session.intent(agent, { verb: 'click', window, target: { selector }, strategy: 'cdp' })
      const said = result.error?.detail ?? result.detail
      const heard = await page.evaluate<string[]>('window.__got()')
      return [result.ok, result.error?.detail?.reason ?? null, result.sent, said?.offscreen ?? false, said?.scrolledIntoView ?? null, heard, await page.evaluate<boolean>('scrollY > 0')]
    }
    const parked = await session.intent(agent, { verb: 'click', window, target: { selector: '#skip' }, strategy: 'cdp' })
    assert.deepEqual({ near: await clicked('#near'), cut: await clicked('#cut'), far: await clicked('#far'), gliding: await clicked('#far', true), parked: await clicked('#skip') }, {
      near: [true, null, true, false, null, ['mousedown near', 'click near'], false],
      // The bottom edge of the page cuts the button, and its middle is below the edge: it is scrolled up first.
      cut: [true, null, true, true, true, ['mousedown cut', 'click cut'], true],
      far: [true, null, true, true, true, ['mousedown far', 'click far'], true],
      // A page that glides when it scrolls is scrolled at once all the same: the press goes where the button is.
      gliding: [true, null, true, true, true, ['mousedown far', 'click far'], true],
      // A link parked to the left of the page: no scroll reaches it, and no press is sent to where nothing is.
      parked: [false, 'out_of_view', false, true, false, [], false],
    })
    assert.deepEqual([parked.error?.code, parked.error?.retryable], ['bad_point', false])
    assert.match(parked.error!.message, /^the middle of the link is outside the part of the page that shows and stayed there when the page was asked to scroll it into view, so a click there would not reach it; nothing was clicked\. /)
  } finally { await chrome.stop() }
})

test('a real page: text goes into the field that was named or nowhere: set_field, and text or keys aimed at a point, do not click a password box that lies over the field or under the point', needsChrome, async () => {
  const chrome = await headlessChrome()
  try {
    const box = (left: number, top: number, height = 30, width = 200) => `position: absolute; left: ${left}px; top: ${top}px; width: ${width}px; height: ${height}px; margin: 0; box-sizing: border-box`
    const page = await chrome.open(`<!doctype html><title>Ferry booking</title><body style="margin: 0">
      <input id="who" aria-label="Passenger" style="${box(20, 20)}">
      <div id="crew" role="dialog" aria-label="Crew sign-in" style="${box(0, 0, 100, 400)}; background: white">
        <input id="pass" type="password" aria-label="Passphrase" style="${box(20, 20)}">
      </div>
      <input id="port" aria-label="Port" style="${box(20, 220)}">
      <a id="banner" href="#island" style="${box(0, 200, 80, 400)}; background: white">Island route</a>
      <form id="manifest"><input id="deck" aria-label="Deck" style="${box(20, 320)}"></form>
      <script>
        let sent = 0
        document.getElementById('manifest').addEventListener('submit', event => { event.preventDefault(); sent += 1 })
        document.getElementById('banner').addEventListener('click', event => event.preventDefault())
        window.__holds = () => [...['who', 'pass', 'port', 'deck'].map(id => document.getElementById(id).value), sent, location.hash]
      </script>`)
    const registry = new CapabilityRegistry()
    const window = registry.attachCdp(page)
    const session = new DesktopSession({ registry })
    // What the four fields hold, how often the form was sent, and whether the link was followed.
    const holds = () => page.evaluate<unknown[]>('window.__holds()')
    const untouched = ['', '', '', '', 0, '']
    const set = async (target: { selector: string } | { name: string } | { point: { x: number; y: number } }, how: object = {}) => {
      const result = await session.intent(agent, { verb: 'set_field', window, target, text: 'Bo Reed', ...how })
      return [result.ok, result.error?.detail?.reason ?? null, result.error?.detail?.cover ?? null, result.sent, await holds()]
    }
    // The passenger field lies under the password box of the dialog: a click at its middle would go to the box, and
    // the text after it. By its selector or its label, with a strategy or none, with a submit or none, nothing is sent.
    for (const target of [{ selector: '#who' }, { name: 'Passenger' }]) for (const how of [{}, { strategy: 'cdp' }, { submit: true }]) {
      assert.deepEqual(await set(target, how), [false, 'secure_field', null, false, untouched], JSON.stringify([target, how]))
    }
    assert.match((await session.intent(agent, { verb: 'set_field', window, target: { selector: '#who' }, text: 'Bo Reed' })).error!.message, /^a password field is over the middle of input "Passenger", so a click there would go to it; nothing was clicked\. /)
    // The port field lies under a link: the link is named, and neither followed nor typed over.
    assert.deepEqual(await set({ selector: '#port' }, { submit: true }), [false, 'covered', { role: 'a', label: 'Island route' }, false, untouched])
    // A point on the password box: no click and no text, by set_field or by an act that types or presses keys there.
    const on = async (selector: string) => { const found = (await page.locate({ selector }))!; return { point: { x: found.x, y: found.y } } }
    const blind = await on('#pass')
    assert.deepEqual(await set(blind, { submit: true }), [false, 'secure_field', null, false, untouched])
    for (const act of [() => session.act(agent, { act: 'type', window, target: blind, text: 'Bo Reed' }), () => session.act(agent, { act: 'type', window, target: blind, text: 'Bo Reed', confirm: true }), () => session.act(agent, { act: 'keys', window, target: blind, keys: ['a', 'return'] })]) {
      const refused = await act().then(() => undefined, (thrown: unknown) => thrown as ScreenRefusal)
      assert.deepEqual([refused?.code, refused?.retryable, refused?.sent, refused?.detail, await holds()], ['bad_point', false, false, { reason: 'secure_field' }, untouched])
    }
    // Named itself, the password box takes its click and its text.
    assert.deepEqual(await set({ selector: '#pass' }), [true, null, null, true, ['', 'Bo Reed', '', '', 0, '']])
    // A field with nothing over it takes the text, and the Return of a submit.
    assert.deepEqual(await set({ name: 'Deck' }, { submit: true }), [true, null, null, true, ['', 'Bo Reed', '', 'Bo Reed', 1, '']])
  } finally { await chrome.stop() }
})

test('a real page: set_field types only into a field that took the keyboard when it was clicked: not into the field that had it while a disabled one was clicked, and not where the page keeps the keyboard', needsChrome, async () => {
  const chrome = await headlessChrome()
  try {
    const box = (top: number, height = 30) => `position: absolute; left: 20px; top: ${top}px; width: 200px; height: ${height}px; margin: 0; box-sizing: border-box`
    const inFrame = (top: number) => `position: absolute; left: 0; top: ${top}px; width: 180px; height: 30px; margin: 0; box-sizing: border-box`
    const page = await chrome.open(`<!doctype html><title>Ferry booking</title><body style="margin: 0">
      <input id="who" aria-label="Passenger" value="Ada Lark" style="${box(20)}">
      <input id="port" aria-label="Port" disabled style="${box(70)}">
      <input id="cabin" aria-label="Cabin" style="${box(120)}">
      <div id="deck" aria-label="Deck" style="${box(170)}"><input id="plank" style="width: 100%; height: 100%; margin: 0; box-sizing: border-box; pointer-events: none"></div>
      <iframe id="crew" title="Crew" style="${box(220, 80)}; border: 0" srcdoc="<body style='margin: 0'><input id='mate' style='${inFrame(0)}'><input id='cook' disabled style='${inFrame(40)}'></body>"></iframe>
      <div id="hold" style="${box(310, 80)}"></div>
      <script>
        // The cabin field keeps the keyboard where it is, and the deck field is given it a moment after its click.
        document.getElementById('cabin').addEventListener('mousedown', event => event.preventDefault())
        document.getElementById('deck').addEventListener('click', () => setTimeout(() => document.getElementById('plank').focus(), 120))
        // Two fields in an open shadow root. The sail field keeps the keyboard where it is, as the cabin field does.
        const shadow = document.getElementById('hold').attachShadow({ mode: 'open' })
        shadow.innerHTML = "<input id='rope' style='${inFrame(0)}'><input id='sail' style='${inFrame(40)}'>"
        shadow.getElementById('sail').addEventListener('mousedown', event => event.preventDefault())
        const inside = id => document.getElementById('crew').contentDocument.getElementById(id)
        window.__holds = () => [...['who', 'port', 'cabin', 'plank'].map(id => document.getElementById(id).value), inside('mate').value, inside('cook').value, shadow.getElementById('rope').value, shadow.getElementById('sail').value]
        window.__keyboard = id => { (document.getElementById(id) || inside(id) || shadow.getElementById(id)).focus(); return true }
      </script>`)
    const registry = new CapabilityRegistry()
    const window = registry.attachCdp(page)
    const session = new DesktopSession({ registry })
    // What the eight fields hold: the passenger, the port, the cabin, the deck, the mate and the cook in the frame,
    // and the rope and the sail in the shadow root.
    const holds = () => page.evaluate<string[]>('window.__holds()')
    const set = async (target: { selector: string } | { name: string } | { point: { x: number; y: number } }, how: object = {}) => {
      const result = await session.intent(agent, { verb: 'set_field', window, target, text: 'Bo Reed', strategy: 'cdp', ...how })
      return [result.ok, result.error?.detail?.reason ?? null, result.sent, await holds()]
    }
    const asWas = ['Ada Lark', '', '', '', '', '', '', '']
    // The keyboard is given to one field, and the text is sent to another that does not take it when it is clicked.
    const kept = async (has: string, target: Parameters<typeof set>[0], how: object = {}) => { await page.evaluate(`window.__keyboard("${has}")`); return set(target, how) }
    const no = [false, 'focus_elsewhere', true, asWas]
    assert.deepEqual({
      // The passenger field has the keyboard, and the port field is disabled. The text is typed nowhere, by the
      // field's selector or its label, with a Return to follow or without, and every field reads as it did.
      disabled: await kept('who', { selector: '#port' }),
      disabledByLabel: await kept('who', { name: 'Port' }),
      disabledThenReturn: await kept('who', { selector: '#port' }, { submit: true }),
      // A field whose page keeps the keyboard where it is: with the passenger field, whose text would be replaced.
      keptWhereItWas: await kept('who', { selector: '#cabin' }),
      // In a frame of the page: the mate's field has the keyboard, and a point on the cook's, which is disabled.
      inFrame: await kept('mate', { point: { x: 110, y: 275 } }),
      // In an open shadow root: the rope field has the keyboard, and a point on the sail field, which leaves it there.
      inShadowRoot: await kept('rope', { point: { x: 110, y: 365 } }),
    }, { disabled: no, disabledByLabel: no, disabledThenReturn: no, keptWhereItWas: no, inFrame: no, inShadowRoot: no })
    await page.evaluate('window.__keyboard("who")')
    const refused = (await session.intent(agent, { verb: 'set_field', window, target: { selector: '#port' }, text: 'Bo Reed', strategy: 'cdp' })).error!
    assert.deepEqual([refused.code, refused.retryable, refused.detail], ['no_effect', false, { point: { x: 120, y: 85 }, reason: 'focus_elsewhere', focusClick: true, pressesSent: 1, releasesSent: 1 }])
    assert.match(refused.message, /^the click on the input went out and it did not take the keyboard, so nothing was selected and nothing was typed: /)
    // The fields that take the keyboard take the text: one in the frame and one in the shadow root at a point, one
    // that is given the keyboard a moment after its click, and the passenger field, whose text is replaced.
    assert.deepEqual(await set({ point: { x: 110, y: 235 } }), [true, null, true, ['Ada Lark', '', '', '', 'Bo Reed', '', '', '']])
    assert.deepEqual(await set({ point: { x: 110, y: 325 } }), [true, null, true, ['Ada Lark', '', '', '', 'Bo Reed', '', 'Bo Reed', '']])
    assert.deepEqual(await set({ selector: '#deck' }), [true, null, true, ['Ada Lark', '', '', 'Bo Reed', 'Bo Reed', '', 'Bo Reed', '']])
    assert.deepEqual(await set({ name: 'Passenger' }), [true, null, true, ['Bo Reed', '', '', 'Bo Reed', 'Bo Reed', '', 'Bo Reed', '']])
  } finally { await chrome.stop() }
})

test('a real page: set_field presses only what text can go into: words that only a button, a select or a checkbox has find no field and nothing is sent, a selector that names such a control is not pressed, a point on a button gets its click and no text and no Return, and a field behind a second label, an editing host and a box around a field are filled as before', needsChrome, async () => {
  const chrome = await headlessChrome()
  try {
    const box = (top: number, left = 20) => `position: absolute; left: ${left}px; top: ${top}px; width: 200px; height: 30px; margin: 0; box-sizing: border-box`
    const fills = 'display: block; width: 100%; height: 100%; margin: 0; box-sizing: border-box'
    const page = await chrome.open(`<!doctype html><title>Ferry booking</title><body style="margin: 0">
      <button id="go" type="button" style="${box(20)}">Search</button>
      <input id="who" placeholder="Passenger" style="${box(70)}">
      <label for="port" style="${box(120)}">Port</label>
      <input id="port" style="${box(170)}">
      <label id="call" for="port" style="${box(220)}">Harbour of call</label>
      <div id="log" contenteditable="plaintext-only" style="${box(270)}">Deck notes</div>
      <div id="bar" style="${box(320)}"><input id="find" style="${fills}"></div>
      <div id="tools" style="${box(370)}"><button id="menu" type="button" style="${fills}">Menu</button></div>
      <select id="route" aria-label="Route" style="${box(20, 260)}"><option>All routes</option><option>Express</option></select>
      <input id="trip" type="checkbox" style="position: absolute; left: 260px; top: 70px; width: 20px; height: 20px; margin: 0">
      <label id="back" for="trip" style="position: absolute; left: 290px; top: 70px; width: 170px; height: 20px">Return trip</label>
      <script>
        const heard = []
        const said = event => event.target.id || event.target.tagName.toLowerCase()
        const by = id => document.getElementById(id)
        document.addEventListener('click', event => heard.push('click ' + said(event)))
        document.addEventListener('keydown', event => heard.push('key ' + event.key + ' ' + said(event)))
        window.__state = () => [heard.splice(0).join(', '), by('who').value, by('port').value, by('find').value, by('log').innerText.trim(), by('trip').checked, by('route').value,
          document.activeElement.id || document.activeElement.tagName.toLowerCase()]
        // The page as it was loaded: nothing typed, nothing ticked or chosen, and the keyboard nowhere.
        window.__fresh = () => {
          for (const id of ['who', 'port', 'find']) by(id).value = ''
          by('log').textContent = 'Deck notes'
          by('trip').checked = false
          by('route').selectedIndex = 0
          if (document.activeElement !== document.body) document.activeElement.blur()
          heard.length = 0
          return true
        }
      </script>`)
    const registry = new CapabilityRegistry()
    const window = registry.attachCdp(page)
    const session = new DesktopSession({ registry })
    // One set_field on the page as it was loaded. After the answer (whether it is ok, the refusal's code and
    // reason, whether anything was sent): the clicks and keys the page heard, each with the element that heard it;
    // what the passenger field, the port field and the field in the box hold; the text of the editing host; whether
    // the box is ticked; what the select has chosen; and what has the keyboard.
    const set = async (target: { selector: string } | { name: string } | { point: { x: number; y: number } }, how: object = {}) => {
      await page.evaluate('window.__fresh()')
      const result = await session.intent(agent, { verb: 'set_field', window, target, text: 'Bo Reed', strategy: 'cdp', ...how })
      return [result.ok, result.error?.code ?? null, result.error?.detail?.reason ?? null, result.sent, ...await page.evaluate<unknown[]>('window.__state()')]
    }
    const asWas = ['', '', '', 'Deck notes', false, 'All routes']
    const none = [false, 'not_found', 'target_not_found', false, '', ...asWas, 'body'], control = [false, 'unavailable', 'unsupported_action', false, '', ...asWas, 'body']
    assert.deepEqual({
      // Only a button says Search. By those words no field is found: the button is not pressed, and no text and no
      // Return go anywhere. The same for the words of a select and of a checkbox.
      words: await set({ name: 'Search' }),
      wordsThenReturn: await set({ name: 'Search' }, { submit: true }),
      wordsOfSelect: await set({ name: 'Route' }),
      wordsOfCheckbox: await set({ name: 'Return trip' }, { submit: true }),
      // A selector that names the button, or the select: not pressed either.
      selector: await set({ selector: '#go' }),
      selectorThenReturn: await set({ selector: '#go' }, { submit: true }),
      selectorOfSelect: await set({ selector: '#route' }),
      // A point on the button is pressed as it was aimed, and so is a box that a selector names, whose middle is on
      // a button. The button heard the click and has the keyboard: no text follows, and no Return that would press
      // it again.
      point: await set({ point: { x: 120, y: 35 } }, { submit: true }),
      boxAroundButton: await set({ selector: '#tools' }, { submit: true }),
      // What text can go into is filled as before: a field by its placeholder, with the Return of a submit; a
      // field by the words of its second label, which is pressed for it; an editing host that the role of a text
      // field does not name, by the text it shows; and a box around a field, by a selector.
      field: await set({ name: 'Passenger' }, { submit: true }),
      secondLabel: await set({ name: 'Harbour of call' }),
      editingHost: await set({ name: 'Deck notes' }),
      boxAroundField: await set({ selector: '#bar' }),
    }, {
      words: none, wordsThenReturn: none, wordsOfSelect: none, wordsOfCheckbox: none, selector: control, selectorThenReturn: control, selectorOfSelect: control,
      point: [false, 'unavailable', 'delivery_unknown', true, 'click go', ...asWas, 'go'],
      boxAroundButton: [false, 'unavailable', 'delivery_unknown', true, 'click menu', ...asWas, 'menu'],
      field: [true, null, null, true, 'click who, key Enter who', 'Bo Reed', '', '', 'Deck notes', false, 'All routes', 'who'],
      secondLabel: [true, null, null, true, 'click call, click port', '', 'Bo Reed', '', 'Deck notes', false, 'All routes', 'port'],
      editingHost: [true, null, null, true, 'click log', '', '', '', 'Bo Reed', false, 'All routes', 'log'],
      boxAroundField: [true, null, null, true, 'click find', '', '', 'Bo Reed', 'Deck notes', false, 'All routes', 'find'],
    })
    // The sentences say what has the words, or what the selector names, by its kind alone, and the intent that fits it.
    const told = async (target: { selector: string } | { name: string }) => (await session.intent(agent, { verb: 'set_field', window, target, text: 'Bo Reed', strategy: 'cdp' })).error?.message
    assert.deepEqual([await told({ name: 'Search' }), await told({ selector: '#route' })], [
      `"Search" was not found: no field that takes text has those words. a button has them, and a set_field does not press it: nothing was clicked and nothing was typed. To press it, send an intent click. ${FIELD_BY_SELECTOR}`,
      'the element is a select, which takes no text, so a set_field does not press it: nothing was clicked and nothing was typed. To pick one of its options, send an intent choose',
    ])
  } finally { await chrome.stop() }
})

test('a real page: a set_field that finds no field quotes nothing of what it found, and one whose click went says what it clicked by its kind alone; the way on holds where a label leads to no field: a field that another element names, and a field the page built with a label element of its own, are not found by words and are filled by a selector', needsChrome, async () => {
  const chrome = await headlessChrome()
  try {
    const box = (top: number) => `position: absolute; left: 20px; top: ${top}px; width: 200px; height: 30px; margin: 0; box-sizing: border-box`
    const page = await chrome.open(`<!doctype html><title>Ferry booking</title><body style="margin: 0">
      <a id="fares" href="#fares" aria-label="Fares for the island route" style="${box(20)}">Fares</a>
      <select id="deck" aria-label="Deck for the night crossing" style="${box(70)}"><option>Upper</option><option>Lower</option></select>
      <span id="crew-words" style="${box(120)}">Crew list</span>
      <input id="crew" aria-labelledby="crew-words" style="${box(170)}">
      <label id="berth-words" for="berth" style="${box(220)}">Berth</label>
      <ferry-berth id="berth" style="${box(270)}; display: block"></ferry-berth>
      <input id="cabin" aria-label="Cabin for the night crossing" disabled style="${box(320)}">
      <p id="gate" style="${box(370)}">Gate 4 closes at 09:25</p>
      <div id="tools" aria-label="Tools for the island route" style="${box(420)}"><button id="menu" type="button" style="display: block; width: 100%; height: 100%; margin: 0; box-sizing: border-box">Menu</button></div>
      <script>
        // A field the page built: a form control of its own, with its input in a shadow root, and a label element.
        customElements.define('ferry-berth', class extends HTMLElement {
          static formAssociated = true
          constructor() {
            super()
            this.attachInternals()
            this.attachShadow({ mode: 'open', delegatesFocus: true }).innerHTML = '<input style="display: block; width: 100%; height: 100%; margin: 0; box-sizing: border-box">'
          }
        })
        const heard = []
        const by = id => document.getElementById(id)
        const berth = () => by('berth').shadowRoot.querySelector('input')
        document.addEventListener('click', event => heard.push('click ' + (event.target.id || event.target.tagName.toLowerCase())))
        // The clicks the page heard, what the two fields hold, what the select has chosen, and whether the label
        // element has the built field for its control.
        window.__state = () => [heard.splice(0).join(', '), by('crew').value, berth().value, by('deck').value, by('berth-words').control === by('berth')]
        window.__fresh = () => {
          by('crew').value = ''
          berth().value = ''
          by('deck').selectedIndex = 0
          berth().blur()
          if (document.activeElement !== document.body) document.activeElement.blur()
          heard.length = 0
          return true
        }
      </script>`)
    const registry = new CapabilityRegistry()
    const window = registry.attachCdp(page)
    const session = new DesktopSession({ registry })
    // One set_field on the page as it was loaded: whether it is ok, the refusal's code, whether anything was
    // sent, the refusal's sentence, and then what the page says of itself.
    const set = async (target: { selector: string } | { name: string }) => {
      await page.evaluate('window.__fresh()')
      const result = await session.intent(agent, { verb: 'set_field', window, target, text: 'Bo Reed', strategy: 'cdp' })
      return [result.ok, result.error?.code ?? null, result.sent, result.error?.message ?? null, ...await page.evaluate<unknown[]>('window.__state()')]
    }
    const asWas = ['', '', '', 'Upper', true]
    const noField = (words: string, has: string, way = '') => [false, 'not_found', false,
      `"${words}" was not found: no field that takes text has those words. ${has} has them, and a set_field does not press it: nothing was clicked and nothing was typed. ${way}${FIELD_BY_SELECTOR}`, ...asWas]
    const control = (kind: string, way: string) => [false, 'unavailable', false, `the element is ${kind}, which takes no text, so a set_field does not press it: nothing was clicked and nothing was typed. ${way}`, ...asWas]
    assert.deepEqual({
      // Nothing is sent for these answers, so they quote nothing of the page. The link's label says more than
      // the word that found it, and a part of the select's label found the select: each is said by its kind
      // alone. So is what a selector names, where the caller gave no words that a label could be part of.
      wordsOnALink: await set({ name: 'Fares' }),
      partOfALabel: await set({ name: 'Deck for' }),
      selectorOfALink: await set({ selector: '#fares' }),
      selectorOfASelect: await set({ selector: '#deck' }),
      // A field that another element names, by aria-labelledby: the words are on that element, which is no field.
      // A field the page built: the words are on its label element, which is not pressed, since the page script
      // cannot tell that its control takes text. A selector fills each, as the sentence says.
      namedByAnother: await set({ name: 'Crew list' }),
      namedByAnotherBySelector: await set({ selector: '#crew' }),
      builtByItsLabel: await set({ name: 'Berth' }),
      builtBySelector: await set({ selector: '#berth' }),
    }, {
      wordsOnALink: noField('Fares', 'a link', 'To press it, send an intent click. '),
      partOfALabel: noField('Deck for', 'a select', 'To pick one of its options, send an intent choose. '),
      selectorOfALink: control('a link', 'To press it, send an intent click'),
      selectorOfASelect: control('a select', 'To pick one of its options, send an intent choose'),
      namedByAnother: noField('Crew list', 'another element'),
      namedByAnotherBySelector: [true, null, true, null, 'click crew', 'Bo Reed', '', 'Upper', true],
      builtByItsLabel: noField('Berth', 'another element'),
      builtBySelector: [true, null, true, null, 'click berth', '', 'Bo Reed', 'Upper', true],
    })
    // A click that went, and what the page then said of the keyboard: the element that was clicked is said by its
    // kind alone as well. A field that is disabled, a paragraph and a box around a button, each by a selector:
    // the answer has nothing of the field's label, of the paragraph's text or of the box's label.
    const went = async (selector: string) => (await set({ selector })).slice(0, 4)
    const noKeyboard = 'it did not take the keyboard, so nothing was selected and nothing was typed: the text would have gone to whatever has the keyboard. A field that is disabled takes none, and a page can keep the keyboard where it is. Read the page before sending anything else'
    assert.deepEqual({ disabledField: await went('#cabin'), plainText: await went('#gate'), boxAroundButton: await went('#tools') }, {
      disabledField: [false, 'no_effect', true, `the click on the input went out and ${noKeyboard}`],
      plainText: [false, 'no_effect', true, `the click on the element went out and ${noKeyboard}`],
      boxAroundButton: [false, 'unavailable', true, 'the click on the element went out and the keyboard is on a button after it, which takes no text, so nothing was selected, nothing was typed and no Return was sent. What the click did there is not known: read the page before sending anything else'],
    })
  } finally { await chrome.stop() }
})

test('a label that lies over its own field is no cover of it for a look: the label itself or plain content of it, and not a link in the label, the label of another field or anything else', async () => {
  // One field, and what the page has on top of its middle.
  type El = Record<string, any>
  const port = field({ id: 'port', 'aria-label': 'Port' }) as El
  const deck = field({ id: 'deck' }) as El
  const part = (tagName: string, innerText: string, more: El = {}): El => ({
    tagName, innerText, parentElement: null, getAttribute: () => null, matches: () => false,
    contains(other: unknown) { return other === this },
    closest(selector: string) { for (let e: El | null = this as El; e; e = e.parentElement) if (e.tagName === selector.toUpperCase()) return e; return null },
    ...more,
  })
  const label = part('LABEL', 'Port of call', { control: port })
  const words = part('SPAN', 'Port of call', { parentElement: label })
  const mark = part('EM', 'call', { parentElement: words })
  // What takes a press itself: a link in the label, and what is in the link.
  const link = part('A', 'Harbour rules', { parentElement: label, matches: (selector: string) => selector.split(',').includes('a[href]') })
  const inLink = part('B', 'rules', { parentElement: link })
  const stray = part('LABEL', 'Deck', { control: deck })
  const notice = part('DIV', 'Notice')
  let top: El = label
  const world = { ...formWorld([port as never]), document: { querySelectorAll: () => [port], querySelector: () => port, elementFromPoint: () => top } }
  const page = formPage([], world)
  // What the look says comes out of the page's own world: the cover is copied into this one to be compared.
  const under = async (on: El) => { top = on; const at = (await page.locate({ selector: '#port' }, { look: true }))!; const cover = at.under?.cover; return [at.under?.covered ?? false, cover ? { role: cover.role, label: cover.label } : null] }
  assert.deepEqual({
    itself: await under(port), label: await under(label), words: await under(words), mark: await under(mark),
    link: await under(link), inLink: await under(inLink), stray: await under(stray), notice: await under(notice),
  }, {
    itself: [false, null], label: [false, null], words: [false, null], mark: [false, null],
    link: [true, { role: 'a', label: 'Harbour rules' }], inLink: [true, { role: 'b', label: 'rules' }],
    stray: [true, { role: 'label', label: 'Deck' }], notice: [true, { role: 'div', label: 'Notice' }],
  })
  // A label that says nothing of what it contains (no way to ask what takes a press in it) is a cover, as before.
  const mute = part('SPAN', 'Port of call', { parentElement: label, matches: undefined })
  assert.deepEqual(await under(mute), [true, { role: 'span', label: 'Port of call' }])
})

test('a real page: a label drawn over its own field is no cover of it: a click goes on to the field, and set_field gives it the keyboard and the text, while a link in the label and the label of another field are covers and nothing is sent', needsChrome, async () => {
  const chrome = await headlessChrome()
  try {
    const box = (top: number) => `position: absolute; left: 20px; top: ${top}px; width: 200px; height: 30px; margin: 0; box-sizing: border-box`
    const fills = 'display: block; width: 100%; height: 100%'
    const page = await chrome.open(`<!doctype html><title>Ferry booking</title><body style="margin: 0">
      <input id="port" style="${box(20)}"><label for="port" style="${box(20)}"><span style="${fills}">Port of call</span></label>
      <input id="deck" style="${box(70)}"><label for="deck" style="${box(70)}"><a id="rules" href="#rules" style="${fills}">Deck rules</a></label>
      <input id="cabin" style="${box(120)}"><label for="port" style="${box(120)}">Port again</label>
      <input id="berth" type="checkbox" style="${box(170)}"><label for="berth" style="${box(170)}">Berth</label>
      <script>
        const clicks = []
        for (const id of ['port', 'deck', 'cabin', 'berth', 'rules']) document.getElementById(id).addEventListener('click', () => clicks.push(id))
        document.getElementById('rules').addEventListener('click', event => event.preventDefault())
        window.__state = () => [clicks.splice(0), ...['port', 'deck', 'cabin'].map(id => document.getElementById(id).value), document.getElementById('berth').checked, location.hash]
        window.__keyboard = () => document.activeElement.id
      </script>`)
    const registry = new CapabilityRegistry()
    const window = registry.attachCdp(page)
    const session = new DesktopSession({ registry })
    // Which elements heard a click, what the three fields hold, whether the box is ticked, and whether the link was followed.
    const state = () => page.evaluate<unknown[]>('window.__state()')
    const keyboard = () => page.evaluate<string>('window.__keyboard()')
    const said = async (result: Awaited<ReturnType<typeof session.intent>>) => [result.ok, result.error?.detail?.reason ?? null, result.error?.detail?.cover ?? null, result.sent, await state()]
    const click = async (selector: string) => said(await session.intent(agent, { verb: 'click', window, target: { selector }, strategy: 'cdp' }))
    const set = async (selector: string, how: object = {}) => said(await session.intent(agent, { verb: 'set_field', window, target: { selector }, text: 'Bo Reed', ...how }))
    // The port field lies under its own label, and the middle of the field is on plain words of the label. A press
    // there goes on to the field: the click is sent, and the field hears it and has the keyboard.
    assert.deepEqual([await click('#port'), await keyboard()], [[true, null, null, true, [['port'], '', '', '', false, '']], 'port'])
    // A box under its own label, the label itself at its middle: ticked.
    assert.deepEqual(await click('#berth'), [true, null, null, true, [['berth'], '', '', '', true, '']])
    // set_field: the field has the keyboard after the click on its label, and the text is in it.
    await page.evaluate('document.activeElement.blur()')
    assert.deepEqual([await set('#port'), await keyboard()], [[true, null, null, true, [['port'], 'Bo Reed', '', '', true, '']], 'port'])
    // The deck field lies under its label too, but a link fills the label: the press would follow the link. It is a
    // cover, named, and nothing is sent, by a click or by set_field with a strategy or none.
    const link = [false, 'covered', { role: 'a', label: 'Deck rules' }, false, [[], 'Bo Reed', '', '', true, '']]
    assert.deepEqual([await click('#deck'), await set('#deck'), await set('#deck', { strategy: 'cdp', submit: true })], [link, link, link])
    // The cabin field lies under the label of the port field: a press there would go to the port field.
    assert.deepEqual(await set('#cabin'), [false, 'covered', { role: 'label', label: 'Port again' }, false, [[], 'Bo Reed', '', '', true, '']])
  } finally { await chrome.stop() }
})

test('the control an element is part of, the field it labels and what is around an element that takes no pointer events are no cover of it for a look: what takes a press itself in between is one, and so is anything else', async () => {
  type El = Record<string, any>
  // An element as the look asks about it: what it is inside, which of the look's selectors it answers to, and
  // whether it takes pointer events.
  const part = (tagName: string, innerText: string, parentElement: El | null = null, more: El = {}): El => ({
    tagName, innerText, parentElement, is: [] as string[], pointerEvents: 'auto',
    getAttribute: () => null,
    matches(selector: string) { return selector.split(',').some(one => (this as El).is.includes(one)) },
    contains(other: El | null) { for (let e = other; e; e = e.parentElement) if (e === this) return true; return false },
    getBoundingClientRect: () => ({ left: 10, top: 10, right: 210, bottom: 34, width: 200, height: 24 }),
    ...more,
  })
  const inert = { pointerEvents: 'none' }
  // A button: its text, the same text taking no pointer events, a text two levels down, a layer of its own with
  // something in it, and three things inside it that take a press themselves or say nothing of what they are.
  const save = part('BUTTON', 'Save', null, { is: ['button'] })
  const text = part('SPAN', 'Save', save), still = part('SPAN', 'Save', save, inert)
  const deepText = part('B', 'Save', part('SPAN', 'Save', save))
  const layer = part('SPAN', '', save), inLayer = part('I', '', layer)
  const rules = part('A', 'Rules', save, { is: ['a[href]'] }), inRules = part('I', 'Rules', rules)
  const stop = part('SPAN', 'Stop', save, { is: ['[tabindex]'] })
  const mute = part('SPAN', 'Mute', save, { matches: undefined })
  // A row that only a handler makes pressable, with a text, the same text taking no pointer events, and a mark.
  const row = part('DIV', 'Night ferry', null, { is: ['[onclick]'] })
  const cell = part('SPAN', 'Night ferry', row), stillCell = part('SPAN', 'Night ferry', row, inert), mark = part('SPAN', '', row)
  // A list with nothing pressable about it, and an item of it that takes no pointer events.
  const list = part('UL', 'Day ferry'), item = part('LI', 'Day ferry', list), stillItem = part('LI', 'Day ferry', list, inert)
  // A link that takes no pointer events, with its text, inside a row that a handler makes pressable.
  const fares = part('DIV', 'Fares', null, { is: ['[onclick]'] })
  const off = part('A', 'Fares', fares, { is: ['a[href]'], ...inert }), offText = part('SPAN', 'Fares', off, inert)
  // A label with its field, a label with a password field, and a label that has no field.
  const port = field({ id: 'port' }) as El, pass = field({ id: 'pass', type: 'password' }) as El
  const label = part('LABEL', 'Port of call', null, { control: port }), words = part('SPAN', 'Port of call', label)
  const passLabel = part('LABEL', 'Passphrase', null, { control: pass })
  const bare = part('LABEL', 'Deck', null, { control: null }), bareWords = part('SPAN', 'Deck', bare)
  // A button of the page's own making with a shadow root, and in the root a link at the point.
  const root: El = {}
  const shadowLink = part('A', 'Harbour rules', null, { is: ['a[href]'], getRootNode: () => root })
  root.elementFromPoint = () => shadowLink
  const host = part('DIV', 'Board', null, { is: ['[role=button]'], shadowRoot: root }), slotted = part('SPAN', 'Board', host, inert)
  const notice = part('DIV', 'Notice')

  let aim: El = text, top: El = save
  const world = {
    ...formWorld([]),
    document: { querySelectorAll: () => [], querySelector: () => aim, elementFromPoint: () => top },
    getComputedStyle: (e: El) => ({ visibility: 'visible', display: 'block', pointerEvents: e.pointerEvents }),
  }
  const page = formPage([], world)
  // What the look says comes out of the page's own world: the cover is copied into this one to be compared.
  const under = async (el: El, on: El) => {
    aim = el; top = on
    const at = (await page.locate({ selector: '#aim' }, { look: true }))!
    const cover = at.under?.cover
    return at.under?.covered ? (at.under.secure ? 'secure' : cover ? `${cover.role} "${cover.label}"` : 'covered') : at.under?.secure ? 'secure, not covered' : 'clear'
  }
  assert.deepEqual({
    // The button at the middle of its text, which is then simply not on its own middle: the control it is part of.
    button: await under(text, save), buttonFromDeep: await under(deepText, save),
    // Plain content of the button: a layer of its own, and what is in the layer.
    layer: await under(text, layer), inLayer: await under(text, inLayer), layerFromDeep: await under(deepText, layer), layerOverStill: await under(still, layer),
    // What takes a press itself inside the button, what is in that, and what does not say what it is.
    link: await under(text, rules), inLink: await under(text, inRules), focusable: await under(text, stop), mute: await under(text, mute), fromMute: await under(mute, save),
    // Anything else.
    notice: await under(text, notice), noticeOverStill: await under(still, notice),
  }, {
    button: 'clear', buttonFromDeep: 'clear',
    layer: 'clear', inLayer: 'clear', layerFromDeep: 'clear', layerOverStill: 'clear',
    link: 'a "Rules"', inLink: 'i "Rules"', focusable: 'span "Stop"', mute: 'span "Mute"', fromMute: 'button "Save"',
    notice: 'div "Notice"', noticeOverStill: 'div "Notice"',
  })
  assert.deepEqual({
    // What is around a text that takes no pointer events: the row that hears the press, and a plain list. A text
    // that takes them and is not at its own middle has the same over it as before.
    row: await under(stillCell, row), rowOverText: await under(cell, row), list: await under(stillItem, list), listOverItem: await under(item, list),
    // A row is not a control whose every part is the row: its mark is a cover of its text.
    mark: await under(cell, mark), markOverStill: await under(stillCell, mark),
    // The press would pass over the link the text is in, or the element takes a press itself: a cover.
    pastLink: await under(offText, fares), linkItself: await under(off, fares),
  }, {
    row: 'clear', rowOverText: 'div "Night ferry"', list: 'clear', listOverItem: 'ul "Day ferry"',
    mark: 'span ""', markOverStill: 'span ""',
    pastLink: 'div "Fares"', linkItself: 'div "Fares"',
  })
  assert.deepEqual({
    // The field of a label at the middle of the label, or of text in it; the label at the middle of its text.
    fieldOverLabel: await under(label, port), fieldOverWords: await under(words, port), labelOverWords: await under(words, label),
    // A password field is never clicked for its label, and another field or a label with no field is a cover.
    password: await under(passLabel, pass), otherField: await under(words, pass), notItsField: await under(label, notice), noField: await under(bareWords, port), bareLabel: await under(bareWords, bare),
    // What is inside a shadow root at the point is looked at for itself, whatever its host is to the element.
    shadow: await under(slotted, host),
  }, {
    fieldOverLabel: 'clear', fieldOverWords: 'clear', labelOverWords: 'clear',
    password: 'secure, not covered', otherField: 'secure', notItsField: 'div "Notice"', noField: 'input ""', bareLabel: 'label "Deck"',
    shadow: 'a "Harbour rules"',
  })
  // Which elements are a control whose every plain part is the control: a layer of each over its text is no cover.
  // What takes a press and is no such control keeps its layer as a cover of its text.
  const layered = async (selector: string) => { const around = part('DIV', 'Deck', null, { is: [selector] }); return under(part('SPAN', 'Deck', around), part('SPAN', '', around)) }
  const one = ['a[href]', 'button', 'summary', '[role=button]', '[role=link]', '[role=checkbox]', '[role=radio]', '[role=switch]', '[role=tab]', '[role=menuitem]', '[role=menuitemcheckbox]', '[role=menuitemradio]']
  const many = ['details', '[tabindex]', '[contenteditable]', '[onclick]', '[role=option]', '[role=textbox]', '[role=combobox]', '[role=slider]', '[role=spinbutton]', 'select', 'iframe']
  const each = async (selectors: string[]) => { const said: string[] = []; for (const selector of selectors) said.push(await layered(selector)); return said }
  assert.deepEqual(await each(one), one.map(() => 'clear'))
  assert.deepEqual(await each(many), many.map(() => 'span ""'))
})

test('a real page: a click by its text on a button whose text takes no pointer events, on a button with a layer over its text and on a text whose row hears the press is sent and heard, and what else lies over a text is still a cover', needsChrome, async () => {
  const chrome = await headlessChrome()
  try {
    const row = (n: number, more = '') => `position: absolute; left: 20px; top: ${10 + n * 34}px; width: 200px; height: 30px; margin: 0; padding: 0; box-sizing: border-box; font: 12px/30px sans-serif; ${more}`
    const none = 'pointer-events: none', over = 'position: absolute; left: 0; top: 0; width: 100%; height: 100%'
    const page = await chrome.open(`<!doctype html><title>Ferry booking</title><body style="margin: 0">
      <button id="save" style="${row(0)}"><span style="${none}">Save booking</span></button>
      <button id="routes" style="${row(1)}"><span>Routes</span><span style="${over}"></span></button>
      <a id="fares" href="#fares" style="${row(2)}"><span style="${none}">Fares</span></a>
      <div id="berths" style="${row(3)}"><span style="${none}">Berths</span></div>
      <button id="shut" style="${row(4)}"><svg aria-label="Close" width="16" height="16" style="${none}"><path d="M2 2 14 14"/></svg></button>
      <button id="board" style="${row(5, 'height: 60px')}"><span>Board the<br>evening ferry</span></button>
      <a id="times" href="#times" style="${row(7)}"><span>Timetable</span><button id="close" style="${over}">x</button></a>
      <div style="${row(8)}"><button id="cabins" style="${over}"><span>Cabins</span></button><div id="veil" style="${over}"></div></div>
      <div id="shelf" style="${row(9)}"></div><span id="stamp" style="${row(9, none)}">Sold out</span>
      <p id="notice" style="${row(10, 'height: 60px')}"><span>Read the<br>harbour rules</span></p>
      <input id="mate" style="${row(12)}"><label id="mate-label" for="mate" style="${row(12, none)}">Mate</label>
      <label id="code-label" for="code" style="${row(13)}">Code</label><input id="code" type="password" style="${row(13)}">
      <script>
        const clicks = []
        for (const id of ['save', 'routes', 'fares', 'berths', 'shut', 'board', 'times', 'close', 'cabins', 'veil', 'shelf', 'notice', 'mate', 'code']) document.getElementById(id).addEventListener('click', () => clicks.push(id))
        for (const id of ['fares', 'times']) document.getElementById(id).addEventListener('click', event => event.preventDefault())
        window.__clicks = () => clicks.splice(0)
        window.__keyboard = () => document.activeElement.id
      </script>`)
    const registry = new CapabilityRegistry()
    const window = registry.attachCdp(page)
    const session = new DesktopSession({ registry })
    const click = async (target: object) => {
      const result = await session.intent(agent, { verb: 'click', window, target, strategy: 'cdp' })
      return [result.ok, result.error?.detail?.reason ?? null, result.error?.detail?.cover ?? null, result.sent, await page.evaluate<string[]>('window.__clicks()')]
    }
    // What a click that went says, with the element that heard it, and what one that was not sent says, with
    // nothing heard.
    const heard = (id: string) => [true, null, null, true, [id]]
    const refused = (reason: string, cover: object | null) => [false, reason, cover, false, []]
    // The text of the button takes no pointer events, so the page gives a press on it to the button. Named by its
    // text, the click is sent, and the button hears it.
    assert.deepEqual(await click({ name: 'Save booking' }), heard('save'))
    // A layer of the button lies over its text, a child of the button like the text: the press is on the button.
    assert.deepEqual(await click({ name: 'Routes' }), heard('routes'))
    // A link whose text takes no pointer events: the link hears the press.
    assert.deepEqual(await click({ name: 'Fares' }), heard('fares'))
    // A row that only a listener makes pressable, which a page script cannot see, with a text that takes no
    // pointer events: the press goes to what is around the text, and the row hears it.
    assert.deepEqual(await click({ name: 'Berths' }), heard('berths'))
    // An icon that carries the name of its button and takes no pointer events.
    assert.deepEqual(await click({ name: 'Close' }), heard('shut'))
    // A text on two lines has its middle between them, on the button it is part of: the button is pressed.
    assert.deepEqual(await click({ name: 'Board the evening ferry' }), heard('board'))
    // A button inside a link, over the link's text: the press would be on that button. Not sent, and it is named.
    assert.deepEqual(await click({ name: 'Timetable' }), refused('covered', { role: 'button', label: 'x' }))
    // Something beside the button lies over it: not a part of the button.
    assert.deepEqual(await click({ name: 'Cabins' }), refused('covered', { role: 'div', label: '' }))
    // A text that takes no pointer events with something else under it than what it is in: that is what the press
    // would land on, so it is a cover.
    assert.deepEqual(await click({ name: 'Sold out' }), refused('covered', { role: 'div', label: '' }))
    // A text on two lines in a paragraph: its middle is not on it, and a paragraph is no control. As before.
    assert.deepEqual(await click({ name: 'Read the harbour rules' }), refused('covered', { role: 'p', label: 'Read the harbour rules' }))
    // A label that takes no pointer events, drawn over its own field: named itself, the press is on its field,
    // which has the keyboard after it.
    assert.deepEqual([await click({ selector: '#mate-label' }), await page.evaluate<string>('window.__keyboard()')], [heard('mate'), 'mate'])
    // A password field over its label is not clicked for the label.
    assert.deepEqual(await click({ selector: '#code-label' }), refused('secure_field', null))
  } finally { await chrome.stop() }
})

test('a real page: a click over DevTools on an element that something covers is not sent, through a shadow root and a frame of the page, and a frame of another origin is said not to have been looked into', needsChrome, async () => {
  const chrome = await headlessChrome()
  try {
    const box = (left: number, top: number, height = 40) => `position: absolute; left: ${left}px; top: ${top}px; width: 200px; height: ${height}px`
    const fills = 'position: absolute; left: 0; top: 0; width: 200px; height: 60px; border: 0; margin: 0'
    const page = await chrome.open(`<!doctype html><title>Ferry booking</title><body style="margin: 0">
      <button id="save" style="${box(20, 20)}">Save</button>
      <a id="banner" href="#island" style="${box(0, 0, 80)}; width: 400px; background: white">Island route</a>
      <button id="book" style="${box(20, 120)}"><span>Book</span></button>
      <form id="signin" aria-label="Sign in" style="${box(20, 220, 60)}"><input type="password" aria-label="Passphrase" style="${fills}"></form>
      <div id="card" role="group" aria-label="Card" style="${box(20, 320, 60)}"></div>
      <iframe id="same" title="Crew sign-in" style="${box(20, 420, 60)}; border: 0" srcdoc="<input type='password' style='${fills}'>"></iframe>
      <iframe id="other" title="Payment" style="${box(260, 420, 60)}; border: 0" src="data:text/html,<button style='${fills}'>Pay</button>"></iframe>
      <script>
        const clicks = []
        window.__clicks = () => clicks.splice(0)
        for (const id of ['save', 'banner', 'book']) document.getElementById(id).addEventListener('click', () => clicks.push(id))
        document.getElementById('banner').addEventListener('click', event => event.preventDefault())
        document.getElementById('card').attachShadow({ mode: 'open' }).innerHTML = '<input type="password" style="${fills}">'
      </script>`)
    const registry = new CapabilityRegistry()
    const window = registry.attachCdp(page)
    const session = new DesktopSession({ registry })
    const clicks = () => page.evaluate<string[]>('window.__clicks()')
    const meant = async (selector: string, how: object = {}) => {
      const result = await session.intent(agent, { verb: 'click', window, target: { selector }, strategy: 'cdp', ...how })
      return [result.ok, result.error?.code, result.error?.detail?.reason, result.error?.detail?.cover, result.sent, result.detail?.unlooked, await clicks()]
    }
    // The link lies over the button's middle: a click there would follow the link. None is sent, with any button or count.
    for (const how of [{}, { button: 'right' }, { count: 2 }]) {
      assert.deepEqual(await meant('#save', how), [false, 'bad_point', 'covered', { role: 'a', label: 'Island route' }, false, undefined, []], JSON.stringify(how))
    }
    assert.match((await session.intent(agent, { verb: 'click', window, target: { selector: '#save' }, strategy: 'cdp' })).error!.message, /^a "Island route" is over the middle of button "Save", so a click there would go to it; nothing was clicked\. /)
    // What is inside the element is the element: the text of a button is no cover.
    assert.deepEqual(await meant('#book'), [true, undefined, undefined, undefined, true, undefined, ['book']])
    // A password field at the middle of what was named is not clicked blind: in the page's own tree, inside a shadow
    // root, and inside a frame of the page's own origin.
    for (const selector of ['#signin', '#card', '#same']) assert.deepEqual(await meant(selector), [false, 'bad_point', 'secure_field', undefined, false, undefined, []], selector)
    // Named itself, the field takes the click.
    assert.deepEqual((await meant('#signin input')).slice(0, 2), [true, undefined])
    // A frame of another origin: the page cannot say what is in it. The click goes, and says so.
    assert.deepEqual(await meant('#other'), [true, undefined, undefined, undefined, true, 'cross_origin_frame', []])
    // A click at a bare point names no element. It goes to whatever is there, the link included, and never to a password field.
    const at = async (selector: string) => { const found = (await page.locate({ selector }))!; return { point: { x: found.x, y: found.y } } }
    const blind = await session.act(agent, { act: 'click', window, target: await at('#signin'), mods: ['shift'] }).then(() => undefined, (error: unknown) => error as ScreenRefusal)
    assert.deepEqual([blind?.code, blind?.retryable, blind?.sent, blind?.detail], ['bad_point', false, false, { reason: 'secure_field' }])
    await session.act(agent, { act: 'click', window, target: await at('#save') })
    assert.deepEqual(await clicks(), ['banner'])
    assert.equal((await session.act(agent, { act: 'click', window, target: await at('#other') })).unlooked, 'cross_origin_frame')
  } finally { await chrome.stop() }
})

// The look for a wall is a read of the page. Its import stands here so that all of it is one block.
import type { PolicyConfig } from '../src/policy/index.ts'

/** What a session evaluates in a page to see whether it is a wall that only a person can pass: its title and its text (CdpBackend.blocker). */
const WALL_READ = '[document.title, (document.body && document.body.innerText || "").slice(0, 4000)]'
const WALL_TITLE = 'Harbour sign-in'

/** The desktop of OneWindow, whose helper answers an op, or refuses it, as it is told to. */
class ToldDesk extends OneWindow {
  told: Record<string, () => HelperReply | Promise<HelperReply>> = {}
  async request(op: string): Promise<HelperReply> {
    const answer = this.told[op]
    return answer ? answer() : super.request(op)
  }
}

/**
 * A page that is such a wall, bound to window 7 of that desktop, in a session of its own. `read` is how often the
 * page was read for a wall, counted on its connection, where the read is made.
 */
function walled(options: Partial<SessionOptions> = {}) {
  const made = scriptedPage(call => {
    const asked = call.method === 'Runtime.evaluate' ? String(call.params.expression) : ''
    if (asked === WALL_READ) return { result: { value: [WALL_TITLE, 'Please complete the security check to continue.'] } }
    return asked.includes('"selector":"#gone"') ? { result: { value: null } } : onePage(call)
  })
  const desk = new ToldDesk()
  const registry = new CapabilityRegistry({ helper: desk })
  registry.attachCdp(made.page, { window: 7 })
  const read = () => made.sockets.flatMap(socket => socket.sent).filter(call => call.method === 'Runtime.evaluate' && call.params.expression === WALL_READ).length
  return { ...made, desk, read, session: new DesktopSession({ registry, userActive: () => false, ...options }) }
}

/** A profile of the owner's own for a caller that may act and may not read: the text of a window is denied to it, or goes to a person. */
const hands = (read: 'deny' | 'prompt'): PolicyConfig => ({
  defaultProfile: 'hands',
  profiles: { hands: { name: 'hands', effects: { 'observe.metadata': 'allow', 'observe.ax': read, 'observe.pixels': 'allow', 'act.background': 'allow', 'act.foreground': 'allow', 'act.sensitive': 'allow' } } },
})
/** The title of the wall that a result names, or the word none. */
const wallOf = (blocker: unknown): unknown => blocker === undefined ? 'none' : (blocker as { title?: unknown }).title
/** A call that is refused: the refusal as its caller reads it. */
const refusedAs = (run: Promise<unknown>) => run.then(() => assert.fail('the call was not refused'), (error: unknown) => { assert.ok(error instanceof ScreenRefusal, String(error)); return error.toJSON() })

/**
 * Every call of a session that looks for what a person must clear, each made once on the page's window: an intent
 * whose route failed and one that went through, an act that the helper refused once it had its window, its
 * permission and its lease and one that answers ok: false, a window that did not go where it was asked to and a
 * change of it that the helper refused, and the look that a tool asks for after a failed step. `replies` is what the
 * caller read, `answered` how each call ended, and `walls` the wall that each named.
 */
async function everyLook({ session, desk }: ReturnType<typeof walled>) {
  const click = () => session.act(agent, { act: 'click', window: 7, target: { point: { x: 60, y: 22 } }, method: 'event' })
  const move = () => session.windowFrame(agent, { window: 7, x: 40 })
  const missed = await session.intent(agent, { verb: 'click', window: 7, target: { selector: '#gone' }, strategy: 'cdp' })
  const went = await session.intent(agent, { verb: 'click', window: 7, target: { selector: '#book' }, strategy: 'cdp' })
  desk.told.act = () => { throw new ScreenRefusal('unavailable', 'the window did not take the click', { retryable: false }) }
  const refused = await refusedAs(click())
  desk.told.act = () => ({ method_used: 'ax_press', effect: 'no_effect', column_header: true })
  const header = await click()
  const frame = { x: 0, y: 0, width: 800, height: 600 }
  desk.told.window_frame = () => ({ window: 7, before: frame, after: frame, requested: { ...frame, x: 40 }, matched: false, moved: false, resized: false, effect: 'no_effect' })
  const unmoved = await move()
  desk.told.window_frame = () => { throw new ScreenRefusal('unavailable', 'the window did not move', { retryable: false }) }
  const stuck = await refusedAs(move())
  const asked = await session.blocker(7, agent)
  return {
    replies: { missed, went, refused, header, unmoved, stuck },
    answered: [missed.error?.code, went.ok, refused.code, header.error?.code, unmoved.ok, stuck.code],
    walls: [missed.blocker, went.blocker, refused.detail?.blocker, header.error?.detail?.blocker, unmoved.blocker, stuck.detail?.blocker, asked].map(wallOf),
  }
}

test('a page is read for a wall only for a caller that policy lets read its text: not for one whose reads are denied or would go to a person, who is not asked', async () => {
  const answered = ['not_found', true, 'unavailable', 'no_effect', false, 'unavailable']
  const all = (wall: string) => Array.from({ length: 7 }, () => wall)

  // A caller that may read the page: every call names the wall, with the page's title.
  const open = walled()
  const seen = await everyLook(open)
  assert.deepEqual([seen.answered, seen.walls], [answered, all(WALL_TITLE)])
  await open.session.close()

  // A profile that lets a caller act and denies it the text of what it acts on, or puts that read to a person. The
  // calls end as they did, the page is not read for a wall, nothing in a reply speaks of one, and nobody is asked.
  for (const reads of ['deny', 'prompt'] as const) {
    const questions: string[] = []
    const approvals = { requestApproval: async (request: { actionClass?: string }) => { questions.push(String(request.actionClass)); return { approved: true } } }
    const blind = walled({ policy: hands(reads), approvals })
    const unread = await everyLook(blind)
    assert.deepEqual([unread.answered, unread.walls, blind.read(), questions], [answered, all('none'), 0, []], reads)
    assert.doesNotMatch(JSON.stringify(unread.replies), /blocker|Harbour sign-in/, reads)
    await blind.session.close()
  }

  // What the desktop itself shows is named as it was: a consent prompt, to a caller that may not read the page.
  const prompted = walled({ policy: hands('deny') })
  const prompt = { window: 77, pid: 9, bundle: 'com.apple.UserNotificationCenter', app: 'UserNotificationCenter', title: '', frame: { x: 0, y: 0, width: 300, height: 200 }, onscreen: true }
  prompted.desk.told.windows = async () => ({ windows: [...(await new OneWindow().request('windows')).windows, prompt] })
  const behind = await prompted.session.intent(agent, { verb: 'click', window: 7, target: { selector: '#gone' }, strategy: 'cdp' })
  assert.deepEqual([behind.error?.code, behind.blocker?.kind, behind.blocker?.window, prompted.read()], ['not_found', 'tcc_modal', 77, 0])
  await prompted.session.close()
})

test('the page of an app that policy hides is never read for a wall: bound to a window of that app it is asked nothing, and no refusal names a wall or gives its title', async () => {
  const book = { verb: 'click', window: 7, target: { selector: '#book' }, strategy: 'cdp' } as const
  // Every call on the window is refused. The intent is the call that read the page for a wall, and the look that a
  // tool asks for after a failed step read it too.
  const hidden = walled({ policy: { bundles: { 'com.example.harbor': 'hidden' } } })
  const turned = await hidden.session.intent(agent, book)
  const calls = [
    await refusedAs(hidden.session.act(agent, { act: 'click', window: 7, target: { point: { x: 60, y: 22 } }, method: 'event' })),
    await refusedAs(hidden.session.windowFrame(agent, { window: 7, x: 40 })),
  ]
  assert.deepEqual([turned.error?.code, calls.map(call => call.code), await hidden.session.blocker(7, agent), hidden.heard().flat()], ['hidden_app', ['hidden_app', 'hidden_app'], undefined, []])
  assert.doesNotMatch(JSON.stringify([turned, calls]), /blocker|Harbour sign-in/)
  await hidden.session.close()

  // The helper itself refuses to say whose window that is, as it does for an app that its client's rules hide. With
  // no app to ask the rules about, the page that is bound to the window is not read.
  const unlisted = walled({ policy: { bundles: { 'com.example.harbor': 'hidden' } } })
  unlisted.desk.told.window_info = () => { throw new ScreenRefusal('hidden_app', 'Harbor is hidden from agents') }
  const unseen = await unlisted.session.intent(agent, book)
  assert.deepEqual([unseen.error?.code, 'blocker' in unseen, await unlisted.session.blocker(7, agent), unlisted.heard().flat()], ['hidden_app', false, undefined, []])
  await unlisted.session.close()

  // A look rule turns the intent away before a route too, and lets the caller read the page: there the wall is named.
  const looking = walled({ policy: { bundles: { 'com.example.harbor': 'look' } } })
  const kept = await looking.session.intent(agent, book)
  assert.deepEqual([kept.error?.code, wallOf(kept.blocker)], ['look_only', WALL_TITLE])
  await looking.session.close()

  // Asked by nobody, a session reads no page: there is no caller to ask the rules about.
  const anyone = walled()
  assert.deepEqual([await anyone.session.blocker(7), anyone.read()], [undefined, 0])
  await anyone.session.close()
})
