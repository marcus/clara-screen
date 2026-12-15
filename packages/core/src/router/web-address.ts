/**
 * The address of a page a caller asks a browser to open, checked before anything is asked of the browser.
 *
 * The address is read once, by the parser browsers share, and the browser is given that reading and never the
 * text as it came: `0x7f.1`, `2130706433` and `127.1` are all `127.0.0.1` here, and that is what is checked. Only
 * `http` and `https` are opened, with a host and with no user name or password.
 *
 * A host is refused when it is this machine in any spelling (a `localhost` name, a loopback address, the
 * unspecified address, an address of one of its interfaces, one of its own names, a name that leads to any of
 * those), a link-local address, or a host the policy file protects.
 *
 * Two things it does not catch, because they happen after the check: a page that redirects, and a name that leads
 * somewhere else by the time the browser asks. A name the resolver says leads nowhere is let through: a browser
 * may reach it another way (a proxy, a VPN's own resolver), and one that leads nowhere opens an error page.
 *
 * A lookup that did not answer (too slow, failed, stopped) is not that answer. It says nothing of where the name
 * leads, so the page is not opened, and the call is refused as one to send again: `unavailable` with
 * `detail.reason: "url_host_undecided"`. An address needs no lookup, so a resolver that is down changes nothing
 * about one, nor about a host that is refused as it is written.
 *
 * "Leads nowhere" is not only a resolver's word: Node has one code (`ENOTFOUND`) for it, whoever said it, and the
 * system says it by itself of a name it asks no resolver for, such as one with a part longer than a part can be.
 * Where there is no resolver to ask, whatever the system says is no resolver's word. So "leads nowhere" counts as
 * an answer only on a machine that has an address on a network, one that is neither loopback nor link-local. On
 * any other the call is refused as undecided, with `detail.why: "no_network"`. A machine that has such an address
 * and reaches no resolver all the same is not told apart from one whose resolver said no.
 */
import { isIP } from 'node:net'
import { hostname } from 'node:os'
import { localProbe } from '../capabilities/cdp-browser.ts'
import { addressGroups, bareAddress, carriedV4, plainAddress } from '../policy/hosts.ts'
import { ScreenRefusal } from '../types.ts'

/** The longest address taken, in characters. */
export const WEB_ADDRESS_MAX = 4096

export interface WebAddress {
  /** The address as the parser writes it out: what the browser is given. */
  href: string
  /**
   * Its host as it is compared and shown: lower case, an IPv6 address without brackets, no dot at the end. However
   * many dots a name ends in, it is judged as the name before them: `localhost..` is `localhost`.
   */
  host: string
}

/** What the host check asks of this machine, so a test can answer instead. */
export interface AddressProbe {
  /** The addresses of this machine's own network interfaces. */
  addresses(): string[]
  /** The names this machine goes by. */
  names(): string[]
  /**
   * The addresses a host name leads to, found the way a connection to it finds them. A name the resolver says leads
   * nowhere is an empty list, or an error with `code: "ENOTFOUND"` as Node's own lookup throws it. Node throws the
   * same when the system says so without asking a resolver, so it counts as an answer only on a machine that
   * `addresses` puts on a network. Any other throw is a lookup that did not answer, and the host is then not opened.
   */
  resolve(name: string): Promise<string[]>
}

export const machineAddresses: AddressProbe = {
  addresses: () => localProbe.addresses(),
  names: () => [hostname()],
  resolve: name => localProbe.resolve(name),
}

const clipped = (text: string, limit = 80): string => text.length > limit ? `${text.slice(0, limit)}...` : text

/** The longest host a person is shown whole, and how much of a longer one is shown from its start and from its end. */
const HOST_SHOWN = 96, HOST_HEAD = 32, HOST_TAIL = 48
/** The longest a host name can be, in characters (RFC 1035). A longer one is in no resolver, so it is not asked for. */
const NAME_MAX = 253

/**
 * A host as a person who is asked about it reads it. An address may hold a host far longer than a sentence, so a
 * long one is shown by both its ends, with the number of characters left out between them. The end is kept
 * because it says whose the name is: `account.bank.example` at the start of a long name that ends in
 * `.shop.example` is a name of `shop.example`. A host is written in ASCII by the parser, so it is cut anywhere.
 */
export function shownHost(host: string): string {
  if (host.length <= HOST_SHOWN) return host
  return `${host.slice(0, HOST_HEAD)}...(${host.length - HOST_HEAD - HOST_TAIL} more characters)...${host.slice(-HOST_TAIL)}`
}
const schemeRefused = (message: string): ScreenRefusal => new ScreenRefusal('bad_request', message, { retryable: false, detail: { reason: 'url_scheme_refused' } })

/**
 * Reads the address of a page to open. Nothing is looked up. A `url` that is no address at all is a plain
 * `bad_request`; one that is an address agents do not open (another scheme, credentials in it) carries
 * `detail.reason: "url_scheme_refused"`.
 */
export function webAddress(value: unknown): WebAddress {
  if (typeof value !== 'string' || !value) throw new ScreenRefusal('bad_request', 'url is the address of a page, such as https://example.com/page', { retryable: false })
  if (value.length > WEB_ADDRESS_MAX) throw new ScreenRefusal('bad_request', `an address is at most ${WEB_ADDRESS_MAX} characters long: this one is ${value.length}`, { retryable: false })
  // The parser drops a tab or a line end inside an address and the spaces round it. What it would read is then not what was written.
  if (/[\u0000- \u007f]/.test(value)) throw new ScreenRefusal('bad_request', 'the address holds a space or a control character: write it percent-encoded', { retryable: false })
  let url: URL
  try { url = new URL(value) } catch {
    throw new ScreenRefusal('bad_request', 'url is not an address a browser can open: give all of it, such as https://example.com/page', { retryable: false })
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw schemeRefused(`only http and https addresses are opened: ${clipped(url.protocol, 20)} is refused`)
  if (url.username || url.password) throw schemeRefused('an address with a user name or a password in it is not opened')
  const host = bareAddress(url.hostname).toLowerCase().replace(/\.+$/, '')
  if (!host) throw schemeRefused('the address names no host')
  return { href: url.href, host }
}

/** Why a host is refused. */
export type HostRefusal = 'this_mac' | 'link_local' | 'protected_host'

/** Where an address is, by its number and not by how it is written: this machine, the link it is on, or neither. */
function placeOf(address: string, own: ReadonlySet<string>): Exclude<HostRefusal, 'protected_host'> | undefined {
  const bare = bareAddress(address)
  const v4 = isIP(bare) === 4 ? bare : carriedV4(bare)
  if (v4 !== undefined) {
    const [first, second] = v4.split('.').map(Number)
    // Loopback, and the unspecified address: a connection to it reaches this host.
    if (first === 127 || v4 === '0.0.0.0') return 'this_mac'
    if (first === 169 && second === 254) return 'link_local'
    return own.has(v4) ? 'this_mac' : undefined
  }
  const groups = addressGroups(bare)
  if (!groups) return undefined
  if (groups.slice(0, 7).every(group => group === 0) && groups[7]! <= 1) return 'this_mac'
  if ((groups[0]! & 0xffc0) === 0xfe80) return 'link_local'
  return own.has(groups.map(group => group.toString(16)).join(':')) ? 'this_mac' : undefined
}

const hostRefused = (host: string, why: HostRefusal, more: Record<string, unknown> = {}): ScreenRefusal => {
  const named = clipped(host)
  const message = why === 'this_mac' ? `${named} is this Mac: a page it serves itself is not opened for an agent`
    : why === 'link_local' ? `${named} is a link-local address, which is not opened for an agent`
      : `${named} is a protected host (protectedHosts in the policy file has ${clipped(String(more.rule), 60)}), and is not opened for an agent`
  return new ScreenRefusal('policy_denied', message, { retryable: false, detail: { reason: 'url_host_refused', host: named, why, ...more } })
}

/**
 * The refusal of a name whose lookup did not answer. Nothing says where the name leads, so it is neither opened
 * nor refused for good: the same call may be sent again. The lookup's own error is not repeated, since it holds
 * the name whole. Where the check knows more of why, the sentence goes on to say it: this machine has no address
 * on a network (`why`), or the name is under `.local`. Nobody answers on the local network for a name that is not
 * there, so the lookup of one can end by its wait alone, each time the call is sent.
 */
const hostUndecided = (host: string, why?: 'no_network'): ScreenRefusal => {
  const named = clipped(host)
  const more = why === 'no_network' ? ' once this Mac is on a network. It has no address on one now (none beyond loopback and link-local)'
    : host.endsWith('.local') ? '. A name under .local is asked for on the local network only, where a name that is not there gets no answer at all: if this goes on, take it that the name is not on this network' : ''
  return new ScreenRefusal('unavailable', `${named} could not be looked up, so it is not known whether it is this Mac, a link-local address or a protected host. Nothing was opened: send the same call again${more}`, { retryable: true, detail: { reason: 'url_host_undecided', host: named, ...(why ? { why } : {}) } })
}

/** The entry of `protectedHosts` that covers a host or its addresses, as the policy file answers. */
type ProtectedBy = (host: string, addresses: readonly string[]) => string | undefined
const ownAddresses = (probe: AddressProbe): ReadonlySet<string> => new Set(probe.addresses().map(plainAddress).filter((plain): plain is string => plain !== undefined))
const NONE: ReadonlySet<string> = new Set()
/**
 * Whether this machine has an address on a network: one of its interfaces has an address that is neither loopback
 * nor link-local. A machine without one is taken to have no resolver to ask, so what the system answers there is
 * not a resolver's word.
 */
const onNetwork = (probe: AddressProbe): boolean => probe.addresses().some(address => plainAddress(address) !== undefined && placeOf(address, NONE) === undefined)

/**
 * Refuses a host no page is opened on: `policy_denied` with `detail.reason: "url_host_refused"` and `why`. The
 * host is judged as it is written first, with nothing looked up, then by the addresses its name leads to.
 * `protectedBy` answers for the policy file: the entry of `protectedHosts` that covers a host or its addresses.
 *
 * The two halves are `refuseWrittenHost` and `refuseNamedHost`, for a caller that has something to decide
 * between them: a session looks nothing up for a call its policy refuses anyway.
 */
export async function refuseHost(address: WebAddress, protectedBy: ProtectedBy, probe: AddressProbe = machineAddresses): Promise<void> {
  refuseWrittenHost(address, protectedBy, probe)
  await refuseNamedHost(address, protectedBy, probe)
}

/** The first half of `refuseHost`: the host as it is written. Nothing is looked up, and nothing leaves this machine. */
export function refuseWrittenHost(address: WebAddress, protectedBy: ProtectedBy, probe: AddressProbe = machineAddresses): void {
  const { host } = address
  if (isIP(host)) {
    const place = placeOf(host, ownAddresses(probe))
    if (place) throw hostRefused(host, place)
    const rule = protectedBy(host, [host])
    if (rule !== undefined) throw hostRefused(host, 'protected_host', { rule })
    return
  }
  // `localhost` and the names under it are this machine by definition (RFC 6761), whatever a resolver says.
  if (host === 'localhost' || host.endsWith('.localhost')) throw hostRefused(host, 'this_mac')
  // The machine's own names: as it gives them, alone, and as the local network knows it.
  const mine = new Set(probe.names().flatMap(name => {
    const whole = name.toLowerCase().replace(/\.$/, ''), first = whole.split('.')[0]!
    return whole ? [whole, first, `${first}.local`] : []
  }))
  if (mine.has(host)) throw hostRefused(host, 'this_mac')
  const named = protectedBy(host, [])
  if (named !== undefined) throw hostRefused(host, 'protected_host', { rule: named })
}

/**
 * The second half of `refuseHost`, for a host the first half let through: the addresses its name leads to. This is
 * the one place a name is looked up. A lookup that did not answer is refused as `unavailable` with
 * `retryable: true` and `detail.reason: "url_host_undecided"`.
 */
export async function refuseNamedHost(address: WebAddress, protectedBy: ProtectedBy, probe: AddressProbe = machineAddresses): Promise<void> {
  const { host } = address
  // An address is its own answer, and a name longer than a name can be is in no resolver: neither is looked up.
  if (isIP(host) || host.length > NAME_MAX) return
  // Said with a refusal where it is so: this machine has no address on a network.
  const offline = (): 'no_network' | undefined => onNetwork(probe) ? undefined : 'no_network'
  let addresses: string[]
  try { addresses = await probe.resolve(host) } catch (error) {
    // Too slow, failed or stopped: that is no answer, and silence does not open a page.
    if ((error as { code?: unknown } | null | undefined)?.code !== 'ENOTFOUND') throw hostUndecided(host, offline())
    addresses = []
  }
  // "Leads nowhere" lets the name through, see the note at the top, but only where it can be a resolver's word.
  // On a machine with no address on a network it is not, whoever said it.
  if (!addresses.length) {
    const why = offline()
    if (why) throw hostUndecided(host, why)
    return
  }
  const own = ownAddresses(probe)
  for (const found of addresses) {
    const place = placeOf(found, own)
    // A name that leads here and elsewhere is refused too: which address the browser takes is not ours to say.
    if (place) throw hostRefused(host, place, { address: bareAddress(found) })
  }
  const rule = protectedBy(host, addresses)
  if (rule !== undefined) throw hostRefused(host, 'protected_host', { rule })
}
