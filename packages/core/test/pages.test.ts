import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { CapabilityRegistry, CdpBackend } from '../src/capabilities/index.ts'
import { DesktopSession } from '../src/router/index.ts'
import { headlessChrome, needsChrome } from './headless-chrome.ts'

const agent = { id: 'agent-a', name: 'Agent A' }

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
