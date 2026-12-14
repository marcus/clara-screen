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
 * somewhere else by the time the browser asks. A name that cannot be resolved here is let through: a browser may
 * reach it another way (a proxy, a VPN's own resolver), and one that leads nowhere opens an error page.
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
  /** Its host as it is compared and shown: lower case, an IPv6 address without brackets, no dot at the end. */
  host: string
}

/** What the host check asks of this machine, so a test can answer instead. */
export interface AddressProbe {
  /** The addresses of this machine's own network interfaces. */
  addresses(): string[]
  /** The names this machine goes by. */
  names(): string[]
  /** The addresses a host name leads to, found the way a connection to it finds them. Throws for a name that leads nowhere. */
  resolve(name: string): Promise<string[]>
}

export const machineAddresses: AddressProbe = {
  addresses: () => localProbe.addresses(),
  names: () => [hostname()],
  resolve: name => localProbe.resolve(name),
}

const clipped = (text: string, limit = 80): string => text.length > limit ? `${text.slice(0, limit)}...` : text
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
  const host = bareAddress(url.hostname).toLowerCase().replace(/\.$/, '')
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
 * Refuses a host no page is opened on: `policy_denied` with `detail.reason: "url_host_refused"` and `why`. The
 * host is judged as it is written first, with nothing looked up, then by the addresses its name leads to.
 * `protectedBy` answers for the policy file: the entry of `protectedHosts` that covers a host or its addresses.
 */
export async function refuseHost(address: WebAddress, protectedBy: (host: string, addresses: readonly string[]) => string | undefined, probe: AddressProbe = machineAddresses): Promise<void> {
  const { host } = address
  const own = new Set(probe.addresses().map(plainAddress).filter((plain): plain is string => plain !== undefined))
  if (isIP(host)) {
    const place = placeOf(host, own)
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
  let addresses: string[]
  // A name that does not resolve here is let through: see the note at the top.
  try { addresses = await probe.resolve(host) } catch { return }
  for (const found of addresses) {
    const place = placeOf(found, own)
    // A name that leads here and elsewhere is refused too: which address the browser takes is not ours to say.
    if (place) throw hostRefused(host, place, { address: bareAddress(found) })
  }
  const rule = protectedBy(host, addresses)
  if (rule !== undefined) throw hostRefused(host, 'protected_host', { rule })
}
