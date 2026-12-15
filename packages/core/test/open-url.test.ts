// `open` with a `url`: the address check, the hosts a policy file protects, and the call as a session makes it,
// on a helper and a launcher that are made up. Nothing here asks a real browser, a real resolver or Launch Services.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CapabilityRegistry, HelperClient, openerMark, refusalFromHelper } from '../src/capabilities/index.ts'
import type { HelperEvent, HelperPort, HelperReply, HelperState } from '../src/capabilities/index.ts'
import { PolicyEngine, addressGroups, carriedV4, parsePolicyConfig, plainAddress, protectedHost, serializePolicyConfig } from '../src/policy/index.ts'
import type { PolicyConfig } from '../src/policy/index.ts'
import { DesktopSession, refuseHost, webAddress } from '../src/router/index.ts'
import type { AddressProbe, SessionOptions } from '../src/router/index.ts'
import { ScreenRefusal } from '../src/types.ts'
import type { AuditEntry, Caller } from '../src/types.ts'

const alice: Caller = { id: 'agent-a', name: 'Agent A', colour: '#e55' }
const bob: Caller = { id: 'agent-b', name: 'Agent B', colour: '#55e' }

/** The refusal a call ended in. A call that was not refused fails the test. */
const refusalOf = (call: Promise<unknown>): Promise<ScreenRefusal> => call.then(() => assert.fail('the call was not refused'), (e: unknown) => { assert.ok(e instanceof ScreenRefusal, String(e)); return e })
/** What a refusal is, as a caller reads it: its code, whether to send the call again, and why. */
const shape = (error: unknown): unknown[] => error instanceof ScreenRefusal ? [error.code, error.retryable, error.detail?.reason] : [String(error)]
const refused = (code: string, retryable: boolean | undefined, reason: string | undefined, more: (r: ScreenRefusal) => void = () => {}) => (error: unknown): true => {
  assert.deepEqual(shape(error), [code, retryable, reason], error instanceof Error ? error.message : String(error))
  more(error as ScreenRefusal)
  return true
}

/** This machine as the address check is told of it: its interfaces, its name, and where the names of the tests lead. */
const LEADS: Record<string, string[]> = {
  'example.com': ['198.51.100.7'], 'www.example.com': ['198.51.100.8', '2001:db8:1::8'],
  'loop.example': ['127.0.0.1'], 'loop6.example': ['::1'], 'mixed.example': ['198.51.100.7', '::1'], 'lan.example': ['192.0.2.10'],
  'meta.example': ['169.254.169.254'], 'inside.example': ['10.4.0.9'], 'inside6.example': ['2001:db8:aa::9'], 'mapped.example': ['::ffff:10.4.0.9'],
  'wiki.intranet.example': ['198.51.100.20'], 'empty.example': [],
}
/** Names whose lookup does not answer: too slow for the probe, failed, stopped. None of these says where a name leads. */
const SILENT: Record<string, () => Error> = {
  'slow.example': () => new Error('slow.example did not resolve in time'),
  'failing.example': () => Object.assign(new Error('getaddrinfo EAI_AGAIN failing.example'), { code: 'EAI_AGAIN' }),
  'stopped.example': () => new Error('resolving stopped.example was stopped'),
}
/** Every name the resolver was asked for, in order: a test counts from where it began. */
const asked: string[] = []
const PROBE: AddressProbe = {
  addresses: () => ['192.0.2.10', 'fe80::1c2d:3e4f:5a6b:7c8d%en0', '2001:db8::10', '127.0.0.1', '::1'],
  names: () => ['Harbor-Mac.local'],
  // A name the resolver does not have is refused the way Node's lookup refuses one: an error with the code ENOTFOUND.
  resolve: async name => {
    asked.push(name)
    const silent = SILENT[name]
    if (silent) throw silent()
    const found = LEADS[name]
    if (!found) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${name}`), { code: 'ENOTFOUND' })
    return found
  },
}
/** The same machine with a resolver that is down: whatever it is asked, no answer comes in time. */
const DOWN: AddressProbe = { ...PROBE, resolve: async name => { asked.push(name); throw new Error(`${name} did not resolve in time`) } }
/** The same machine on no network: its interfaces have loopback and link-local addresses, and no other. */
const OFF: AddressProbe = { ...PROBE, addresses: () => ['127.0.0.1', '::1', 'fe80::1%lo0', 'fe80::1c2d:3e4f:5a6b:7c8d%en0', '169.254.20.7'] }
const nobody = (): undefined => undefined

// The address

test('an address is read once, by the parser browsers share, and only a web address with a host and no credentials is taken', () => {
  const read = (text: string) => { const { href, host } = webAddress(text); return [href, host] }
  assert.deepEqual(read('https://example.com/a?b=1#c'), ['https://example.com/a?b=1#c', 'example.com'])
  assert.deepEqual(read('HTTP://EXAMPLE.com'), ['http://example.com/', 'example.com'], 'what the browser is given is the reading, not the text')
  assert.deepEqual(read('https://example.com./'), ['https://example.com./', 'example.com'], 'a dot at the end names the same host')
  assert.deepEqual(read('https://example.com../x'), ['https://example.com../x', 'example.com'], 'and so do two: however many dots a name ends in, the host is the name before them')
  assert.deepEqual([webAddress('http://LOCALHOST../').host, webAddress('http://app.localhost.../').host], ['localhost', 'app.localhost'])
  assert.deepEqual(read('https://example.com:8443/x'), ['https://example.com:8443/x', 'example.com'])
  assert.deepEqual(read('http://[2001:DB8::7]/'), ['http://[2001:db8::7]/', '2001:db8::7'], 'an IPv6 host is compared without its brackets')
  // Every spelling of an address is one address by the time it is checked.
  for (const text of ['http://127.0.0.1/', 'http://127.1/', 'http://0x7f.1/', 'http://2130706433/', 'http://0177.0.0.1/', 'http://127.0.0.1./']) assert.equal(webAddress(text).host, '127.0.0.1', text)
  assert.equal(webAddress('http://bücher.example/').host, 'xn--bcher-kva.example', 'a name is compared as it goes on the wire')
  assert.equal(webAddress('http://@example.com/').href, 'http://example.com/', 'an empty user name is none')

  // What is no address at all is a plain bad request.
  for (const bad of [undefined, null, 42, '', ' ', 'example.com', '/page', 'http://', 'https://exa mple.com/', ' https://example.com/', 'https://example.com/\n', 'https://example.com/a\tb', 'http://256.1.1.1/', `https://example.com/${'a'.repeat(4096)}`]) {
    assert.throws(() => webAddress(bad), refused('bad_request', false, undefined), JSON.stringify(bad))
  }
  // An address agents do not open says which kind of refusal it is.
  for (const scheme of ['file:///etc/hosts', 'javascript:alert(1)', 'data:text/html,hello', 'about:blank', 'ftp://example.com/', 'chrome://settings', 'x-apple.systempreferences:com.apple.preference', 'mailto:someone@example.com', 'ws://example.com/']) {
    assert.throws(() => webAddress(scheme), refused('bad_request', false, 'url_scheme_refused'), scheme)
  }
  // A host that is dots and nothing else names no host.
  for (const dots of ['http://./', 'http://../x', 'https://.../']) assert.throws(() => webAddress(dots), refused('bad_request', false, 'url_scheme_refused', r => assert.match(r.message, /names no host/)), dots)
  for (const withUser of ['https://user:secret@example.com/', 'https://user@example.com/', 'https://:secret@example.com/']) {
    assert.throws(() => webAddress(withUser), refused('bad_request', false, 'url_scheme_refused', r => assert.equal(r.message.includes('secret'), false, 'the refusal does not repeat the password')), withUser)
  }
})

test('this Mac is refused in every spelling, by the address and by the name, before anything is asked of a browser', async () => {
  const why = async (text: string): Promise<unknown> => {
    try { await refuseHost(webAddress(text), nobody, PROBE) } catch (error) {
      assert.ok(error instanceof ScreenRefusal, String(error))
      assert.deepEqual([error.code, error.retryable, error.detail?.reason], ['policy_denied', false, 'url_host_refused'], text)
      return error.detail?.why
    }
    return undefined
  }
  const here = [
    'http://localhost/', 'http://LOCALHOST:8080/x', 'http://localhost./', 'http://localhost../', 'http://app.localhost/', 'http://app.localhost../x', 'http://a.b.localhost:3000/',
    'http://127.0.0.1/', 'http://127.1/', 'http://0x7f.1/', 'http://2130706433/', 'http://0177.0.0.1/', 'http://127.255.255.254/', 'http://0.0.0.0/', 'http://0/',
    'http://[::1]/', 'http://[::]/', 'http://[0:0:0:0:0:0:0:1]/', 'http://[::ffff:127.0.0.1]/', 'http://[::ffff:7f00:1]/', 'http://[::127.0.0.1]/',
    // An address of one of its interfaces, and one of them inside an IPv6 address.
    'http://192.0.2.10/', 'http://[2001:db8::10]/', 'http://[2001:DB8:0:0::10]/', 'http://[::ffff:192.0.2.10]/',
    // Its own names: as it gives them, alone, and as the local network knows it.
    'http://harbor-mac.local/', 'http://HARBOR-MAC.local./', 'http://harbor-mac.local../', 'http://harbor-mac/',
    // A name that leads here, and one that leads here and elsewhere.
    'http://loop.example/', 'http://loop6.example/', 'http://mixed.example/', 'http://lan.example/',
  ]
  for (const text of here) assert.equal(await why(text), 'this_mac', text)
  for (const text of ['http://169.254.169.254/latest', 'http://169.254.0.1/', 'http://[fe80::1]/', 'http://[fe80::1c2d:3e4f:5a6b:7c8d]/', 'http://[febf::1]/', 'http://meta.example/', 'http://[::ffff:169.254.169.254]/']) {
    assert.equal(await why(text), 'link_local', text)
  }
  // Anything else is let through: another machine by name or by address, a private address nobody protected, and a
  // name that leads nowhere here (a browser may reach it another way, and one that does not opens an error page).
  for (const text of ['https://example.com/', 'https://www.example.com/', 'http://198.51.100.7/', 'http://10.4.0.9/', 'http://[2001:db8:1::8]/', 'http://[fec0::1]/', 'http://nowhere.invalid/', 'http://localhost.example.com/', 'http://harbor-mac.example/']) {
    assert.equal(await why(text), undefined, text)
  }
  // The refusal names the host and, for a name, the address that gave it away: never the rest of the address.
  const refusal = await refusalOf(refuseHost(webAddress('http://lan.example/private/path?token=abc'), nobody, PROBE))
  assert.deepEqual(refusal.detail, { reason: 'url_host_refused', host: 'lan.example', why: 'this_mac', address: '192.0.2.10' })
  assert.equal(/private|token/.test(refusal.message), false)
  // A host that is an address, or `localhost`, is judged as written: no name is looked up for it. Nor is one for
  // `localhost` or the Mac's own name with more than one dot at its end.
  asked.length = 0
  for (const text of ['http://127.0.0.1/', 'http://localhost/', 'http://localhost../', 'http://app.localhost/', 'http://app.localhost../', 'http://198.51.100.7/', 'http://harbor-mac.local/', 'http://harbor-mac.local../']) await why(text)
  assert.deepEqual(asked, [])
  // Any other name with dots at its end is looked up, and judged, as the name before them.
  assert.deepEqual([await why('http://loop.example../'), await why('http://meta.example.../'), await why('https://example.com../'), asked], ['this_mac', 'link_local', undefined, ['loop.example', 'meta.example', 'example.com']])
})

test('a lookup that did not answer opens nothing and may be sent again, and only the word that a name leads nowhere lets it through', async () => {
  const from = asked.length
  // Too slow, failed, stopped: none of them says where the name leads, so none of them lets it through.
  for (const name of Object.keys(SILENT)) {
    const refusal = await refusalOf(refuseHost(webAddress(`https://${name}/private/path?token=abc`), nobody, PROBE))
    assert.deepEqual([refusal.code, refusal.retryable, refusal.detail], ['unavailable', true, { reason: 'url_host_undecided', host: name }], name)
    // The sentence is the check's own: the lookup's words hold the name whole and are not repeated, nor is the rest of the address.
    assert.equal(refusal.message, `${name} could not be looked up, so it is not known whether it is this Mac, a link-local address or a protected host. Nothing was opened: send the same call again`)
  }
  assert.deepEqual(asked.slice(from), Object.keys(SILENT), 'each name was asked for once')
  // The resolver's own word that a name leads nowhere is an answer: as Node's lookup gives it, or as an empty list.
  // Node gives the same code when the system says so by itself, of a name it asks no resolver for: one with a part
  // longer than a part can be (63 characters), or with an empty one. This machine has an address on a network, so
  // either lets the name through.
  for (const text of ['http://nowhere.invalid/', 'http://empty.example/', `http://${'c'.repeat(64)}.example/`, 'http://a..example/']) assert.equal(await refuseHost(webAddress(text), nobody, PROBE), undefined, text)

  // With the resolver down, what is decided as it is written is decided as ever, and the resolver is not asked: an
  // address, `localhost`, the Mac's own name, a name the policy file protects by name.
  const policy = new PolicyEngine({ protectedHosts: ['intranet.example', '10.0.0.0/8'] })
  const outcome = (text: string): Promise<unknown> => refuseHost(webAddress(text), (host, addresses) => policy.protectedHost(host, addresses), DOWN)
    .then(() => 'let through', (e: unknown) => [...shape(e), (e as ScreenRefusal).detail?.why])
  const mark = asked.length
  for (const text of ['http://198.51.100.7/', 'http://[2001:db8:1::8]/']) assert.equal(await outcome(text), 'let through', text)
  for (const [text, why] of [['http://127.1/', 'this_mac'], ['http://169.254.169.254/', 'link_local'], ['http://10.4.0.9/', 'protected_host'], ['http://localhost:3000/', 'this_mac'], ['http://harbor-mac.local/', 'this_mac'], ['https://wiki.intranet.example/', 'protected_host']] as const) {
    assert.deepEqual(await outcome(text), ['policy_denied', false, 'url_host_refused', why], text)
  }
  assert.deepEqual(asked.slice(mark), [], 'none of them asks the resolver')
  // Every other name is refused as undecided, a name that leads elsewhere when the resolver is up included, and a
  // long one is clipped in the refusal as a refused host is.
  assert.deepEqual(await outcome('https://example.com/'), ['unavailable', true, 'url_host_undecided', undefined])
  const long = `${'a'.repeat(60)}.${'b'.repeat(60)}.example.com`
  const clipped = await refusalOf(refuseHost(webAddress(`https://${long}/`), nobody, DOWN))
  assert.deepEqual([clipped.detail?.host, clipped.message.includes(long), clipped.message.startsWith(`${long.slice(0, 80)}... could not be looked up`)], [`${long.slice(0, 80)}...`, false, true])

  // A name longer than a name can be (253 characters) is in no resolver: it is not asked for, and is let through as
  // a name that leads nowhere is. One of 253 is a name, and is asked for.
  const sized = (length: number): string => { const head = `${'a'.repeat(63)}.`.repeat(3), tail = '.example'; return `${head}${'b'.repeat(length - head.length - tail.length)}${tail}` }
  assert.deepEqual([sized(253).length, sized(254).length], [253, 254])
  const before = asked.length
  assert.equal(await refuseHost(webAddress(`http://${sized(254)}/`), nobody, DOWN), undefined)
  assert.deepEqual(asked.slice(before), [])
  assert.deepEqual(shape(await refusalOf(refuseHost(webAddress(`http://${sized(253)}/`), nobody, DOWN))), ['unavailable', true, 'url_host_undecided'])
  assert.deepEqual(asked.slice(before), [sized(253)])
})

test('on a machine with no address on a network the word that a name leads nowhere is no answer, and the refusal says why', async () => {
  const base = (name: string): string => `${name} could not be looked up, so it is not known whether it is this Mac, a link-local address or a protected host. Nothing was opened: send the same call again`
  const off = ' once this Mac is on a network. It has no address on one now (none beyond loopback and link-local)'
  const from = asked.length
  // Node has one code for "leads nowhere", whoever said it, and with no resolver to ask it is no resolver's word.
  // As Node's lookup gives it, and as an empty list.
  for (const name of ['nowhere.invalid', 'empty.example']) {
    const refusal = await refusalOf(refuseHost(webAddress(`https://${name}/private/path?token=abc`), nobody, OFF))
    assert.deepEqual([refusal.code, refusal.retryable, refusal.detail, refusal.message], ['unavailable', true, { reason: 'url_host_undecided', host: name, why: 'no_network' }, `${base(name)}${off}`], name)
  }
  // A lookup that did not answer there says why as well.
  for (const name of Object.keys(SILENT)) {
    const refusal = await refusalOf(refuseHost(webAddress(`https://${name}/`), nobody, OFF))
    assert.deepEqual([refusal.retryable, refusal.detail, refusal.message], [true, { reason: 'url_host_undecided', host: name, why: 'no_network' }, `${base(name)}${off}`], name)
  }
  assert.deepEqual(asked.slice(from), ['nowhere.invalid', 'empty.example', ...Object.keys(SILENT)], 'the system is asked all the same')
  // What the system has an address for is judged as ever, and so is what is decided as it is written.
  const outcome = (text: string, probe: AddressProbe = OFF): Promise<unknown> => refuseHost(webAddress(text), nobody, probe).then(() => 'let through', (e: unknown) => [...shape(e), (e as ScreenRefusal).detail?.why])
  for (const [text, why] of [['http://loop.example/', 'this_mac'], ['http://meta.example/', 'link_local'], ['http://localhost/', 'this_mac'], ['http://127.1/', 'this_mac'], ['http://169.254.20.7/', 'link_local']] as const) {
    assert.deepEqual(await outcome(text), ['policy_denied', false, 'url_host_refused', why], text)
  }
  for (const text of ['https://example.com/', 'http://198.51.100.7/']) assert.equal(await outcome(text), 'let through', text)
  // One address that is neither loopback nor link-local puts the machine on a network, in either family. An address
  // is read by its number: a loopback or a link-local one inside an IPv6 address is what it carries.
  const networks: [addresses: string[], on: boolean][] = [
    [['127.0.0.1', '192.0.2.10'], true], [['::1', '2001:db8::10'], true], [['fe80::1%lo0', 'fd00::10'], true], [['::ffff:192.0.2.10'], true],
    [[], false], [['127.0.0.1', '::1'], false], [['0.0.0.0', '::'], false], [['169.254.20.7', 'fe80::1c2d:3e4f:5a6b:7c8d%en0'], false],
    [['::ffff:127.0.0.1', '::ffff:169.254.20.7'], false], [['nonsense', ''], false],
  ]
  for (const [addresses, on] of networks) {
    const probe: AddressProbe = { ...PROBE, addresses: () => addresses }
    assert.deepEqual(await outcome('http://nowhere.invalid/', probe), on ? 'let through' : ['unavailable', true, 'url_host_undecided', 'no_network'], JSON.stringify(addresses))
  }
})

test('the refusal of a name under .local whose lookup did not answer says what to make of that, and no other name\'s does', async () => {
  // Every lookup here is made up: nothing asks the local network. A name that is not on it gets no answer at all
  // there, so its lookup can end by the wait alone, every time the call is sent.
  const base = (name: string): string => `${name} could not be looked up, so it is not known whether it is this Mac, a link-local address or a protected host. Nothing was opened: send the same call again`
  const local = '. A name under .local is asked for on the local network only, where a name that is not there gets no answer at all: if this goes on, take it that the name is not on this network'
  const said = async (text: string, probe: AddressProbe = DOWN): Promise<unknown[]> => { const refusal = await refusalOf(refuseHost(webAddress(text), nobody, probe)); return [refusal.message, refusal.retryable, refusal.detail] }
  for (const text of ['http://printer.local/', 'http://PRINTER.Local./status?x=1', 'http://printer.local../']) {
    assert.deepEqual(await said(text), [`${base('printer.local')}${local}`, true, { reason: 'url_host_undecided', host: 'printer.local' }], text)
  }
  // A lookup that failed or was stopped says the same of such a name: the sentence is about what to do if it goes on.
  const failing: AddressProbe = { ...PROBE, resolve: async name => { throw Object.assign(new Error(`getaddrinfo EAI_AGAIN ${name}`), { code: 'EAI_AGAIN' }) } }
  assert.equal((await said('http://shelf.printer.local/', failing))[0], `${base('shelf.printer.local')}${local}`)
  // A name that only has the letters in it is no such name.
  for (const name of ['printer.localx', 'notlocal', 'local', 'printer.local.example']) assert.deepEqual(await said(`http://${name}/`), [base(name), true, { reason: 'url_host_undecided', host: name }], name)
  // On a machine with no address on a network, that is what the refusal says, of this name as of any.
  assert.deepEqual(await said('http://printer.local/', { ...OFF, resolve: DOWN.resolve }),
    [`${base('printer.local')} once this Mac is on a network. It has no address on one now (none beyond loopback and link-local)`, true, { reason: 'url_host_undecided', host: 'printer.local', why: 'no_network' }])
  // A name under .local that the system has an address for is judged as any name, and the Mac's own is refused as written.
  const found: AddressProbe = { ...PROBE, resolve: async () => ['192.0.2.44'] }
  assert.equal(await refuseHost(webAddress('http://printer.local/'), nobody, found), undefined)
  assert.deepEqual(shape(await refusalOf(refuseHost(webAddress('http://harbor-mac.local/'), nobody, DOWN))), ['policy_denied', false, 'url_host_refused'])
})

test('the address helpers read every spelling of an IPv6 address', () => {
  assert.deepEqual(addressGroups('2001:db8::1'), [0x2001, 0xdb8, 0, 0, 0, 0, 0, 1])
  assert.deepEqual(addressGroups('::ffff:10.0.0.1'), [0, 0, 0, 0, 0, 0xffff, 0x0a00, 1])
  assert.deepEqual(addressGroups('::'), [0, 0, 0, 0, 0, 0, 0, 0])
  assert.deepEqual([addressGroups('10.0.0.1'), addressGroups('example.com'), addressGroups('1::2::3')], [undefined, undefined, undefined])
  assert.deepEqual([carriedV4('::ffff:7f00:1'), carriedV4('::ffff:127.0.0.1'), carriedV4('::7f00:1'), carriedV4('::1'), carriedV4('::'), carriedV4('2001:db8::7f00:1')], ['127.0.0.1', '127.0.0.1', '127.0.0.1', undefined, undefined, undefined])
  assert.deepEqual([plainAddress('[2001:DB8:0:0::10]'), plainAddress('fe80::1%en0'), plainAddress('::ffff:192.0.2.10'), plainAddress('192.0.2.10'), plainAddress('nonsense')], ['2001:db8:0:0:0:0:0:10', 'fe80:0:0:0:0:0:0:1', '192.0.2.10', '192.0.2.10', undefined])
})

// The hosts a policy file protects

test('a policy file protects hosts by name, by address and by block, and a host that cannot be read stops the file', async () => {
  const text = JSON.stringify({ protectedHosts: ['intranet.example', '10.0.0.0/8', '2001:db8:aa::/48', '198.51.100.99', 'Intranet.Example.', '10.0.0.0/8'] })
  const { config, warnings } = parsePolicyConfig(text)
  assert.deepEqual([config.protectedHosts, warnings], [['intranet.example', '10.0.0.0/8', '2001:db8:aa::/48', '198.51.100.99', 'Intranet.Example.'], []])
  const policy = new PolicyEngine(config)
  assert.deepEqual(policy.protectedHostEntries(), config.protectedHosts)
  const covered = (host: string, addresses: string[] = []) => policy.protectedHost(host, addresses)
  // A name covers itself and the names under it, in any case, and no name that merely ends in the same letters.
  assert.deepEqual([covered('intranet.example'), covered('wiki.intranet.example'), covered('WIKI.Intranet.Example.'), covered('notintranet.example'), covered('intranet.example.com')], ['intranet.example', 'intranet.example', 'intranet.example', undefined, undefined])
  // An address and a block cover an address in any spelling, and a name that leads there once it is resolved.
  assert.deepEqual([covered('10.4.0.9', ['10.4.0.9']), covered('inside.example', ['10.4.0.9']), covered('inside.example'), covered('198.51.100.99', ['198.51.100.99']), covered('198.51.100.98', ['198.51.100.98'])], ['10.0.0.0/8', '10.0.0.0/8', undefined, '198.51.100.99', undefined])
  assert.deepEqual([covered('x', ['2001:db8:aa::9']), covered('x', ['2001:db8:ab::9']), covered('x', ['::ffff:10.4.0.9']), covered('x', ['::ffff:a04:9'])], ['2001:db8:aa::/48', undefined, '10.0.0.0/8', '10.0.0.0/8'])

  // Held against an address as `refuseHost` holds them: the entry is named, the page is not.
  const by = (host: string, addresses: readonly string[]) => policy.protectedHost(host, addresses)
  const told = async (address: string) => refuseHost(webAddress(address), by, PROBE).then(() => undefined, e => (e as ScreenRefusal).detail)
  assert.deepEqual(await told('https://wiki.intranet.example/page'), { reason: 'url_host_refused', host: 'wiki.intranet.example', why: 'protected_host', rule: 'intranet.example' })
  assert.deepEqual(await told('http://10.4.0.9/'), { reason: 'url_host_refused', host: '10.4.0.9', why: 'protected_host', rule: '10.0.0.0/8' })
  assert.deepEqual(await told('http://167772169/'), { reason: 'url_host_refused', host: '10.0.0.9', why: 'protected_host', rule: '10.0.0.0/8' }, 'an address written as one number')
  assert.deepEqual(await told('http://inside.example/'), { reason: 'url_host_refused', host: 'inside.example', why: 'protected_host', rule: '10.0.0.0/8' })
  assert.deepEqual(await told('http://inside6.example/'), { reason: 'url_host_refused', host: 'inside6.example', why: 'protected_host', rule: '2001:db8:aa::/48' })
  assert.deepEqual(await told('http://mapped.example/'), { reason: 'url_host_refused', host: 'mapped.example', why: 'protected_host', rule: '10.0.0.0/8' })
  assert.deepEqual(await told('http://[::ffff:10.4.0.9]/'), { reason: 'url_host_refused', host: '::ffff:a04:9', why: 'protected_host', rule: '10.0.0.0/8' })
  assert.equal(await told('https://example.com/'), undefined)

  // The file is written back with its hosts, and one that protects none says nothing of them.
  assert.deepEqual(JSON.parse(serializePolicyConfig(config)).protectedHosts, ['10.0.0.0/8', '198.51.100.99', '2001:db8:aa::/48', 'intranet.example', 'Intranet.Example.'])
  assert.equal('protectedHosts' in JSON.parse(serializePolicyConfig({})), false)
  assert.equal('protectedHosts' in parsePolicyConfig('{}').config, false)
  assert.deepEqual(parsePolicyConfig(serializePolicyConfig(config)).config.protectedHosts?.length, 5)

  // An entry that cannot be read protects nothing, and read loosely nothing would say so: the file is refused.
  const unread: [unknown, RegExp][] = [
    ['*.example.com', /a name already covers the names under it: write example.com for \*\.example\.com/], ['.example.com', /already covers/],
    ['https://example.com', /only an address takes a \//], ['http:example.com', /host name alone/], ['example.com:8080', /host name alone/], ['user@example.com', /host name alone/], ['example.com/path', /only an address takes a \//],
    ['10.0.0.0/33', /0 to 32/], ['2001:db8::/129', /0 to 128/], ['10.0.0.0/', /leading bits/], ['10.0.0.0/8/8', /leading bits/], ['exa mple.com', /host name alone/],
    ['', /a host name, an address or a block/], ['   ', /a host name, an address or a block/], [42, /a host name, an address or a block/], [null, /a host name, an address or a block/], ['-bad-.example', /not a host name/],
  ]
  for (const [entry, message] of unread) {
    assert.throws(() => parsePolicyConfig({ protectedHosts: [entry] }), (e: unknown) => e instanceof ScreenRefusal && e.code === 'bad_config' && message.test(e.message), JSON.stringify(entry))
    assert.throws(() => new PolicyEngine({ protectedHosts: [entry as string] }), (e: unknown) => e instanceof ScreenRefusal && e.code === 'bad_config', JSON.stringify(entry))
  }
  assert.throws(() => parsePolicyConfig({ protectedHosts: 'intranet.example' }), (e: unknown) => e instanceof ScreenRefusal && e.code === 'bad_config' && /protectedHosts in the policy file is a list/.test(e.message))
  // A short or hexadecimal address is the address in full, as a browser reads it, and never a name.
  assert.deepEqual([protectedHost('10.1').name, protectedHost('10.1').block?.check('10.0.0.1'), protectedHost('0x7f.1').block?.check('127.0.0.1'), protectedHost('Wiki.Example').name], [undefined, true, true, 'wiki.example'])
})

// The call

const PERSON = { window: 10, pid: 500, bundle: 'com.apple.Safari', app: 'Safari', title: 'Start Page', frame: { x: 0, y: 30, width: 900, height: 700 }, onscreen: true, front: false }
const APPS: Record<string, string> = { Safari: 'com.apple.Safari', 'Google Chrome': 'com.google.Chrome', Notes: 'com.apple.Notes', Passwords: 'com.apple.Passwords', Ledger: 'com.example.Ledger' }
const NAMES = Object.fromEntries(Object.entries(APPS).map(([name, bundle]) => [bundle, name]))
const helperSaid = (code: string, message: string, reason: string, extra: Record<string, unknown> = {}, retryable?: boolean): ScreenRefusal =>
  refusalFromHelper({ error: code, detail: message, reason, ...extra, ...(retryable !== undefined ? { retryable } : {}) })

/** A helper that keeps what it is asked and answers for two browsers: their windows, and who opened which. */
class Browsers implements HelperPort {
  calls: { op: string; fields: Record<string, any> }[] = []
  hello: Record<string, unknown> = { helper_version: '1.0.0', grants: { ax: true, screen: true }, armed: true, locked: false, capabilities: { open_url: true, window_info: true } }
  windows: Record<string, unknown>[] = [{ ...PERSON }]
  ledger = new Map<number, string>()
  families: Record<string, string> = { 'com.apple.Safari': 'safari', 'com.google.Chrome': 'chromium' }
  running = new Set(['com.apple.Safari', 'com.google.Chrome'])
  next = 100
  /** Decides an open instead of the helper's own rule: a reply, or a thrown refusal. */
  onOpen: ((fields: Record<string, any>) => HelperReply) | undefined
  /** What happens while the helper has the open: an event it sends before it answers, as its focus watch does. */
  during: ((fields: Record<string, any>) => void) | undefined
  /** Added to the reply of an open. */
  beside: Record<string, unknown> = {}
  /** Answers the question core asks before it asks a person about a page (`open_url_guard`): nothing, or a thrown refusal. */
  onPageGuard: ((fields: Record<string, any>) => void) | undefined
  /** What the helper says when it is asked before an app is started: a thrown refusal, or nothing. Unset: it holds no start back. */
  onGuard: ((fields: Record<string, any>) => void) | undefined
  private listeners = new Set<(e: HelperEvent) => void>()
  /** An event from the helper, to everything that listens. */
  emit(event: HelperEvent): void { for (const listener of [...this.listeners]) listener(event) }

  private told(window: number): Record<string, unknown> {
    const w = this.windows.find(w => w.window === window)!
    // The helper lists a mark of the agent that opened a window, never its id.
    return this.ledger.has(window) ? { ...w, opened_by: openerMark(this.ledger.get(window)!) } : w
  }
  async request(op: string, fields: Record<string, unknown> = {}): Promise<HelperReply> {
    this.calls.push({ op, fields })
    const f = fields as Record<string, any>
    switch (op) {
      case 'hello': return this.hello
      case 'windows': return { windows: this.windows.filter(w => !f.owner_bundle || String(w.bundle).toLowerCase() === String(f.owner_bundle).toLowerCase()).map(w => this.told(Number(w.window))) }
      case 'window_info': {
        if (!this.windows.some(w => w.window === f.window)) throw helperSaid('no_window', `window ${f.window} is gone`, '')
        return { window: this.told(f.window) }
      }
      case 'browser_info': {
        const family = this.families[f.bundle]
        if (!family) throw helperSaid('failed', `a page can be opened in Safari and Safari Technology Preview, and of the Chromium family Google Chrome, Chromium, Microsoft Edge and Brave. ${f.bundle} is none of them, so nothing was sent to it`, 'browser_unsupported', {}, false)
        return { bundle: f.bundle, family, running: this.running.has(f.bundle), ...(this.running.has(f.bundle) ? { pid: 500, launched: true } : {}) }
      }
      case 'open_url_guard': this.onPageGuard?.(f); return {}
      case 'open_url': {
        this.during?.(f)
        if (this.onOpen) return this.onOpen(f)
        const family = this.families[f.bundle]!, own = [...this.ledger].filter(([w, who]) => who === f.agent.id && this.windows.find(x => x.window === w)?.bundle === f.bundle).map(([w]) => w)
        if (f.reuse !== false && own.length) return { window: this.told(own.at(-1)!), reused: true, family, ...this.beside }
        const cap = f.cap ?? 3
        if (own.length >= cap) throw helperSaid('failed', `this caller has ${cap} windows of its own open already (${own.join(', ')}), which is as many as it may have. Nothing was sent: close one of them first`, 'window_cap', { windows: own, count: cap }, false)
        const window = this.next++
        this.windows.push({ window, pid: 500, bundle: f.bundle, app: NAMES[f.bundle], title: 'Example Domain', frame: { x: 40, y: 60, width: 800, height: 600 }, onscreen: true, front: f.activate === true })
        this.ledger.set(window, f.agent.id)
        return { window: this.told(window), reused: false, family, front_restored: true, ...this.beside }
      }
      case 'launch_guard': this.onGuard?.(f); return {}
      default: return {}
    }
  }
  state(): HelperState { return { connected: true, socket: 'memory', hello: this.hello } }
  onEvent(listener: (e: HelperEvent) => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  of(op: string): Record<string, any>[] { return this.calls.filter(c => c.op === op).map(c => c.fields) }
  /** The ops that were asked, without the hello and the window reads round them. */
  asked(): string[] { return this.calls.map(c => c.op).filter(op => !['hello', 'windows', 'window_info'].includes(op)) }
}

function browsing(options: Partial<SessionOptions> & { config?: PolicyConfig; helper?: Browsers } = {}) {
  const { config, helper = new Browsers(), ...rest } = options
  const launched: string[] = [], looked: string[] = []
  const launcher = {
    bundleOf: async (app: string): Promise<string | undefined> => { looked.push(app); return APPS[app] },
    // A browser that is started shows a window of its own, which is nobody's.
    launch: async (app: string, o: { activate: boolean }) => {
      launched.push(`${app}${o.activate ? ' in front' : ''}`)
      const bundle = APPS[app]!
      if (!helper.running.has(bundle)) { helper.running.add(bundle); helper.windows.push({ ...PERSON, window: 60 + helper.windows.length, bundle, app, title: 'Start Page' }) }
    },
    isRunning: async (bundle: string) => helper.running.has(bundle),
  }
  const audit: AuditEntry[] = []
  const session = new DesktopSession({
    registry: new CapabilityRegistry({ helper }), userActive: () => false, audit: { record: e => { audit.push(e) } }, launcher, addressProbe: PROBE, openSettleMs: 0,
    ...(config ? { policy: config } : {}), ...rest,
  })
  return { helper, session, audit, launched, looked }
}

test('a page opens in a browser window of the caller\'s own, which is marked for that caller and for nobody else', async () => {
  const { helper, session, audit, launched, looked } = browsing()
  const opened = await session.open(alice, { url: 'HTTPS://Example.com/a?b=1#c' })
  const { waitedMs, ...rest } = opened
  assert.equal(typeof waitedMs, 'number')
  assert.deepEqual(rest, {
    app: 'Safari', bundle: 'com.apple.Safari', activated: false, front: false, window: 100, url: 'https://example.com/a?b=1#c', reused: false,
    windows: [{ window: 100, pid: 500, bundle: 'com.apple.Safari', app: 'Safari', title: 'Example Domain', frame: { x: 40, y: 60, width: 800, height: 600 }, onScreen: true, front: false, own: true }],
  })
  // Safari when no browser is named, found without being started, and the browser is given the address as it was read.
  assert.deepEqual([looked, launched], [['Safari'], []])
  assert.deepEqual(helper.asked(), ['browser_info', 'open_url'])
  // The apps policy hides go with the request, as with every request, so the helper refuses a hidden browser itself.
  assert.deepEqual(helper.of('open_url').map(({ hidden_bundles, ...sent }) => [sent, Array.isArray(hidden_bundles)]),
    [[{ bundle: 'com.apple.Safari', url: 'https://example.com/a?b=1#c', agent: { id: 'agent-a', name: 'Agent A', colour: '#e55' }, cap: 3, reuse: true }, true]])
  // The audit trail has the host and never the rest of the address.
  const trail = audit.filter(e => e.event === 'screen.open')
  assert.deepEqual(trail.map(e => [e.effect, e.bundle, e.detail]), [['ok', 'com.apple.Safari', { app: 'Safari', host: 'example.com', activate: false, window: 100, reused: false, front: false }]])
  assert.equal(/b=1|\/a\b/.test(JSON.stringify(audit)), false)

  // The list marks the window for the caller that opened it, and for no other, whoever listed last.
  const mine = await session.windows(alice), theirs = await session.windows(bob)
  assert.deepEqual(mine.map(w => [w.window, w.own]), [[10, undefined], [100, true]])
  assert.deepEqual(theirs.map(w => [w.window, w.own]), [[10, undefined], [100, undefined]])
  assert.deepEqual((await session.windows(alice)).map(w => w.own), [undefined, true], 'what was kept of the list for one caller is not handed to the next')
  assert.equal(JSON.stringify(theirs).includes('agent-a'), false, 'and nobody is told who opened a window that is not theirs')
  // A second client of the same helper is told the same.
  const other = new DesktopSession({ registry: new CapabilityRegistry({ helper }), userActive: () => false })
  assert.deepEqual([(await other.windows(alice)).map(w => w.own), (await other.windows(bob)).map(w => w.own)], [[undefined, true], [undefined, undefined]])
  // A window that is gone, or that the helper no longer has as anybody's, is nobody's here either.
  helper.ledger.clear()
  assert.deepEqual((await session.windows(alice)).map(w => w.own), [undefined, undefined])
})

test('a list of windows carries a mark of the agent that opened one, never its id, and the mark is compared whole', () => {
  // The SHA-256 of the id, in hexadecimal: the helper computes the same (WindowLedger.mark).
  assert.equal(openerMark('agent-a'), 'a51d7389ba2cb760d233154216317fcee00e2065e3dc42efacfebbc8a53b6ef0')
  assert.equal(openerMark('Agent "B"\n'), '2849cfbe9e343bf436f9bdab020c205d12c4a649d231b785b415d09b2c989b48')
  // Two ids that a list would shorten to the same text are two marks.
  const long = 'session-0123456789-'.repeat(3)
  assert.notEqual(openerMark(`${long}agent-a`), openerMark(`${long}agent-b`))
  const client = new HelperClient(new Browsers())
  const frame = { x: 0, y: 0, width: 400, height: 300 }
  client.windowTold({ window: 5, frame, opened_by: openerMark('agent-a') })
  assert.deepEqual([client.opened(5, 'agent-a'), client.opened(5, 'agent-b'), client.opened(6, 'agent-a')], [true, false, false])
  // An id listed as it is, by whatever answers in the helper's place, marks nothing: only the mark is compared.
  client.windowTold({ window: 5, frame, opened_by: 'agent-a' })
  assert.equal(client.opened(5, 'agent-a'), false)
  // What the helper says of a window last is what holds.
  client.windowTold({ window: 5, frame, opened_by: openerMark('agent-a') })
  client.windowTold({ window: 5, frame })
  assert.equal(client.opened(5, 'agent-a'), false)
})

test('the next page goes into the window the caller has, a new one is asked for by name, and the cap is the session\'s', async () => {
  const { helper, session } = browsing({ ownWindows: 2 })
  assert.equal((await session.open(alice, { url: 'https://example.com/1' })).window, 100)
  const again = await session.open(alice, { url: 'https://example.com/2' })
  assert.deepEqual([again.window, again.reused, again.windows.map(w => w.own)], [100, true, [true]])
  assert.deepEqual([(await session.open(alice, { url: 'https://example.com/3', reuse: false })).window, helper.of('open_url').map(f => [f.reuse, f.cap])], [101, [[true, 2], [true, 2], [false, 2]]])
  // One more than the session lets a caller have is refused with what frees a place, and nothing is sent.
  await assert.rejects(session.open(alice, { url: 'https://example.com/4', reuse: false }), refused('unavailable', false, 'window_cap', r => {
    assert.deepEqual([r.detail?.windows, r.detail?.count], [[100, 101], 2])
    assert.match(r.message, /close one of them first/)
  }))
  // Another caller has places of its own, and another browser is another window.
  assert.equal((await session.open(bob, { url: 'https://example.com/5' })).window, 102)
  assert.equal((await session.open(alice, { url: 'https://example.com/6', app: 'Google Chrome' })).reused, false)
  // The cap is a whole number from 1 to 64, whatever it is given.
  for (const [given, sent] of [[undefined, 3], [1, 1], [64, 64], [0, 1], [500, 64], [2.9, 2], [Number.NaN, 3]] as const) {
    const made = browsing({ ...(given !== undefined ? { ownWindows: given } : {}) })
    await made.session.open(alice, { url: 'https://example.com/' })
    assert.equal(made.helper.of('open_url')[0]!.cap, sent, String(given))
  }
  // `reuse` is a boolean, and it belongs to a page.
  await assert.rejects(session.open(alice, { url: 'https://example.com/', reuse: 'no' as unknown as boolean }), refused('bad_request', undefined, undefined))
  await assert.rejects(session.open(alice, { app: 'Safari', reuse: false }), refused('bad_request', undefined, undefined, r => assert.match(r.message, /reuse goes with url/)))
})

test('an address that is not opened asks nothing of the helper, of Launch Services or of a person', async () => {
  const asks: string[] = []
  const { helper, session, audit, launched, looked } = browsing({
    config: { bundles: { 'com.apple.Safari': 'prompt' }, protectedHosts: ['intranet.example', '10.0.0.0/8'] },
    approvals: { requestApproval: async request => { asks.push(request.targetDescription ?? ''); return { approved: true } } },
  })
  const nothing = () => assert.deepEqual([helper.asked(), looked, launched, asks], [[], [], [], []])
  for (const [url, reason] of [['file:///etc/hosts', 'url_scheme_refused'], ['javascript:alert(1)', 'url_scheme_refused'], ['https://user:pw@example.com/', 'url_scheme_refused'], ['example.com', undefined], ['', undefined]] as const) {
    await assert.rejects(session.open(alice, { url }), refused('bad_request', false, reason), url)
    nothing()
  }
  // A host that is refused as it is written: nothing at all was asked.
  for (const [url, why] of [['http://localhost:3000/', 'this_mac'], ['http://127.1/', 'this_mac'], ['http://169.254.169.254/', 'link_local'], ['https://wiki.intranet.example/x', 'protected_host']] as const) {
    await assert.rejects(session.open(alice, { url }), refused('policy_denied', false, 'url_host_refused', r => assert.equal(r.detail?.why, why)), url)
    nothing()
  }
  // A name that is refused by where it leads. It is looked up only once policy has not refused the call for the
  // browser, so Launch Services has said which app the browser is by then, which is a read on this Mac. The
  // helper and a person are not asked, and nothing is started.
  for (const [url, why] of [['http://lan.example/', 'this_mac'], ['http://inside.example/', 'protected_host']] as const) {
    await assert.rejects(session.open(alice, { url }), refused('policy_denied', false, 'url_host_refused', r => assert.equal(r.detail?.why, why)), url)
    assert.deepEqual([helper.asked(), looked.splice(0), launched, asks], [[], ['Safari'], [], []], url)
  }
  // The refusal of a host is on the audit trail, with the host alone.
  const trail = audit.filter(e => e.event === 'screen.open')
  assert.deepEqual(trail.map(e => [e.effect, (e.detail as { host?: string }).host]), [['refused', 'localhost'], ['refused', '127.0.0.1'], ['refused', '169.254.169.254'], ['refused', 'wiki.intranet.example'], ['refused', 'lan.example'], ['refused', 'inside.example']])
  assert.equal(JSON.stringify(trail).includes('/x'), false)
  // An app name that is none is refused before the address is looked up, as it is without a page.
  await assert.rejects(session.open(alice, { url: 'https://example.com/', app: '-b com.apple.Terminal' }), refused('bad_request', undefined, undefined))
  nothing()
  // A page that is opened asks a person once, about the host and the browser, and nothing else of the address.
  assert.equal((await session.open(alice, { url: 'https://example.com/secret/path?token=abc' })).window, 100)
  assert.deepEqual(asks, ['open example.com in Safari'])
})

test('a call that policy refuses asks for no name, and a name is asked for once, before the helper and before a person', async () => {
  const asks: [sentence: string, lookups: string[]][] = []
  const from = asked.length
  const lookups = (): string[] => asked.slice(from)
  const { helper, session, launched } = browsing({
    config: { bundles: { 'com.example.Ledger': 'look', 'com.google.Chrome': 'prompt' }, callers: { 'agent-b': 'readonly' }, protectedHosts: ['intranet.example'] },
    approvals: { requestApproval: async request => { asks.push([request.targetDescription ?? '', lookups()]); return { approved: true } } },
  })
  // The browser is hidden from the caller, or is one it may only look at: the rule for that app refuses the call,
  // and a call that is refused has sent nothing anywhere, the name of its host included.
  await assert.rejects(session.open(alice, { url: 'https://example.com/', app: 'Passwords' }), refused('hidden_app', undefined, undefined))
  await assert.rejects(session.open(alice, { url: 'https://example.com/', app: 'Ledger' }), (e: unknown) => e instanceof ScreenRefusal && e.code === 'look_only')
  // A profile that lets its caller act on nothing refuses whatever the app is, before the app or the name is looked up.
  await assert.rejects(session.open(bob, { url: 'https://example.com/' }), (e: unknown) => e instanceof ScreenRefusal && e.code === 'policy_denied' && e.detail?.reason === undefined)
  // So does an app that is not installed, and a name the policy file protects by name, which needs no lookup.
  await assert.rejects(session.open(alice, { url: 'https://example.com/', app: 'Ferry Browser' }), refused('unavailable', undefined, 'no_such_app'))
  await assert.rejects(session.open(alice, { url: 'https://wiki.intranet.example/' }), refused('policy_denied', false, 'url_host_refused'))
  assert.deepEqual([lookups(), helper.asked(), asks, launched], [[], [], [], []])
  // A browser that takes a person's yes, where somebody can be asked: the name was asked for by the time they are,
  // once, and a name that is refused by where it leads never reaches them or the helper.
  await assert.rejects(session.open(alice, { url: 'http://lan.example/', app: 'Google Chrome' }), refused('policy_denied', false, 'url_host_refused'))
  assert.deepEqual([lookups(), helper.asked(), asks], [['lan.example'], [], []])
  assert.equal((await session.open(alice, { url: 'https://example.com/a', app: 'Google Chrome' })).window, 100)
  assert.deepEqual([lookups(), helper.asked(), asks], [['lan.example', 'example.com'], ['browser_info', 'open_url'], [['open example.com in Google Chrome', ['lan.example', 'example.com']]]])
  // An app no page opens in is still told so by the helper after the name was judged, as before.
  await assert.rejects(session.open(alice, { url: 'https://www.example.com/', app: 'Notes' }), refused('unavailable', false, 'browser_unsupported'))
  assert.deepEqual(lookups().slice(2), ['www.example.com'])
  // A browser that takes a person's yes where nothing is set up to ask, as under the stock command line and server:
  // nobody can approve the call, so policy refuses it for certain. It is refused as an act on that browser is,
  // before the name is asked for and before the helper is asked what the app is.
  const unasked = browsing({ config: { bundles: { 'com.google.Chrome': 'prompt' } } })
  const mark = asked.length
  for (const activate of [false, true]) {
    await assert.rejects(unasked.session.open(alice, { url: 'https://www.example.com/', app: 'Google Chrome', activate }), (e: unknown) => e instanceof ScreenRefusal && e.code === 'approval_unavailable', String(activate))
  }
  assert.deepEqual([asked.slice(mark), unasked.helper.asked(), unasked.launched, unasked.looked], [[], [], [], ['Google Chrome', 'Google Chrome']])
  // The refusal is on the audit trail as the one of any act that nobody could approve, and the trail has no line of an open.
  assert.deepEqual(unasked.audit.filter(e => e.event === 'policy.decision' && e.effect === 'deny').map(e => [e.bundle, e.actionClass, (e.detail as { code?: string }).code]),
    [['com.google.Chrome', 'act.background', 'approval_unavailable'], ['com.google.Chrome', 'act.foreground', 'approval_unavailable']])
  assert.deepEqual(unasked.audit.filter(e => e.event === 'screen.open'), [])
  // In a browser of the same session that needs no yes, the name is asked for and the page is opened.
  assert.equal((await unasked.session.open(alice, { url: 'https://www.example.com/' })).window, 100)
  assert.deepEqual([asked.slice(mark), unasked.helper.asked()], [['www.example.com'], ['browser_info', 'open_url']])
})

test('a name whose lookup did not answer is refused to the caller as one to send again, and an address is opened all the same', async () => {
  const asks: string[] = []
  const { helper, session, audit, launched, looked } = browsing({
    config: { bundles: { 'com.apple.Safari': 'prompt' } },
    approvals: { requestApproval: async request => { asks.push(request.targetDescription ?? ''); return { approved: true } } },
  })
  for (const name of Object.keys(SILENT)) {
    await assert.rejects(session.open(alice, { url: `https://${name}/private?token=abc` }), refused('unavailable', true, 'url_host_undecided', r => assert.equal(r.detail?.host, name)), name)
  }
  // Nothing was asked of the helper or of a person and nothing was started. The trail has each, with the host alone.
  assert.deepEqual([helper.asked(), asks, launched, looked], [[], [], [], ['Safari', 'Safari', 'Safari']])
  assert.deepEqual(audit.filter(e => e.event === 'screen.open').map(e => [e.effect, e.reason, e.detail]),
    Object.keys(SILENT).map(name => ['refused', 'unavailable: url_host_undecided', { app: 'Safari', host: name, activate: false }]))
  assert.equal(/private|token/.test(JSON.stringify(audit)), false)
  // With the resolver down an address is opened as ever, since nothing is looked up for one, and a name is not.
  const down = browsing({ addressProbe: DOWN })
  const mark = asked.length
  assert.equal((await down.session.open(alice, { url: 'http://198.51.100.7/page' })).window, 100)
  assert.deepEqual(asked.slice(mark), [])
  await assert.rejects(down.session.open(alice, { url: 'https://example.com/' }), refused('unavailable', true, 'url_host_undecided'))
  assert.deepEqual([down.helper.of('open_url').length, asked.slice(mark)], [1, ['example.com']])
  // On a Mac with no address on a network, a name the system says does not exist is refused the same way, and the
  // refusal says why. On a Mac that has one, such a name is opened as ever.
  const off = browsing({ addressProbe: OFF })
  await assert.rejects(off.session.open(alice, { url: 'http://nowhere.invalid/private?token=abc' }), refused('unavailable', true, 'url_host_undecided', r => assert.deepEqual([r.detail?.why, r.detail?.host], ['no_network', 'nowhere.invalid'])))
  assert.deepEqual([off.helper.of('open_url').length, off.audit.filter(e => e.event === 'screen.open').map(e => [e.effect, e.reason, e.detail])],
    [0, [['refused', 'unavailable: url_host_undecided', { app: 'Safari', host: 'nowhere.invalid', activate: false }]]])
  assert.equal((await browsing().session.open(alice, { url: 'http://nowhere.invalid/' })).window, 100)
})

test('a person is shown a long host by its two ends with what lies between them, and a line of the trail holds it to 512 bytes', async () => {
  const asks: string[] = []
  const { helper, session, audit } = browsing({
    config: { bundles: { 'com.apple.Safari': 'prompt' }, protectedHosts: ['intranet.example'] },
    approvals: { requestApproval: async request => { asks.push(request.targetDescription ?? ''); return { approved: true } } },
  })
  // A host of 96 characters is a sentence a person reads whole. One more, and the middle is counted and left out.
  const sized = (length: number): string => { const tail = '.example.com'; return `${'a'.repeat(40)}.${'b'.repeat(length - 41 - tail.length)}${tail}` }
  for (const length of [96, 97]) await session.open(alice, { url: `https://${sized(length)}/` })
  assert.deepEqual(asks.splice(0), [`open ${sized(96)} in Safari`, `open ${sized(97).slice(0, 32)}...(17 more characters)...${sized(97).slice(-48)} in Safari`])
  // An address may hold a host far longer than a name can be. The start of this one reads like one site, and its
  // end, which says whose name it is, is another: the person is shown both, and how much they were not shown.
  const host = `account.bank.example.${`${'a'.repeat(59)}.`.repeat(65)}shop.example`
  assert.equal(host.length, 3933)
  audit.length = 0
  assert.equal((await session.open(alice, { url: `https://${host}/secret/path?token=abc`, reuse: false })).reused, false)
  assert.deepEqual(asks.splice(0), [`open account.bank.example.aaaaaaaaaaa...(3853 more characters)...${'a'.repeat(35)}.shop.example in Safari`])
  // The trail: the line of the open keeps the first 512 bytes and says how many it left out, and no line holds the host whole.
  const held = { host: host.slice(0, 512), hostLeft: host.length - 512 }
  assert.deepEqual(audit.filter(e => e.event === 'screen.open').map(e => [e.effect, (e.detail as Record<string, unknown>).host, (e.detail as Record<string, unknown>).hostLeft]), [['ok', held.host, held.hostLeft]])
  assert.deepEqual([JSON.stringify(audit).includes(host), audit.every(e => JSON.stringify(e).length < 1200)], [false, true])
  // The same on the line of a host that is refused, and on the line of an open the helper refused.
  audit.length = 0
  await assert.rejects(session.open(alice, { url: `https://${host}.intranet.example/` }), refused('policy_denied', false, 'url_host_refused', r => assert.equal(r.detail?.host, `${host.slice(0, 80)}...`)))
  helper.onOpen = () => { throw helperSaid('locked', 'the screen is locked or asleep', 'locked', {}, true) }
  await assert.rejects(session.open(alice, { url: `https://${host}/` }), refused('locked', true, 'locked'))
  assert.deepEqual(audit.filter(e => e.event === 'screen.open').map(e => [e.effect, e.detail]), [
    ['refused', { app: 'Safari', host: held.host, hostLeft: host.length + '.intranet.example'.length - 512, activate: false }],
    ['refused', { app: 'Safari', ...held, activate: false }],
  ])
  assert.equal(audit.every(e => JSON.stringify(e).length < 1200), true)
})

test('a stop comes before everything, and a helper that cannot open a page says so before anything is looked up', async () => {
  const stopped = browsing()
  stopped.helper.hello = { ...stopped.helper.hello, armed: false }
  await assert.rejects(stopped.session.open(alice, { url: 'https://example.com/' }), refused('stopped', false, 'all_stopped'))
  assert.deepEqual([stopped.helper.asked(), stopped.looked, stopped.launched], [[], [], []])
  // A helper from before the op would answer `unknown op` after a person was asked: it is refused first.
  const old = browsing()
  old.helper.hello = { ...old.helper.hello, helper_version: '0.2.4', capabilities: { window_info: true } }
  await assert.rejects(old.session.open(alice, { url: 'https://example.com/' }), refused('unavailable', false, 'open_url_unsupported', r => {
    assert.equal(r.detail?.helperVersion, '0.2.4')
    assert.match(r.message, /update the app/)
  }))
  assert.deepEqual([old.helper.asked(), old.looked, old.launched], [[], [], []])
  // No helper at all: a page is not opened through Launch Services instead.
  const without = new DesktopSession({ registry: new CapabilityRegistry({}), launcher: { bundleOf: async () => { throw new Error('asked') }, launch: async () => { throw new Error('started') } }, addressProbe: PROBE })
  await assert.rejects(without.open(alice, { url: 'https://example.com/' }), refused('unavailable', false, 'open_url_unsupported'))
})

test('a screen that is locked is said as that, from the start and when it locks while a person is asked', async () => {
  const locked = browsing()
  locked.helper.hello = { ...locked.helper.hello, locked: true }
  await assert.rejects(locked.session.open(alice, { url: 'https://example.com/' }), refused('locked', true, 'locked'))
  assert.deepEqual([locked.helper.asked(), locked.looked, locked.launched], [[], [], []])
  // It locks while the person has the question in front of them: their yes sends nothing, and the refusal is the
  // same one, which says the call may be sent again.
  const helper = new Browsers()
  const asks: string[] = []
  const { session, launched, audit } = browsing({
    helper, config: { bundles: { 'com.apple.Safari': 'prompt' } },
    approvals: { requestApproval: async request => { asks.push(request.targetDescription ?? ''); helper.hello = { ...helper.hello, locked: true }; return { approved: true } } },
  })
  await assert.rejects(session.open(alice, { url: 'https://example.com/' }), refused('locked', true, 'locked'))
  assert.deepEqual([asks, helper.asked(), launched], [['open example.com in Safari'], ['browser_info'], []])
  // And a browser that would have been started for the page is not started.
  helper.running.delete('com.apple.Safari')
  helper.hello = { ...helper.hello, locked: false }
  await assert.rejects(session.open(alice, { url: 'https://example.com/' }), refused('locked', true, 'locked'))
  assert.deepEqual([asks.length, helper.asked(), launched], [2, ['browser_info', 'browser_info'], []])
  // What a person said yes to and what became of it are both on the audit trail.
  assert.deepEqual(audit.filter(e => e.event === 'screen.open').map(e => [e.effect, e.reason, e.detail]),
    [['refused', 'locked: locked', { app: 'Safari', host: 'example.com', activate: false }], ['refused', 'locked: locked', { app: 'Safari', host: 'example.com', activate: false }]])
})

test('a browser that cannot be asked for a window is refused with the ones that can, before a person is asked', async () => {
  const asks: string[] = []
  const { helper, session, launched } = browsing({
    config: { bundles: { 'com.apple.Notes': 'prompt', 'com.example.Ledger': 'look' } },
    approvals: { requestApproval: async request => { asks.push(request.targetDescription ?? ''); return { approved: true } } },
  })
  await assert.rejects(session.open(alice, { url: 'https://example.com/', app: 'Notes' }), refused('unavailable', false, 'browser_unsupported', r => assert.match(r.message, /Safari and Safari Technology Preview.*Google Chrome, Chromium, Microsoft Edge and Brave/)))
  assert.deepEqual([helper.asked(), asks, launched], [['browser_info'], [], []])
  // An app policy keeps the caller out of is refused as any act on it is, and the helper is not asked what it is.
  await assert.rejects(session.open(alice, { url: 'https://example.com/', app: 'Passwords' }), refused('hidden_app', undefined, undefined))
  await assert.rejects(session.open(alice, { url: 'https://example.com/', app: 'Ledger' }), (e: unknown) => e instanceof ScreenRefusal && e.code === 'look_only')
  assert.deepEqual([helper.asked(), asks, launched], [['browser_info'], [], []])
  // And one that is not installed is refused as `open` refuses any app.
  await assert.rejects(session.open(alice, { url: 'https://example.com/', app: 'Ferry Browser' }), refused('unavailable', undefined, 'no_such_app'))
  // A person who says no is the end of it: nothing is sent to the browser.
  const denied = browsing({ config: { bundles: { 'com.apple.Safari': 'prompt' } }, approvals: { requestApproval: async () => ({ approved: false }) } })
  await assert.rejects(denied.session.open(alice, { url: 'https://example.com/' }), (e: unknown) => e instanceof ScreenRefusal && e.code === 'approval_denied')
  assert.deepEqual(denied.helper.asked(), ['browser_info'])
})

test('an agent that holds the foreground is asked about before a person is, so a page that waits for the hold asks nobody', async () => {
  const HELD = helperSaid('not_leased', '"Agent B" holds the foreground, and Google Chrome comes in front of every app for a moment when it makes a window, which would take the keyboard there. Nothing was sent: try again once the foreground is released', 'foreground_held', { app: 'Google Chrome', held_by: 'agent-b', held_by_name: 'Agent B' }, true)
  const ASK: PolicyConfig = { bundles: { 'com.google.Chrome': 'prompt', 'com.apple.Safari': 'prompt' } }
  /** A helper that answers the question, a hold that refuses a page until it is over, and a person who says yes. */
  const guarded = (options: { config?: PolicyConfig; answers?: boolean } & Partial<SessionOptions> = {}) => {
    const { config, answers = true, ...rest } = options
    const helper = new Browsers()
    if (answers) helper.hello = { ...helper.hello, capabilities: { open_url: true, window_info: true, open_url_guard: true } }
    const asks: string[] = []
    let held = true
    // The helper refuses for the hold wherever it is asked: at the question, and at the open itself.
    helper.onPageGuard = () => { if (held) throw HELD }
    helper.during = () => { if (held) throw HELD }
    const made = browsing({ helper, ...(config ? { config } : {}), approvals: { requestApproval: async request => { asks.push(request.targetDescription ?? ''); return { approved: true } } }, ...rest })
    return { ...made, helper, asks, release: () => { held = false } }
  }
  const page = { url: 'https://example.com/a?b=1', app: 'Google Chrome' }
  const trail = (audit: AuditEntry[]) => audit.filter(e => e.event === 'screen.open').map(e => [e.effect, e.reason, e.bundle, e.detail])

  // Where policy says to ask a person, the helper is asked about the hold first. What it refuses is refused as the
  // open itself would refuse it, and is on the trail as any page that was not opened. Nobody was asked.
  const waiting = guarded({ config: ASK })
  const busy = await refusalOf(waiting.session.open(alice, page))
  assert.deepEqual([busy.code, busy.retryable, busy.detail?.reason, busy.detail?.holder, busy.detail?.holderId, busy.detail?.app], ['busy', true, 'foreground_held', 'Agent B', 'agent-b', 'Google Chrome'])
  assert.deepEqual([waiting.asks, waiting.helper.asked(), waiting.launched], [[], ['browser_info', 'open_url_guard'], []])
  // What goes with the question: the browser, who asks, and whether a window of theirs may take the page. No address.
  assert.deepEqual(waiting.helper.of('open_url_guard').map(({ hidden_bundles, visible_bundles, ...sent }) => sent),
    [{ bundle: 'com.google.Chrome', app: 'Google Chrome', agent: { id: 'agent-a', name: 'Agent A' }, reuse: true }])
  assert.equal(JSON.stringify(waiting.helper.of('open_url_guard')).includes('example.com'), false)
  assert.deepEqual(trail(waiting.audit), [['refused', 'busy: foreground_held', 'com.google.Chrome', { app: 'Google Chrome', host: 'example.com', activate: false }]])
  // However often the call is sent again while the hold stands, the person is asked nothing.
  for (let again = 0; again < 3; again++) await assert.rejects(waiting.session.open(alice, page), refused('busy', true, 'foreground_held'))
  assert.deepEqual([waiting.asks, waiting.helper.of('open_url_guard').length, waiting.helper.of('open_url').length, trail(waiting.audit).length], [[], 4, 0, 4])
  // Once the hold is over they are asked, once, and the page goes out.
  waiting.release()
  const opened = await waiting.session.open(alice, page)
  assert.deepEqual([opened.window, waiting.asks, waiting.helper.asked().slice(-3)], [100, ['open example.com in Google Chrome'], ['browser_info', 'open_url_guard', 'open_url']])

  // A page that asks for a new window says so in the question, and so does one that is to come forward. With
  // activate the call is refused there and then: nobody is asked, and no lease is asked for.
  const fresh = guarded({ config: ASK })
  await assert.rejects(fresh.session.open(alice, { ...page, reuse: false }), refused('busy', true, 'foreground_held'))
  await assert.rejects(fresh.session.open(alice, { ...page, activate: true }), refused('busy', true, 'foreground_held'))
  assert.deepEqual(fresh.helper.of('open_url_guard').map(({ reuse, activate }) => [reuse, activate]), [[false, undefined], [true, true]])
  assert.deepEqual([fresh.asks, fresh.helper.asked(), fresh.launched], [[], ['browser_info', 'open_url_guard', 'browser_info', 'open_url_guard'], []])
  assert.deepEqual(trail(fresh.audit).map(([effect, reason, , detail]) => [effect, reason, (detail as { activate?: boolean }).activate]), [['refused', 'busy: foreground_held', false], ['refused', 'busy: foreground_held', true]])
  await fresh.session.close()

  // A browser that would have been started for the page is not started, and the question names it as the caller did.
  // This helper answers the page's question alone. One that answers before a start too is asked that first: the
  // next test.
  const cold = guarded({ config: ASK })
  cold.helper.running.delete('com.apple.Safari')
  await assert.rejects(cold.session.open(alice, { url: 'https://example.com/' }), refused('busy', true, 'foreground_held'))
  assert.deepEqual([cold.asks, cold.launched, cold.helper.asked(), cold.helper.of('open_url_guard')[0]!.app], [[], [], ['browser_info', 'open_url_guard'], 'Safari'])

  // Where policy asks nobody there is nobody to spare: the helper is not asked twice, and the open refuses as ever.
  const free = guarded()
  await assert.rejects(free.session.open(alice, page), refused('busy', true, 'foreground_held'))
  assert.deepEqual([free.asks, free.helper.asked()], [[], ['browser_info', 'open_url']])
  // Nor is a helper asked that does not say it answers the question: the person is asked, and the open refuses.
  const old = guarded({ config: ASK, answers: false })
  await assert.rejects(old.session.open(alice, page), refused('busy', true, 'foreground_held'))
  assert.deepEqual([old.asks, old.helper.asked()], [['open example.com in Google Chrome'], ['browser_info', 'open_url']])

  // Whatever else the helper refuses there is the call's refusal, with nobody asked: an app it hides, a stop.
  const hidden = guarded({ config: ASK })
  hidden.helper.onPageGuard = () => { throw helperSaid('hidden_app', 'com.google.Chrome is hidden from agents', '') }
  await assert.rejects(hidden.session.open(alice, page), refused('hidden_app', undefined, ''))
  assert.deepEqual([hidden.asks, hidden.helper.of('open_url'), trail(hidden.audit).map(([effect]) => effect)], [[], [], ['refused']])
  // A hold that begins while the person has the question is the open's to refuse, after their yes: the helper's
  // own check is the one that counts, and the next call asks nobody again.
  const late = guarded({ config: ASK })
  late.helper.onPageGuard = undefined
  await assert.rejects(late.session.open(alice, page), refused('busy', true, 'foreground_held'))
  late.helper.onPageGuard = () => { throw HELD }
  await assert.rejects(late.session.open(alice, page), refused('busy', true, 'foreground_held'))
  assert.deepEqual([late.asks, late.helper.asked()], [['open example.com in Google Chrome'], ['browser_info', 'open_url_guard', 'open_url', 'browser_info', 'open_url_guard']])
})

test('a browser that would not be started is refused before a person is asked, by the question that is asked before the start', async () => {
  const ASK: PolicyConfig = { bundles: { 'com.google.Chrome': 'prompt', 'com.apple.Safari': 'prompt' } }
  /** The helper's refusal of a start under another agent's hold, as it says it for a page. */
  const noStart = (bundle: string): ScreenRefusal => helperSaid('not_leased',
    `"Agent B" holds the foreground, and ${NAMES[bundle]} is not running: an app that starts can come in front and take the keyboard, and nothing watches for that while the foreground is held. Nothing was started and nothing was sent: try again once the foreground is released`,
    'foreground_held', { app: NAMES[bundle], held_by: 'agent-b', held_by_name: 'Agent B' }, true)
  /** Neither browser runs, the helper says which questions it answers, and a person who is asked says yes. */
  const cold = (options: { ask?: boolean; capabilities?: Record<string, boolean> } = {}) => {
    const helper = new Browsers()
    helper.hello = { ...helper.hello, capabilities: { open_url: true, window_info: true, ...(options.capabilities ?? { open_url_guard: true, launch_guard: true }) } }
    helper.running.clear()
    const asks: string[] = []
    const made = browsing({ helper, ...(options.ask === false ? {} : { config: ASK }), approvals: { requestApproval: async request => { asks.push(request.targetDescription ?? ''); return { approved: true } } } })
    return { ...made, helper, asks }
  }
  const page = { url: 'https://example.com/a?b=1', app: 'Google Chrome' }
  const trail = (audit: AuditEntry[]) => audit.filter(e => e.event === 'screen.open').map(e => [e.effect, e.reason, e.detail])

  // Where policy says to ask a person, the start is asked about before they are, by the question that is asked
  // again right before the start. Under a hold nothing is started: the call is refused as the start would refuse
  // it, it is on the trail as any page that was not opened, and nobody was asked.
  const held = cold()
  held.helper.onGuard = f => { throw noStart(f.bundle) }
  const busy = await refusalOf(held.session.open(alice, page))
  assert.deepEqual([busy.code, busy.retryable, busy.detail?.reason, busy.detail?.holder, busy.detail?.holderId, busy.detail?.app], ['busy', true, 'foreground_held', 'Agent B', 'agent-b', 'Google Chrome'])
  assert.match(busy.message, /Google Chrome is not running.*Nothing was started and nothing was sent: try again once the foreground is released$/)
  assert.deepEqual([held.asks, held.launched, held.helper.asked()], [[], [], ['browser_info', 'launch_guard']])
  assert.deepEqual(held.helper.of('launch_guard').map(({ hidden_bundles, visible_bundles, ...sent }) => sent),
    [{ bundle: 'com.google.Chrome', app: 'Google Chrome', agent: { id: 'agent-a', name: 'Agent A' }, page: true }])
  assert.deepEqual(trail(held.audit), [['refused', 'busy: foreground_held', { app: 'Google Chrome', host: 'example.com', activate: false }]])
  // However often the call is sent again while the hold stands, the person is asked nothing and nothing is started.
  for (let again = 0; again < 3; again++) await assert.rejects(held.session.open(alice, page), refused('busy', true, 'foreground_held'))
  assert.deepEqual([held.asks, held.launched, held.helper.of('launch_guard').length, held.helper.of('open_url_guard').length, held.helper.of('open_url').length], [[], [], 4, 0, 0])
  // The Safari family too. The page's own question lets a new window through there while that browser is not the
  // app in front, as one that is not running is not. The start is refused under any hold.
  await assert.rejects(held.session.open(alice, { url: 'https://example.com/' }), refused('busy', true, 'foreground_held', r => assert.equal(r.detail?.app, 'Safari')))
  assert.deepEqual([held.asks, held.launched, held.helper.of('open_url_guard').length], [[], [], 0])
  // Once the hold is over the person is asked, once, and the browser is started for the page. The start was asked
  // about twice by then: before the person, and right before the start, which is the one that counts.
  held.helper.onGuard = undefined
  const opened = await held.session.open(alice, page)
  assert.deepEqual([opened.started, opened.window, held.asks, held.launched], [true, 100, ['open example.com in Google Chrome'], ['Google Chrome']])
  assert.deepEqual(held.helper.asked().slice(-5), ['browser_info', 'launch_guard', 'open_url_guard', 'launch_guard', 'open_url'])

  // A hold that begins while the person has the question is the start's own to refuse, after their yes. Nothing
  // is started, and the next call asks nobody again.
  const late = cold()
  let times = 0
  late.helper.onGuard = f => { if (++times !== 1) throw noStart(f.bundle) }
  await assert.rejects(late.session.open(alice, page), refused('busy', true, 'foreground_held'))
  await assert.rejects(late.session.open(alice, page), refused('busy', true, 'foreground_held'))
  assert.deepEqual([late.asks, late.launched, late.helper.asked()],
    [['open example.com in Google Chrome'], [], ['browser_info', 'launch_guard', 'open_url_guard', 'launch_guard', 'browser_info', 'launch_guard']])

  // The same question says that a Chromium-family browser is not started for a page while the person is using the
  // Mac. That refuses the call before anybody is asked too: they are not asked about a browser that would not be started.
  const typing = cold()
  typing.helper.onGuard = () => { throw helperSaid('user_active', 'The user is using the Mac, and Google Chrome comes in front of every app for a moment when it makes a window. Nothing was sent: try again after 5 seconds without user input', '', { app: 'Google Chrome' }, true) }
  await assert.rejects(typing.session.open(alice, page), refused('user_active', true, '', r => assert.equal('started' in (r.detail ?? {}), false)))
  assert.deepEqual([typing.asks, typing.launched, typing.helper.asked(), trail(typing.audit).map(([effect, reason]) => [effect, reason])], [[], [], ['browser_info', 'launch_guard'], [['refused', 'user_active']]])

  // A browser that is to come forward is started under the foreground lease, so its start is not asked about. The
  // page's own question is, and refuses under another caller's hold.
  const forward = cold()
  forward.helper.onGuard = () => assert.fail('a start that is to come forward is not asked about')
  forward.helper.onPageGuard = () => { throw helperSaid('not_leased', '"Agent B" holds the foreground, so Google Chrome is not brought forward. Nothing was sent: try again once the foreground is released', 'foreground_held', { app: 'Google Chrome', held_by: 'agent-b', held_by_name: 'Agent B' }, true) }
  await assert.rejects(forward.session.open(alice, { ...page, activate: true }), refused('busy', true, 'foreground_held'))
  assert.deepEqual([forward.asks, forward.launched, forward.helper.asked()], [[], [], ['browser_info', 'open_url_guard']])
  await forward.session.close()

  // A browser that runs is not started, so no start is asked about, before the person or after.
  const runs = cold()
  runs.helper.running.add('com.google.Chrome')
  runs.helper.onGuard = () => assert.fail('nothing is started here')
  assert.equal((await runs.session.open(alice, page)).started, undefined)
  assert.deepEqual([runs.asks, runs.launched, runs.helper.asked()], [['open example.com in Google Chrome'], [], ['browser_info', 'open_url_guard', 'open_url']])

  // Where policy asks nobody there is nobody to spare: the start is asked about once, where it was.
  const free = cold({ ask: false })
  assert.equal((await free.session.open(alice, page)).started, true)
  assert.deepEqual([free.asks, free.launched, free.helper.asked()], [[], ['Google Chrome'], ['browser_info', 'launch_guard', 'open_url']])

  // Each question is asked of a helper that says it answers it. One that answers before a start and not for a
  // page is asked about the start before the person. One that answers for a page alone is not asked about a start.
  const starts = cold({ capabilities: { launch_guard: true } })
  starts.helper.onGuard = f => { throw noStart(f.bundle) }
  await assert.rejects(starts.session.open(alice, page), refused('busy', true, 'foreground_held'))
  assert.deepEqual([starts.asks, starts.launched, starts.helper.asked()], [[], [], ['browser_info', 'launch_guard']])
  const pages = cold({ capabilities: { open_url_guard: true } })
  pages.helper.onGuard = () => assert.fail('a helper that does not say it answers is not asked')
  assert.equal((await pages.session.open(alice, page)).started, true)
  assert.deepEqual([pages.asks, pages.launched, pages.helper.asked()], [['open example.com in Google Chrome'], ['Google Chrome'], ['browser_info', 'open_url_guard', 'open_url']])
})

test('a browser that came forward as it made the window is said, with or without a word from the watch', async () => {
  // Under an agent's hold the helper's watch stands down, so no event says that the browser came forward. The
  // helper says it in its reply: the browser is the app in front now, and was not when it was asked for the window.
  const came = browsing()
  came.helper.beside = { came_forward: true, front_restored: false }
  const opened = await came.session.open(alice, { url: 'https://example.com/' })
  assert.deepEqual([opened.unexpectedActivation, 'tookFocus' in opened, 'focusRestored' in opened, opened.frontRestored], [true, false, false, false])
  assert.deepEqual(came.audit.filter(e => e.event === 'screen.open').map(e => [e.effect, e.detail?.unexpectedActivation, 'tookFocus' in (e.detail ?? {})]), [['ok', true, false]])
  // Anything but the helper's own yes says nothing, and a browser that was asked to come forward did what it was asked.
  for (const said of [false, 'true', 1, undefined]) {
    const stayed = browsing()
    stayed.helper.beside = { came_forward: said }
    assert.equal('unexpectedActivation' in await stayed.session.open(alice, { url: 'https://example.com/' }), false, String(said))
  }
  const asked = browsing()
  asked.helper.beside = { came_forward: true }
  const forward = await asked.session.open(alice, { url: 'https://example.com/', activate: true })
  assert.deepEqual([forward.activated, 'unexpectedActivation' in forward], [true, false])
  await asked.session.close()
})

test('what the helper refuses reaches the caller with whether anything was sent', async () => {
  const cases: [refusal: ScreenRefusal, code: string, retryable: boolean | undefined, reason: string, effect: string][] = [
    [helperSaid('no_grant', 'macOS has not allowed Clara Screen to control Safari, so nothing was sent to it. A person allows it in System Settings, under Privacy & Security, Automation', 'no_automation', { grant: 'automation', app: 'Safari' }, false), 'no_grant', false, 'no_automation', 'refused'],
    [helperSaid('timeout', 'macOS is asking the person whether Clara Screen may control Safari, and they have not answered yet. Nothing was sent to it: send the same call again once they have', 'automation_unanswered', { grant: 'automation', app: 'Safari' }, true), 'timeout', true, 'automation_unanswered', 'refused'],
    [helperSaid('user_active', 'The user is using Safari, and a new window would come up in front of theirs. Nothing was sent: try again after 5 seconds without user input', '', { app: 'Safari' }, true), 'user_active', true, '', 'refused'],
    [helperSaid('failed', 'Safari refused the request (error -10000), and it shows no new window: nothing was opened', 'browser_refused', { app: 'Safari' }, false), 'unavailable', false, 'browser_refused', 'refused'],
    [helperSaid('failed', 'Safari was asked for the page, and the window could not be told for certain: 2 windows are new, and the one it made cannot be told from the rest. It is not recorded as this caller\'s and will not be closed for it. Do not open the page again: list the windows of Safari, and leave what is there to the person', 'open_url_unconfirmed', { app: 'Safari', count: 2 }, false), 'inconclusive', false, 'open_url_unconfirmed', 'unknown'],
    [helperSaid('failed', 'Safari was asked to take the page in window 100, which is this caller\'s, and did not say whether it did (no answer in time). Read the window before asking again', 'delivery_unknown', { app: 'Safari', window: 100 }, false), 'unavailable', false, 'delivery_unknown', 'unknown'],
    // A Chromium-family browser comes in front of every app when it makes a window: held back while the person is in any app.
    [helperSaid('user_active', 'The user is using the Mac, and Google Chrome comes in front of every app for a moment when it makes a window. Nothing was sent: try again after 5 seconds without user input', '', { app: 'Google Chrome' }, true), 'user_active', true, '', 'refused'],
    // A stop that came while the helper waited, for a person or for its turn: nothing more was sent.
    [helperSaid('stopped', 'screen control is stopped', ''), 'stopped', undefined, '', 'refused'],
    [helperSaid('stopped', 'The user stopped Agent A', 'agent_stopped', {}, false), 'stopped', false, 'agent_stopped', 'refused'],
    [helperSaid('locked', 'the screen is locked or asleep', 'locked', {}, true), 'locked', true, 'locked', 'refused'],
    // An agent that holds the foreground works in front, and nothing watches for a browser that comes forward
    // then: a lease that is held, so `busy`. The caller that holds it itself is not told to send the call again.
    [helperSaid('not_leased', '"Agent B" holds the foreground, and Google Chrome comes in front of every app for a moment when it makes a window, which would take the keyboard there. Nothing was sent: try again once the foreground is released', 'foreground_held', { app: 'Google Chrome', held_by: 'agent-b', held_by_name: 'Agent B' }, true), 'busy', true, 'foreground_held', 'refused'],
    [helperSaid('not_leased', 'This caller holds the foreground, and Google Chrome comes in front of every app for a moment when it makes a window, which would take the keyboard there. Nothing was sent: open the page with activate to bring Google Chrome forward on purpose, or try again once the foreground is released', 'foreground_held', { app: 'Google Chrome', held_by: 'agent-a', held_by_name: 'Agent A' }, false), 'busy', false, 'foreground_held', 'refused'],
  ]
  for (const [said, code, retryable, reason, effect] of cases) {
    const { helper, session, audit } = browsing()
    helper.onOpen = () => { throw said }
    const error = await refusalOf(session.open(alice, { url: 'https://example.com/a' }))
    assert.deepEqual([error.code, error.retryable, error.detail?.reason ?? ''], [code, retryable, reason], said.message)
    assert.deepEqual(audit.filter(e => e.event === 'screen.open').map(e => [e.effect, (e.detail as { host?: string }).host]), [[effect, 'example.com']], reason)
    assert.equal(helper.of('open_url').length, 1, 'the call is not sent a second time')
  }
  // The permission macOS has not given names itself and the way that works; the window that could not be told
  // says how many were new and not to open the page again.
  const noGrant = browsing()
  noGrant.helper.onOpen = () => { throw cases[0]![0] }
  await assert.rejects(noGrant.session.open(alice, { url: 'https://example.com/' }), (e: unknown) => {
    assert.ok(e instanceof ScreenRefusal)
    assert.deepEqual([e.detail?.grant, e.detail?.app, /System Settings/.test(e.message)], ['automation', 'Safari', true])
    return true
  })
  const untold = browsing()
  untold.helper.onOpen = () => { throw cases[4]![0] }
  await assert.rejects(untold.session.open(alice, { url: 'https://example.com/' }), (e: unknown) => {
    assert.ok(e instanceof ScreenRefusal)
    assert.deepEqual([e.code, e.detail?.count, /Do not open the page again/.test(e.message)], ['inconclusive', 2, true])
    return true
  })
  assert.deepEqual((await untold.session.windows(alice)).map(w => w.own), [undefined], 'and no window is the caller\'s')
  // The foreground that is held says who holds it and which browser was held back, and the trail keeps the reason.
  const held = browsing()
  held.helper.onOpen = () => { throw cases.at(-2)![0] }
  const busy = await refusalOf(held.session.open(alice, { url: 'https://example.com/' }))
  assert.deepEqual([busy.code, busy.detail?.holder, busy.detail?.holderId, busy.detail?.app, /^"Agent B" holds the foreground/.test(busy.message)], ['busy', 'Agent B', 'agent-b', 'Google Chrome', true])
  assert.deepEqual(held.audit.filter(e => e.event === 'screen.open').map(e => [e.effect, e.reason]), [['refused', 'busy: foreground_held']])
})

test('the focus watch rides with the open, and what it saw reaches the caller, refused or not', async () => {
  const watching = () => {
    const helper = new Browsers()
    helper.hello = { ...helper.hello, capabilities: { open_url: true, window_info: true, watch_launch: true } }
    return { ...browsing({ helper }), helper }
  }
  // The watch a launch gets is armed when the call begins, and is over by the time a browser that had to be
  // started, or a slow one, makes its window. So the helper is handed its token, and arms it anew right before it
  // asks the browser for a window. What the watch then sees is the helper's event under that token.
  const came = watching()
  came.helper.during = f => came.helper.emit({ event: 'took_focus', launch: f.launch, restored: true })
  const opened = await came.session.open(alice, { url: 'https://example.com/', app: 'Google Chrome' })
  const [armed] = came.helper.of('watch_launch')
  assert.deepEqual([typeof armed!.launch, armed!.launch.length > 8, armed!.bundle, came.helper.of('open_url')[0]!.launch], ['string', true, 'com.google.Chrome', armed!.launch])
  assert.deepEqual([opened.unexpectedActivation, opened.tookFocus, opened.focusRestored], [true, true, true])
  assert.deepEqual(came.audit.filter(e => e.event === 'screen.open').map(e => [e.effect, e.detail?.tookFocus, e.detail?.focusRestored]), [['ok', true, true]])
  // The front that did not go back is said as that.
  const stayed = watching()
  stayed.helper.during = f => stayed.helper.emit({ event: 'took_focus', launch: f.launch, restored: false })
  const kept = await stayed.session.open(alice, { url: 'https://example.com/', app: 'Google Chrome' })
  assert.deepEqual([kept.unexpectedActivation, kept.tookFocus, kept.focusRestored], [true, true, false])
  // A browser that stayed behind says nothing of it, and neither does a switch the person may have made
  // themselves or a watch that is another call's.
  const behind = watching()
  behind.helper.during = f => {
    behind.helper.emit({ event: 'took_focus', launch: f.launch, restored: false, user_input: true })
    behind.helper.emit({ event: 'took_focus', launch: 'another-call', restored: false })
  }
  const quiet = await behind.session.open(alice, { url: 'https://example.com/' })
  assert.deepEqual(['unexpectedActivation' in quiet, 'tookFocus' in quiet, 'focusRestored' in quiet], [false, false, false])
  // With activate the browser is to come forward: nothing is watched, and no token goes with the open.
  const forward = watching()
  await forward.session.open(alice, { url: 'https://example.com/', activate: true })
  assert.deepEqual([forward.helper.of('watch_launch'), 'launch' in forward.helper.of('open_url')[0]!], [[], false])

  // A request for a window went out and the open was refused all the same: the browser may be in front. The
  // watch is looked at and left to run, and the refusal says what it saw.
  const lost = watching()
  lost.helper.during = f => lost.helper.emit({ event: 'took_focus', launch: f.launch, restored: false })
  lost.helper.onOpen = () => { throw helperSaid('failed', 'Google Chrome was asked for a window for the page, and the window could not be told for certain: it answered, and no new window is listed. It is not recorded as this caller\'s and will not be closed for it. Do not open the page again: list the windows of Google Chrome, and leave what is there to the person', 'open_url_unconfirmed', { app: 'Google Chrome', count: 0 }, false) }
  const untold = await refusalOf(lost.session.open(alice, { url: 'https://example.com/', app: 'Google Chrome' }))
  assert.deepEqual([untold.code, untold.retryable, untold.detail?.reason, untold.detail?.tookFocus, untold.detail?.focusRestored], ['inconclusive', false, 'open_url_unconfirmed', true, false])
  assert.deepEqual(lost.helper.of('watch_launch').map(f => f.cancel === true), [false], 'the watch is not ended while the browser may still come forward')
  assert.deepEqual(lost.audit.filter(e => e.event === 'screen.open').map(e => [e.effect, e.detail?.tookFocus, e.detail?.focusRestored]), [['unknown', true, false]])
  // Refused with nothing seen: the watch is asked once what it has, and the refusal is the helper's as it came.
  const calm = watching()
  calm.helper.onOpen = () => { throw helperSaid('user_active', 'The user is using the Mac, and Google Chrome comes in front of every app for a moment when it makes a window. Nothing was sent: try again after 5 seconds without user input', '', { app: 'Google Chrome' }, true) }
  const held = await refusalOf(calm.session.open(alice, { url: 'https://example.com/', app: 'Google Chrome' }))
  assert.deepEqual([held.code, held.retryable, 'tookFocus' in (held.detail ?? {})], ['user_active', true, false])
  assert.deepEqual(calm.helper.of('watch_launch').map(f => f.cancel === true), [false, false])
  // A stop that came after the browser had made the window and before the page was sent into it: the refusal is
  // the stop, it names the window the caller now has, and the trail has both.
  const cut = watching()
  cut.helper.during = f => cut.helper.emit({ event: 'took_focus', launch: f.launch, restored: true })
  cut.helper.onOpen = () => { throw helperSaid('stopped', 'screen control is stopped. Google Chrome had made window 100 for this caller by then, and the page was not sent into it: the window is this caller\'s and shows no page', '', { window: 100, app: 'Google Chrome', page_sent: false }) }
  const stopped = await refusalOf(cut.session.open(alice, { url: 'https://example.com/', app: 'Google Chrome' }))
  assert.deepEqual([stopped.code, stopped.detail?.window, stopped.detail?.tookFocus, stopped.detail?.focusRestored, /shows no page/.test(stopped.message)], ['stopped', 100, true, true, true])
  assert.deepEqual(cut.audit.filter(e => e.event === 'screen.open').map(e => [e.effect, e.detail?.window, e.detail?.pageSent, e.detail?.tookFocus, e.detail?.focusRestored]), [['refused', 100, false, true, true]])
  // Refused before the helper was asked for the page at all: there is nothing to watch for, and the watch is ended.
  const early = watching()
  const hello = early.helper.hello
  early.helper.request = (request => async (op: string, fields: Record<string, unknown> = {}) => {
    const reply = await request(op, fields)
    // The screen locks right after the watch was armed.
    if (op === 'watch_launch' && !fields.cancel) early.helper.hello = { ...hello, locked: true }
    return reply
  })(early.helper.request.bind(early.helper))
  await assert.rejects(early.session.open(alice, { url: 'https://example.com/' }), refused('locked', true, 'locked'))
  assert.deepEqual([early.helper.of('open_url'), early.helper.of('watch_launch').map(f => f.cancel === true)], [[], [false, true]])
})

test('a browser that is not running is started as any app is, and its own windows stay a person\'s', async () => {
  const { helper, session, launched, audit } = browsing()
  helper.running.delete('com.google.Chrome')
  // Not ready the first two times it is asked: nothing was sent, and it is asked again.
  let early = 2
  helper.onOpen = f => {
    if (early-- > 0) throw helperSaid('failed', 'Google Chrome is still starting, so nothing was sent to it: try again in a moment', 'browser_settling', { app: 'Google Chrome' }, true)
    helper.onOpen = undefined
    return helper.request('open_url', f) as unknown as HelperReply
  }
  const opened = await session.open(alice, { url: 'https://example.com/', app: 'Google Chrome' })
  assert.deepEqual([opened.started, opened.reused, opened.window, launched], [true, false, 100, ['Google Chrome']])
  assert.deepEqual((await session.windows(alice)).filter(w => w.bundle === 'com.google.Chrome').map(w => [w.window, w.own]), [[61, undefined], [100, true]])
  assert.equal(audit.filter(e => e.event === 'screen.open').at(-1)?.detail?.started, true)
  // One that never gets ready within the wait is refused as the helper refused it: nothing was sent, try again.
  // The browser was started for the call all the same, and the refusal and the trail say so.
  const slow = browsing()
  slow.helper.running.delete('com.apple.Safari')
  slow.helper.windows = []
  slow.helper.onOpen = () => { throw helperSaid('failed', 'Safari is still opening or closing windows, so the one a page opens in could not be told from them. Nothing was sent: try again in a moment', 'browser_settling', { app: 'Safari' }, true) }
  await assert.rejects(slow.session.open(alice, { url: 'https://example.com/', timeoutMs: 40 }), refused('unavailable', true, 'browser_settling', r => {
    assert.equal(r.detail?.started, true)
    assert.match(r.message, /Nothing was sent: try again in a moment\. Safari was not running, and this call had started it by then$/)
  }))
  assert.deepEqual(slow.launched, ['Safari'])
  assert.deepEqual(slow.audit.filter(e => e.event === 'screen.open').map(e => [e.effect, e.detail?.started]), [['refused', true]])
  // A browser that was running is not started, and is not asked a second time when it says it is not ready.
  const ran = browsing()
  ran.helper.onOpen = () => { throw helperSaid('failed', 'Safari is still opening or closing windows', 'browser_settling', { app: 'Safari' }, true) }
  await assert.rejects(ran.session.open(alice, { url: 'https://example.com/' }), refused('unavailable', true, 'browser_settling', r => {
    assert.equal('started' in (r.detail ?? {}), false)
    assert.equal(/had started it/.test(r.message), false)
  }))
  assert.deepEqual([ran.launched, ran.helper.of('open_url').length], [[], 1])
  assert.equal('started' in (ran.audit.find(e => e.event === 'screen.open')?.detail ?? {}), false)
})

test('no app is started for a caller while the helper holds the start back, and the refusal is true of the start', async () => {
  // A helper that answers before a start says so in its hello. What it answers is its own rule (LaunchGuard).
  const guarded = (): ReturnType<typeof browsing> => {
    const made = browsing()
    made.helper.hello = { ...made.helper.hello, capabilities: { open_url: true, window_info: true, launch_guard: true } }
    return made
  }
  const started = (app: string, by: string, name: string, page: boolean, own = false): ScreenRefusal => helperSaid('not_leased',
    `${own ? 'This caller' : `"${name}"`} holds the foreground, and ${app} is not running: an app that starts can come in front and take the keyboard, and nothing watches for that while the foreground is held. Nothing was started and nothing was sent: ${own ? `open ${page ? 'the page' : 'it'} with activate to bring ${app} forward on purpose, or ` : ''}try again once the foreground is released`,
    'foreground_held', { app, held_by: by, held_by_name: name }, !own)
  const trail = (audit: AuditEntry[]) => audit.filter(e => e.event === 'screen.open').map(e => [e.effect, e.reason, e.detail])
  const asked = (helper: Browsers) => helper.of('launch_guard').map(({ hidden_bundles: _hidden, ...sent }) => sent)

  // A page, in a browser that is not running, while another agent holds the foreground: the helper is asked
  // before anything is started, nothing is started, and the browser is asked for nothing.
  const held = guarded()
  held.helper.running.delete('com.google.Chrome')
  held.helper.onGuard = () => { throw started('Google Chrome', 'agent-b', 'Agent B', true) }
  const busy = await refusalOf(held.session.open(alice, { url: 'https://example.com/a', app: 'Google Chrome' }))
  assert.deepEqual([busy.code, busy.retryable, busy.detail?.reason, busy.detail?.holder, busy.detail?.holderId, busy.detail?.app], ['busy', true, 'foreground_held', 'Agent B', 'agent-b', 'Google Chrome'])
  assert.match(busy.message, /^"Agent B" holds the foreground.*Nothing was started and nothing was sent: try again once the foreground is released$/)
  assert.equal('started' in (busy.detail ?? {}), false)
  assert.deepEqual([held.launched, held.helper.of('open_url')], [[], []])
  assert.deepEqual(asked(held.helper), [{ bundle: 'com.google.Chrome', app: 'Google Chrome', agent: { id: 'agent-a', name: 'Agent A' }, page: true }])
  assert.deepEqual(trail(held.audit), [['refused', 'busy: foreground_held', { app: 'Google Chrome', host: 'example.com', activate: false }]])
  // The same call again, as `retryable: true` invites, starts nothing either while the hold lasts.
  await assert.rejects(held.session.open(alice, { url: 'https://example.com/a', app: 'Google Chrome' }), refused('busy', true, 'foreground_held'))
  assert.deepEqual([held.launched, held.helper.of('open_url'), held.helper.running.has('com.google.Chrome')], [[], [], false])
  // Once the foreground is free the browser is started and the page opened.
  held.helper.onGuard = undefined
  const later = await held.session.open(alice, { url: 'https://example.com/a', app: 'Google Chrome' })
  assert.deepEqual([later.started, later.window, held.launched], [true, 100, ['Google Chrome']])

  // The caller that holds the foreground itself is not told to send the same call again.
  const own = guarded()
  own.helper.running.delete('com.google.Chrome')
  own.helper.onGuard = () => { throw started('Google Chrome', 'agent-a', 'Agent A', true, true) }
  const mine = await refusalOf(own.session.open(alice, { url: 'https://example.com/', app: 'Google Chrome' }))
  assert.deepEqual([mine.code, mine.retryable, mine.detail?.reason, mine.detail?.holderId], ['busy', false, 'foreground_held', 'agent-a'])
  assert.match(mine.message, /open the page with activate to bring Google Chrome forward on purpose/)
  assert.deepEqual([own.launched, own.helper.of('open_url')], [[], []])
  // With `activate` it asks for the front on purpose: the lease settles that, the helper is not asked about the
  // start, and the browser is started in front.
  own.helper.onGuard = () => assert.fail('a start that is to come forward is not asked about')
  const forward = await own.session.open(alice, { url: 'https://example.com/', app: 'Google Chrome', activate: true })
  assert.deepEqual([forward.started, forward.activated, own.launched, asked(own.helper).length], [true, true, ['Google Chrome in front'], 1])
  await own.session.close()

  // The person using the Mac holds a Chromium-family browser's window back, so that browser is not started for a
  // page then either: the refusal that says nothing was sent comes before the start.
  const person = guarded()
  person.helper.running.delete('com.google.Chrome')
  person.helper.onGuard = () => { throw helperSaid('user_active', 'The user is using the Mac, and Google Chrome comes in front of every app for a moment when it makes a window. Nothing was sent: try again after 5 seconds without user input', '', { app: 'Google Chrome' }, true) }
  await assert.rejects(person.session.open(alice, { url: 'https://example.com/', app: 'Google Chrome' }), refused('user_active', true, '', r => assert.equal('started' in (r.detail ?? {}), false)))
  assert.deepEqual([person.launched, person.helper.of('open_url'), trail(person.audit).map(([effect]) => effect)], [[], [], ['refused']])

  // A browser that runs is not started, so the helper is not asked about a start.
  const runs = guarded()
  runs.helper.onGuard = () => assert.fail('nothing is started here')
  assert.equal((await runs.session.open(alice, { url: 'https://example.com/', app: 'Google Chrome' })).started, undefined)
  assert.deepEqual([runs.launched, asked(runs.helper)], [[], []])

  // A helper that does not say it answers, as an older one does not, is not asked: the start goes ahead as it did.
  const older = browsing()
  older.helper.running.delete('com.google.Chrome')
  older.helper.onGuard = () => assert.fail('a helper that does not say it answers is not asked')
  assert.equal((await older.session.open(alice, { url: 'https://example.com/', app: 'Google Chrome' })).started, true)
  assert.deepEqual([older.launched, asked(older.helper)], [['Google Chrome'], []])

  // What comes after the start cannot be asked before it. A refusal that comes then says that nothing was sent
  // of the page, and that the call started the browser: in its words, in `detail.started` and on the trail.
  const after = guarded()
  after.helper.running.delete('com.google.Chrome')
  after.helper.onOpen = () => { throw helperSaid('user_active', 'The user is using the Mac, and Google Chrome comes in front of every app for a moment when it makes a window. Nothing was sent: try again after 5 seconds without user input', '', { app: 'Google Chrome' }, true) }
  const late = await refusalOf(after.session.open(alice, { url: 'https://example.com/', app: 'Google Chrome' }))
  assert.deepEqual([late.code, late.retryable, late.detail?.started, late.detail?.app], ['user_active', true, true, 'Google Chrome'])
  assert.match(late.message, /Nothing was sent: try again after 5 seconds without user input\. Google Chrome was not running, and this call had started it by then$/)
  assert.deepEqual([after.launched, asked(after.helper).length, after.helper.of('open_url').length], [['Google Chrome'], 1, 1])
  assert.deepEqual(trail(after.audit), [['refused', 'user_active', { app: 'Google Chrome', host: 'example.com', activate: false, started: true }]])

  // An app that is started for itself is held back the same way, and says it as `busy` too.
  const plain = guarded()
  plain.helper.onGuard = () => { throw started('Notes', 'agent-b', 'Agent B', false) }
  const notes = await refusalOf(plain.session.open(alice, { app: 'Notes' }))
  assert.deepEqual([notes.code, notes.retryable, notes.detail?.reason, notes.detail?.holder, notes.detail?.holderId, notes.detail?.app], ['busy', true, 'foreground_held', 'Agent B', 'agent-b', 'Notes'])
  assert.deepEqual([plain.launched, asked(plain.helper)], [[], [{ bundle: 'com.apple.Notes', app: 'Notes', agent: { id: 'agent-a', name: 'Agent A' } }]])
  assert.deepEqual(trail(plain.audit), [['refused', 'busy: foreground_held', { app: 'Notes', activate: false }]])
  // Under its own hold the caller is told to ask for the front, and with `activate` the app is started in front.
  plain.helper.onGuard = () => { throw started('Notes', 'agent-a', 'Agent A', false, true) }
  await assert.rejects(plain.session.open(alice, { app: 'Notes' }), refused('busy', false, 'foreground_held', r => assert.match(r.message, /open it with activate to bring Notes forward on purpose/)))
  assert.deepEqual(plain.launched, [])
  plain.helper.onGuard = () => assert.fail('a start that is to come forward is not asked about')
  assert.equal((await plain.session.open(alice, { app: 'Notes', activate: true })).activated, true)
  assert.deepEqual(plain.launched, ['Notes in front'])
  // And with nothing in the way it is started behind, as ever.
  const free = guarded()
  assert.equal((await free.session.open(alice, { app: 'Notes' })).activated, false)
  assert.deepEqual([free.launched, asked(free.helper).length], [['Notes'], 1])
  await plain.session.close()
})

test('a new foreground holder after navigation stops activation without replaying the page', async () => {
  const { helper, session, audit, launched } = browsing()
  helper.onOpen = () => { throw helperSaid('not_leased', 'Another agent took the foreground', 'foreground_held',
    { window: 100, app: 'Safari', page_sent: true }, false) }
  const error = await refusalOf(session.open(alice, { url: 'https://example.com/', activate: true }))
  assert.deepEqual([error.code, error.retryable, error.detail?.window, error.detail?.pageSent], ['busy', false, 100, true])
  assert.deepEqual([launched, helper.of('open_url').length, helper.of('lease_clear').length], [[], 1, 1])
  assert.deepEqual(audit.filter(e => e.event === 'screen.open').map(e => e.effect), ['partial'])
  await session.close()
})

test('a stop or lock during navigation prevents the final browser activation', async () => {
  for (const locked of [false, true]) {
    const { helper, session, launched, audit } = browsing()
    helper.during = () => { helper.hello = { ...helper.hello, locked, armed: locked } }
    const error = await refusalOf(session.open(alice, { url: 'https://example.com/', activate: true }))
    assert.deepEqual([error.code, error.retryable, error.detail?.window], [locked ? 'locked' : 'stopped', false, 100])
    assert.match(error.message, /page was sent/)
    const record = audit.find(e => e.event === 'screen.open')
    assert.deepEqual([record?.effect, record?.detail?.pageSent, error.detail?.pageSent], ['partial', true, true])
    assert.deepEqual([launched, helper.of('open_url').length, helper.of('lease_clear').length], [[], 1, 1])
    await session.close()
  }
})

test('a caller that gives the foreground back during navigation gets no browser in front after that, and is told that its release ended the open', async () => {
  for (const how of ['the foreground by name', 'everything'] as const) {
    const { helper, session, launched, audit } = browsing()
    helper.during = () => { void (how === 'everything' ? session.end(alice, 'released') : session.release(alice, 'foreground')) }
    const error = await refusalOf(session.open(alice, { url: 'https://example.com/', activate: true }))
    assert.deepEqual([error.code, error.retryable, error.detail?.reason, error.detail?.window, error.detail?.pageSent], ['not_held', false, 'released', 100, true], how)
    assert.match(error.message, /^This caller gave back the foreground while this call was using it, which ended the call there\..* The page was sent to window 100 before the interruption/, how)
    const record = audit.find(e => e.event === 'screen.open')
    assert.deepEqual([record?.effect, record?.detail?.pageSent, launched, helper.of('open_url').length], ['partial', true, [], 1], how)
    await session.close()
  }
})

test('with activate the browser comes forward with the page, under the foreground lease', async () => {
  const { helper, session, launched } = browsing()
  const opened = await session.open(alice, { url: 'https://example.com/', activate: true })
  assert.deepEqual([opened.activated, opened.front, opened.window, launched], [true, true, 100, ['Safari in front']])
  assert.deepEqual(helper.asked(), ['browser_info', 'lease_set', 'open_url', 'lease_clear'])
  assert.deepEqual([helper.of('lease_set')[0]!.foreground, helper.of('open_url')[0]!.activate], [true, true])
  // A person who does not hand the foreground over is the end of it: no page was asked for.
  const kept = browsing()
  const lease = kept.helper.request.bind(kept.helper)
  kept.helper.request = async (op, fields) => {
    if (op === 'lease_set' && (fields as { foreground?: boolean }).foreground) { kept.helper.calls.push({ op, fields: fields as Record<string, any> }); throw helperSaid('user_denied', 'the user declined the foreground', '', {}, false) }
    return lease(op, fields)
  }
  await assert.rejects(kept.session.open(alice, { url: 'https://example.com/', activate: true }), (e: unknown) => e instanceof ScreenRefusal && e.code === 'user_denied')
  assert.deepEqual([kept.helper.of('open_url'), kept.launched], [[], []])
  // Nor does the browser come forward under another caller's hold: the lease is waited for before a browser is
  // started or asked, and without it the call ends there.
  for (const running of [true, false]) {
    const queued = browsing({ leaseTimeoutMs: 20 })
    if (!running) queued.helper.running.delete('com.apple.Safari')
    await queued.session.lease(bob, 'foreground')
    const waited = await refusalOf(queued.session.open(alice, { url: 'https://example.com/', activate: true }))
    assert.deepEqual([waited.code, waited.retryable, waited.detail?.holder], ['busy', true, 'Agent B'], `running: ${running}`)
    assert.deepEqual([queued.helper.of('open_url'), queued.launched], [[], []], `running: ${running}`)
    await queued.session.close()
  }
  // Another client's hold is the helper's to say, and it says it when it is asked for the lease.
  const theirs = browsing()
  const ask = theirs.helper.request.bind(theirs.helper)
  theirs.helper.request = async (op, fields) => {
    if (op === 'lease_set' && (fields as { foreground?: boolean }).foreground) { theirs.helper.calls.push({ op, fields: fields as Record<string, any> }); throw helperSaid('not_leased', 'foreground lease held by "Agent B"', '') }
    return ask(op, fields)
  }
  const refused = await refusalOf(theirs.session.open(alice, { url: 'https://example.com/', activate: true }))
  assert.deepEqual([refused.code, /held by "Agent B"/.test(refused.message)], ['not_leased', true])
  assert.deepEqual([theirs.helper.of('open_url'), theirs.launched], [[], []])
  await theirs.session.close()
})

test('a window that is wholly covered is said, with what a Chromium-family browser makes of that', async () => {
  const chrome = browsing()
  chrome.helper.beside = { occluded: true, occludedBy: [10, 44], front_restored: false }
  const covered = await chrome.session.open(alice, { url: 'https://example.com/', app: 'Google Chrome' })
  assert.deepEqual([covered.occluded, covered.occludedBy, covered.frontRestored], [true, [10, 44], false])
  assert.match(covered.note ?? '', /wholly covered.*Chromium-family.*no page.*Move or resize this window.*activate/)
  // Nothing of the kind is known of the Safari family: the cover is said, as a capture would say it, and no more.
  const safari = browsing()
  safari.helper.beside = { occluded: true, occludedBy: [10] }
  const behind = await safari.session.open(alice, { url: 'https://example.com/' })
  assert.deepEqual([behind.occluded, behind.occludedBy, 'note' in behind, 'frontRestored' in behind], [true, [10], false, false])
  // A window that shows says nothing of it.
  const shown = await browsing().session.open(alice, { url: 'https://example.com/' })
  assert.deepEqual(['occluded' in shown, 'occludedBy' in shown, 'note' in shown], [false, false, false])
})
