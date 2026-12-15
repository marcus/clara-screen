/**
 * Hosts a browser is not to be sent to at an agent's request: how an entry of the policy file's `protectedHosts`
 * is read, and how an address is read whatever way it is written. A name is compared as a browser's address
 * parser writes it (lower case, punycode), so a rule and the address it is held against read the same.
 */
import { BlockList, isIP } from 'node:net'

/** One entry of `protectedHosts`, read: a name, which covers the names under it, or an address or a block of them. */
export interface ProtectedHost {
  /** The entry as the file has it. */
  entry: string
  name?: string
  block?: BlockList
}

/** A name of up to 253 characters in labels of letters, digits, `-` and `_`, none starting or ending in `-`. */
const NAME = /^(?=.{1,253}$)[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?(?:\.[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?)*$/

/** An address without the brackets a URL puts round an IPv6 one, and without the interface a resolver may name (`fe80::1%en0`). */
export const bareAddress = (address: string): string => address.replace(/^\[|\]$/g, '').replace(/%.*$/, '')

/** The eight groups of an IPv6 address in any of its spellings, a dotted tail included. Undefined for anything else. */
export function addressGroups(address: string): number[] | undefined {
  if (isIP(address) !== 6) return undefined
  let text = address
  const dotted = /^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text)
  if (dotted) {
    const [a, b, c, d] = dotted.slice(2).map(Number) as [number, number, number, number]
    text = `${dotted[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`
  }
  const [head, tail, more] = text.split('::')
  if (more !== undefined) return undefined
  const left = head ? head.split(':') : [], right = tail ? tail.split(':') : []
  const groups = tail === undefined ? left : [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right]
  return groups.length === 8 ? groups.map(group => parseInt(group, 16)) : undefined
}

/**
 * The IPv4 address an IPv6 address carries, when it carries one: `::ffff:a.b.c.d` and the older `::a.b.c.d`, in
 * any spelling (`::ffff:7f00:1`). A browser given either connects to the IPv4 address. `::` and `::1` carry none.
 */
export function carriedV4(address: string): string | undefined {
  const groups = addressGroups(address)
  if (!groups || groups.slice(0, 5).some(group => group !== 0) || (groups[5] !== 0xffff && groups[5] !== 0)) return undefined
  const [high, low] = [groups[6]!, groups[7]!]
  if (groups[5] === 0 && high === 0 && low <= 1) return undefined
  return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`
}

/** An address as it is compared: the IPv4 address it is or carries, else its eight groups, so no two spellings of one address differ. */
export function plainAddress(address: string): string | undefined {
  const bare = bareAddress(address)
  if (isIP(bare) === 4) return bare
  const carried = carriedV4(bare)
  return carried ?? addressGroups(bare)?.map(group => group.toString(16)).join(':')
}

const shown = (value: unknown): string => { const text = typeof value === 'string' ? JSON.stringify(value) : String(JSON.stringify(value)); return text.length > 60 ? `${text.slice(0, 60)}...` : text }

/**
 * Reads one entry of `protectedHosts`. Throws an Error that says why an entry cannot be read: such an entry
 * protects nothing, and nothing would say so. `called` is how that Error names the entry. Left out, it is named by
 * what it holds, cut. The policy file names it by its place in the list, so that nothing it holds is repeated: no
 * reason below repeats any of it.
 * - a host name (`intranet.example`) covers itself and every name under it (`wiki.intranet.example`)
 * - an address (`192.0.2.7`, `2001:db8::7`) covers that address
 * - a block (`192.0.2.0/24`, `2001:db8::/32`) covers the addresses in it
 * An address or a block also covers a name that leads to it when the name is resolved.
 */
export function protectedHost(entry: unknown, called?: string): ProtectedHost {
  const unread = (why: string): Error => new Error(`${called ?? `protected host ${shown(entry)}`} cannot be read: ${why}`)
  if (typeof entry !== 'string' || !entry.trim()) throw unread('it is a host name, an address or a block of addresses such as 192.0.2.0/24')
  const text = entry.trim()
  const slash = text.indexOf('/')
  const literal = bareAddress(slash < 0 ? text : text.slice(0, slash))
  const kind = isIP(literal)
  if (kind) {
    const whole = kind === 4 ? 32 : 128, bits = slash < 0 ? String(whole) : text.slice(slash + 1)
    if (!/^\d{1,3}$/.test(bits) || Number(bits) > whole) throw unread(`a block ends in / and the number of leading bits, 0 to ${whole}`)
    const block = new BlockList()
    block.addSubnet(literal, Number(bits), kind === 4 ? 'ipv4' : 'ipv6')
    return { entry: text, block }
  }
  if (slash >= 0) throw unread('only an address takes a /: a block is written 192.0.2.0/24, and a name has no path')
  if (text.includes('*') || text.startsWith('.')) throw unread('a name already covers the names under it: write example.com for *.example.com')
  if (/[\s:@?#\\[\]%]/.test(text)) throw unread('it is a host name alone, with no scheme, port, user name or path')
  let host: string
  try { host = new URL(`http://${text}/`).hostname } catch { throw unread('it is not a host name a browser would take') }
  // A browser reads a short or hexadecimal address (10.1, 0x7f.1) as the address in full, never as a name.
  if (isIP(host) === 4) {
    const block = new BlockList()
    block.addAddress(host, 'ipv4')
    return { entry: text, block }
  }
  const name = host.replace(/\.$/, '')
  if (!NAME.test(name)) throw unread('it is not a host name')
  return { entry: text, name }
}

/**
 * The entry that covers a host: one that names it or a name above it, or one that holds an address the host is or
 * leads to. `addresses` are that host's, in any spelling.
 */
export function coveringHost(hosts: readonly ProtectedHost[], host: string, addresses: readonly string[]): string | undefined {
  const name = bareAddress(host).toLowerCase().replace(/\.$/, '')
  // An IPv6 address that carries an IPv4 one is held against the IPv4 blocks, as the connection goes there.
  const held = (block: BlockList): boolean => addresses.some(address => {
    const bare = bareAddress(address), v4 = isIP(bare) === 4 ? bare : carriedV4(bare)
    return v4 !== undefined ? block.check(v4, 'ipv4') : isIP(bare) === 6 && block.check(bare, 'ipv6')
  })
  return hosts.find(({ name: covered, block }) => covered !== undefined ? name === covered || name.endsWith(`.${covered}`) : held(block!))?.entry
}
