import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CapabilityRegistry, HelperClient, refusalFromHelper } from '../src/capabilities/index.ts'
import type { HelperEvent, HelperPort, HelperReply, HelperState } from '../src/capabilities/index.ts'
import { PolicyEngine } from '../src/policy/index.ts'
import { DesktopSession } from '../src/router/index.ts'
import type { AddressProbe, AppLauncher } from '../src/router/index.ts'
import { ScreenRefusal } from '../src/types.ts'
import type { Caller } from '../src/types.ts'

const alice: Caller = { id: 'agent-a', name: 'Agent A', colour: '#e55' }

const PROBE: AddressProbe = {
  addresses: () => ['192.0.2.10', '127.0.0.1'],
  names: () => ['Test-Mac.local'],
  resolve: async () => ['198.51.100.42'],
}

function makeFakeHelper(handler: (op: string, params: Record<string, any>) => HelperReply | Promise<HelperReply>, capabilities: Record<string, unknown> = {}) {
  const calls: { op: string; params: Record<string, any> }[] = []
  const hello = {
    helper_version: '0.9.0',
    protocol: 1,
    grants: { ax: true, screen: true },
    armed: true,
    locked: false,
    capabilities: {
      window_info: true,
      open_url: true,
      open_url_guard: true,
      open_url_tab: true,
      launch_guard: true,
      watch_launch: true,
      ax_offscreen: true,
      ax_web_scope: true,
      ax_within: true,
      ...capabilities,
    },
  }
  const port: HelperPort = {
    async request(op, params = {}) {
      calls.push({ op, params })
      if (op === 'hello') return { ok: true, ...hello }
      if (op === 'lease_set' || op === 'lease_clear' || op === 'lease_renew' || op === 'watch_launch') return { ok: true }
      return handler(op, params)
    },
    onEvent(_fn: (e: HelperEvent) => void) { return () => {} },
    state(): HelperState { return { connected: true, socket: 'fake', hello } },
    async connect() { return true },
    async close() {},
  }
  return { port, client: new HelperClient(port), calls }
}

const fakeLauncher: AppLauncher = {
  async bundleOf(app) {
    if (/safari/i.test(app)) return 'com.apple.Safari'
    if (/chrome/i.test(app)) return 'com.google.Chrome'
    return undefined
  },
  async launch() {},
  async quit() {},
  async isRunning() { return true },
}

const safariWindow = (id = 42, title = 'Start Page') => ({
  window: id, pid: 100, bundle: 'com.apple.Safari', app: 'Safari', title,
  frame: { x: 0, y: 0, width: 1200, height: 800 }, onscreen: true, generation: 1,
})

// 1. Wait for destination (URL, heading, dialog, ax.nameContains) on open and submit

test('open --url with expect waits for destination URL and heading to load', async () => {
  let reads = 0
  let currentUrl = 'https://www.apple.com/start'
  let currentHeading = 'Favorites'
  const { client } = makeFakeHelper((op, p) => {
    if (op === 'browser_info') return { ok: true, family: 'safari', running: true, pid: 100, launched: true }
    if (op === 'open_url_guard') return { ok: true }
    if (op === 'open_url') return { ok: true, window: safariWindow(42, 'Start Page'), reused: true, family: 'safari' }
    if (op === 'windows') return { ok: true, windows: [safariWindow(42, reads >= 2 ? 'Amazon.com : yogurt' : 'Start Page')] }
    if (op === 'window_info') return { ok: true, window: safariWindow(42, reads >= 2 ? 'Amazon.com : yogurt' : 'Start Page') }
    if (op === 'ax_tree') {
      reads++
      if (reads >= 3) {
        currentUrl = 'https://www.amazon.com/s?k=yogurt'
        currentHeading = '1-48 of over 2,000 results for "yogurt"'
      }
      if (p.role === 'AXWebArea') {
        return { ok: true, window: 42, text: 'e2 AXWebArea "Amazon"', refs: 1, truncated: false, generation: 1, url: currentUrl }
      }
      if (p.role === 'AXHeading') {
        const hit = currentHeading.toLowerCase().includes(String(p.query ?? '').toLowerCase())
        return { ok: true, window: 42, text: hit ? `e9 AXHeading "${currentHeading}"` : '', refs: hit ? 1 : 0, truncated: false, generation: 1, url: currentUrl }
      }
      return { ok: true, window: 42, text: `e2 AXWebArea "Amazon"\n  e9 AXHeading "${currentHeading}"`, refs: 2, truncated: false, generation: 1, url: currentUrl }
    }
    return { ok: true }
  })
  const session = new DesktopSession({
    registry: new CapabilityRegistry({ helper: client }),
    launcher: fakeLauncher,
    addressProbe: PROBE,
  })
  const res = await session.open(alice, {
    url: 'https://www.amazon.com/s?k=yogurt',
    expect: { window: { urlContains: '/s?k=yogurt' }, heading: 'results for', waitMs: 2000 },
  })
  assert.equal(res.window, 42)
  assert.equal(res.verification?.outcome, 'verified')
  assert.equal(res.verification?.checks.urlContains, 'verified')
  assert.equal(res.verification?.checks.heading, 'verified')
  assert.ok((res.verification?.reads ?? 0) >= 2)
})

test('open --url with unmet expect fails with window and verification without suggesting replay', async () => {
  const { client } = makeFakeHelper((op) => {
    if (op === 'browser_info') return { ok: true, family: 'safari', running: true, pid: 100, launched: true }
    if (op === 'open_url_guard') return { ok: true }
    if (op === 'open_url') return { ok: true, window: safariWindow(42, 'Start Page'), reused: false, family: 'safari' }
    if (op === 'windows') return { ok: true, windows: [safariWindow(42, 'Start Page')] }
    if (op === 'window_info') return { ok: true, window: safariWindow(42, 'Start Page') }
    if (op === 'ax_tree') return { ok: true, window: 42, text: 'e2 AXWebArea "Start"', refs: 1, truncated: false, generation: 1, url: 'https://start.example/' }
    return { ok: true }
  })
  const session = new DesktopSession({
    registry: new CapabilityRegistry({ helper: client }),
    launcher: fakeLauncher,
    addressProbe: PROBE,
  })
  await assert.rejects(
    session.open(alice, { url: 'https://www.amazon.com/', expect: { window: { urlContains: 'amazon.com' }, waitMs: 30 } }),
    (err: unknown) => {
      assert.ok(err instanceof ScreenRefusal)
      assert.equal(err.code, 'no_effect')
      assert.equal(err.retryable, false)
      assert.equal(err.detail?.window, 42)
      assert.equal((err.detail?.verification as { outcome?: string })?.outcome, 'failed')
      return true
    },
  )
})

test('set_field submit with destination expect waits for dialog or URL and submits only once', async () => {
  let submits = 0
  let axReads = 0
  const { client } = makeFakeHelper((op, p) => {
    if (op === 'windows') return { ok: true, windows: [safariWindow(42, 'Amazon')] }
    if (op === 'window_info') return { ok: true, window: safariWindow(42, 'Amazon') }
    if (op === 'act') {
      submits++
      return { ok: true, method_used: 'ax', effect: 'unknown', confirmed: 'return', title_at_confirm: 'Amazon' }
    }
    if (op === 'ax_tree') {
      axReads++
      if (p.query === 'Search') {
        return { ok: true, window: 42, text: 'e5 AXSearchField "Search" value=""', refs: 1, truncated: false, generation: 1 }
      }
      // Dialog appears on the second verification read
      const hasDialog = axReads >= 3
      const text = hasDialog
        ? 'open surfaces:\ne50 AXDialog "Choose your location"\n  e51 AXButton "Submit"'
        : 'e1 AXWindow "Amazon"\n  e5 AXSearchField "Search" value="yogurt"'
      return { ok: true, window: 42, text, refs: hasDialog ? 2 : 2, truncated: false, generation: 1 }
    }
    return { ok: true }
  })
  const session = new DesktopSession({ registry: new CapabilityRegistry({ helper: client }) })
  const res = await session.intent(alice, {
    verb: 'set_field',
    window: 42,
    target: { name: 'Search' },
    text: 'yogurt',
    submit: true,
    expect: { window: { dialog: 'Choose your location' }, waitMs: 1500 },
  })
  assert.equal(res.ok, true)
  assert.equal(submits, 1, 'must submit exactly once')
  assert.equal(res.verification?.outcome, 'verified')
  assert.equal(res.verification?.checks.dialog, 'verified')
})

test('expect.ax.nameContains verifies partial dynamic labels such as cart counts', async () => {
  const { client } = makeFakeHelper((op) => {
    if (op === 'windows') return { ok: true, windows: [safariWindow(42, 'Amazon')] }
    if (op === 'window_info') return { ok: true, window: safariWindow(42, 'Amazon') }
    if (op === 'act') return { ok: true, method_used: 'ax', effect: 'changed' }
    if (op === 'ax_tree') {
      return { ok: true, window: 42, text: 'e17 AXLink "1 item in cart"', refs: 1, truncated: false, generation: 1 }
    }
    return { ok: true }
  })
  const session = new DesktopSession({ registry: new CapabilityRegistry({ helper: client }) })
  const res = await session.act(alice, {
    window: 42,
    act: 'press',
    target: { ref: 'e12' },
    expect: { ax: { nameContains: '1 item in cart', role: 'link' }, waitMs: 500 },
  })
  assert.equal(res.ok, true)
  assert.equal(res.verification?.outcome, 'verified')
})

// 2. Card- and dialog-scoped actions (`within`)

test('intent click with within scopes identical product card buttons and refuses out-of-stock card', async () => {
  const fullTree = [
    'e1 AXWindow "Amazon.com : yogurt"',
    '  e2 AXWebArea "Amazon"',
    '    e3 AXGroup ""',
    '      e10 AXGroup ""',
    '        e11 AXLink "Fage Total 2% Greek Yogurt" press',
    '        e12 AXButton "Add to cart" press',
    '      e20 AXGroup ""',
    '        e21 AXLink "Chobani Greek Yogurt" press',
    '        e22 AXButton "Add to cart" press',
    '      e30 AXGroup ""',
    '        e31 AXLink "Siggis Skyr Yogurt" press',
    '        e32 AXStaticText "Currently unavailable"',
  ].join('\n')
  const pressed: string[] = []
  // Disable native ax_within so this exercises the TypeScript tree scoping fallback end-to-end as well
  const { client } = makeFakeHelper((op, p) => {
    if (op === 'windows') return { ok: true, windows: [safariWindow(42, 'Amazon')] }
    if (op === 'window_info') return { ok: true, window: safariWindow(42, 'Amazon') }
    if (op === 'ax_tree') return { ok: true, window: 42, text: fullTree, refs: 12, truncated: false, generation: 1 }
    if (op === 'act') {
      pressed.push(p.target?.ref)
      return { ok: true, method_used: 'ax', effect: 'changed' }
    }
    return { ok: true }
  }, { ax_within: false })

  const session = new DesktopSession({ registry: new CapabilityRegistry({ helper: client }) })

  // Unique match inside Fage's card
  const okClick = await session.intent(alice, {
    verb: 'click',
    window: 42,
    target: { name: 'Add to cart', role: 'button', within: 'Fage Total 2%' },
  })
  assert.equal(okClick.ok, true)
  assert.deepEqual(pressed, ['e12'])

  // Out-of-stock card MUST NOT steal Chobani's Add to cart button
  const oosClick = await session.intent(alice, {
    verb: 'click',
    window: 42,
    target: { name: 'Add to cart', role: 'button', within: 'Siggis Skyr' },
  })
  assert.equal(oosClick.ok, false)
  assert.equal(oosClick.sent, false)
  assert.deepEqual(pressed, ['e12'])

  // Ambiguous scope covering both Greek Yogurt cards refuses without guessing
  const ambigClick = await session.intent(alice, {
    verb: 'click',
    window: 42,
    target: { name: 'Add to cart', role: 'button', within: 'Greek Yogurt' },
  })
  assert.equal(ambigClick.ok, false)
  assert.equal(ambigClick.sent, false)
  assert.equal(ambigClick.error?.detail?.reason, 'target_ambiguous')
  assert.deepEqual(pressed, ['e12'])
})

test('act press with within:{ref} scopes directly to a dialog container ref', async () => {
  const pressed: string[] = []
  const { client, calls } = makeFakeHelper((op, p) => {
    if (op === 'windows') return { ok: true, windows: [safariWindow(42, 'Amazon')] }
    if (op === 'window_info') return { ok: true, window: safariWindow(42, 'Amazon') }
    if (op === 'ax_tree') {
      if (p.ref === 'e50') {
        return { ok: true, window: 42, text: 'e50 AXDialog "Location"\n  e54 AXButton "Submit" press', refs: 2, truncated: false, generation: 1 }
      }
      return { ok: true, window: 42, text: 'e54 AXButton "Submit"\ne58 AXButton "Submit"', refs: 2, truncated: false, generation: 1 }
    }
    if (op === 'act') {
      pressed.push(p.target?.ref)
      return { ok: true, method_used: 'ax', effect: 'changed' }
    }
    return { ok: true }
  })
  const session = new DesktopSession({ registry: new CapabilityRegistry({ helper: client }) })
  const res = await session.act(alice, {
    window: 42,
    act: 'press',
    target: { exactName: 'Submit', role: 'button', within: { ref: 'e50' } },
  })
  assert.equal(res.found?.ref, 'e54')
  assert.deepEqual(pressed, ['e54'])
  assert.ok(calls.some(c => c.op === 'ax_tree' && c.params.ref === 'e50'))
})

// 3. Safe stale-ref auto-re-resolve after DOM re-render

test('act and intent automatically recover a stale ref when unsent and unique match exists', async () => {
  let cartRef = 'e17'
  const pressed: string[] = []
  const { client } = makeFakeHelper((op, p) => {
    if (op === 'windows') return { ok: true, windows: [safariWindow(42, 'Amazon')] }
    if (op === 'window_info') return { ok: true, window: safariWindow(42, 'Amazon') }
    if (op === 'ax_tree') {
      return { ok: true, window: 42, text: `${cartRef} AXLink "Cart" press`, refs: 1, unique_ref: cartRef, truncated: false, generation: 1 }
    }
    if (op === 'act') {
      if (p.target?.ref !== cartRef) {
        throw refusalFromHelper({ ok: false, error: 'stale_ref', detail: `${p.target?.ref} is no longer in the window; read it again`, retryable: true, input_sent: false })
      }
      pressed.push(p.target.ref)
      return { ok: true, method_used: 'ax', effect: 'changed' }
    }
    return { ok: true }
  })
  const session = new DesktopSession({ registry: new CapabilityRegistry({ helper: client }) })

  // Caller first observes e17 AXLink "Cart"
  await session.ax(alice, { window: 42 })

  // DOM re-renders: Cart is now e42
  cartRef = 'e42'

  // 1) Low-level act on stale e17 auto-recovers cleanly to e42
  const actRes = await session.act(alice, { window: 42, act: 'press', target: { ref: 'e17' } })
  assert.deepEqual(actRes.reResolved, { from: 'e17', to: 'e42', role: 'AXLink', label: 'Cart' })
  assert.deepEqual(pressed, ['e42'])

  // DOM re-renders again: Cart is now e63
  cartRef = 'e63'

  // 2) Intent click on stale e42 auto-recovers cleanly to e63 and checks expect against e63
  const intentRes = await session.intent(alice, {
    verb: 'click',
    window: 42,
    target: { ref: 'e42' },
    expect: { ax: { exists: true }, waitMs: 300 },
  })
  assert.equal(intentRes.ok, true)
  assert.deepEqual(intentRes.detail?.reResolved, { from: 'e42', to: 'e63', role: 'AXLink', label: 'Cart' })
  assert.equal(intentRes.verification?.outcome, 'verified')
  assert.deepEqual(pressed, ['e42', 'e63'])
})

test('stale-ref auto-re-resolve refuses ambiguous re-renders, identity drift, and pinned generation', async () => {
  let axReply: HelperReply = { ok: true, window: 42, text: 'e17 AXLink "Cart" press', refs: 1, truncated: false, generation: 1 }
  let staleMsg = 'e17 is no longer in the window; read it again'
  const { client } = makeFakeHelper((op) => {
    if (op === 'windows') return { ok: true, windows: [safariWindow(42, 'Amazon')] }
    if (op === 'window_info') return { ok: true, window: safariWindow(42, 'Amazon') }
    if (op === 'ax_tree') return axReply
    if (op === 'act') throw refusalFromHelper({ ok: false, error: 'stale_ref', detail: staleMsg, retryable: true, input_sent: false })
    return { ok: true }
  })
  const session = new DesktopSession({ registry: new CapabilityRegistry({ helper: client }) })
  await session.ax(alice, { window: 42 })

  // Case A: Ambiguous (two Cart links) -> must NOT retry
  axReply = { ok: true, window: 42, text: 'e42 AXLink "Cart" press\ne43 AXLink "Cart" press', refs: 2, truncated: false, generation: 1 }
  await assert.rejects(session.act(alice, { window: 42, act: 'press', target: { ref: 'e17' } }), { code: 'stale_ref' })

  // Case B: Identity drift (element mutated in place) -> must NOT retry even if unique Cart exists
  axReply = { ok: true, window: 42, text: 'e42 AXLink "Cart" press', refs: 1, truncated: false, generation: 1 }
  staleMsg = 'e17 changed since it was read: its name was "Cart" and is now "Checkout"; read it again'
  await assert.rejects(session.act(alice, { window: 42, act: 'press', target: { ref: 'e17' } }), { code: 'stale_ref' })

  // Case C: Explicit generation pin -> must NOT bypass fence
  staleMsg = 'e17 is no longer in the window; read it again'
  await assert.rejects(session.act(alice, { window: 42, act: 'press', target: { ref: 'e17' }, generation: 1 }), { code: 'stale_ref' })
})

// 4. Explicit `open --new-tab`

test('open with newTab targets existing window, infers browser from window, and verifies selected tab', async () => {
  const { client, calls } = makeFakeHelper((op, p) => {
    if (op === 'windows') return { ok: true, windows: [safariWindow(42, 'Existing Tab')] }
    if (op === 'window_info') return { ok: true, window: safariWindow(42, 'Existing Tab') }
    if (op === 'browser_info') return { ok: true, family: 'safari', running: true, pid: 100, launched: true }
    if (op === 'open_url_guard') return { ok: true }
    if (op === 'open_url') {
      assert.equal(p.new_tab, true)
      assert.equal(p.window, 42)
      assert.equal(p.bundle, 'com.apple.Safari')
      return {
        ok: true,
        window: safariWindow(42, 'Example Page'),
        reused: true,
        new_tab: true,
        tab: { index: 3, count: 3, url: 'https://example.com/item', title: 'Example Page', selected: true },
        family: 'safari',
      }
    }
    return { ok: true }
  })
  const session = new DesktopSession({
    registry: new CapabilityRegistry({ helper: client }),
    launcher: fakeLauncher,
    addressProbe: PROBE,
  })
  // Note: app is omitted and inferred cleanly from window 42!
  const res = await session.open(alice, { url: 'https://example.com/item', newTab: true, window: 42 })
  assert.equal(res.window, 42)
  assert.equal(res.newTab, true)
  assert.equal(res.reused, true)
  assert.deepEqual(res.tab, { index: 3, count: 3, url: 'https://example.com/item', title: 'Example Page', selected: true })
  assert.ok(calls.some(c => c.op === 'open_url' && c.params.new_tab === true && c.params.window === 42))
})

test('open newTab validates conflicting options and refuses cleanly when browser is not running or helper is old', async () => {
  const { client } = makeFakeHelper((op) => {
    if (op === 'browser_info') return { ok: true, family: 'safari', running: false }
    return { ok: true }
  })
  const session = new DesktopSession({
    registry: new CapabilityRegistry({ helper: client }),
    launcher: fakeLauncher,
    addressProbe: PROBE,
  })
  await assert.rejects(session.open(alice, { app: 'Safari', newTab: true }), { code: 'bad_request' })
  await assert.rejects(session.open(alice, { url: 'https://example.com/', newTab: true, reuse: false }), { code: 'bad_request' })
  await assert.rejects(session.open(alice, { url: 'https://example.com/', window: 42 }), { code: 'bad_request' })
  await assert.rejects(
    session.open(alice, { url: 'https://example.com/', newTab: true }),
    (err: unknown) => err instanceof ScreenRefusal && err.code === 'no_window' && err.detail?.reason === 'no_target_window',
  )

  // Older helper without open_url_tab capability
  const old = makeFakeHelper(() => ({ ok: true }), { open_url_tab: false })
  const oldSession = new DesktopSession({
    registry: new CapabilityRegistry({ helper: old.client }),
    launcher: fakeLauncher,
    addressProbe: PROBE,
  })
  await assert.rejects(
    oldSession.open(alice, { url: 'https://example.com/', newTab: true }),
    (err: unknown) => err instanceof ScreenRefusal && err.code === 'unavailable' && err.detail?.reason === 'open_tab_unsupported',
  )
})

test('open expect requires observe.ax when waiting on URL, heading, or dialog', async () => {
  const { client } = makeFakeHelper((op) => {
    if (op === 'browser_info') return { ok: true, family: 'safari', running: true, pid: 100, launched: true }
    return { ok: true }
  })
  const session = new DesktopSession({
    registry: new CapabilityRegistry({ helper: client }),
    policy: new PolicyEngine({
      defaultProfile: 'no_ax',
      profiles: {
        no_ax: {
          name: 'no_ax',
          effects: {
            'observe.metadata': 'allow',
            'observe.ax': 'deny',
            'observe.pixels': 'deny',
            'act.background': 'allow',
            'act.foreground': 'deny',
            'act.sensitive': 'deny',
          },
        },
      },
    }),
    launcher: fakeLauncher,
    addressProbe: PROBE,
  })
  await assert.rejects(
    session.open(alice, { url: 'https://example.com/', expect: { window: { urlContains: 'example.com' } } }),
    { code: 'policy_denied' },
  )
})
