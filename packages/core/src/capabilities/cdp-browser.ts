/**
 * Which app serves a DevTools endpoint. A page with no native window has no owner the helper can name, so policy
 * needs another way to learn whose rules apply to it: the app whose process listens on the endpoint's port on this
 * Mac, and only when the browser says that process is its own. A port forward listens too (an ssh tunnel, a
 * container's published port) and is not the browser. Nothing here asks anything of a page.
 */
import { execFile } from 'node:child_process'
import { lookup } from 'node:dns/promises'
import { BlockList, isIP } from 'node:net'
import { networkInterfaces } from 'node:os'

export interface BrowserIdentity {
  /** The bundle id of the app that serves the endpoint, when that is known. */
  bundle?: string
  /** An app that listens on the port and is not known to be the browser. Policy may hold its rule against a page, never for it. */
  listener?: string
  /** Why the browser is not known. */
  reason?: string
}

/** What identifyBrowser() asks of this machine, so a test can answer instead. */
export interface BrowserProbe {
  /** The ids of the processes that listen on a TCP port here. */
  listeners(port: number): Promise<number[]>
  /** The path of a process's executable. */
  executable(pid: number): Promise<string | undefined>
  /** The bundle id of the app at a path that ends in `.app`. */
  bundleId(app: string): Promise<string | undefined>
  /** The addresses of this machine's own network interfaces. */
  addresses(): string[]
  /** The addresses a host name leads to, found the way a connection to it finds them. */
  resolve(name: string): Promise<string[]>
}

// By full path, so a shell alias or a PATH entry never answers. A tool that is missing or slow answers nothing.
const run = (file: string, args: string[]): Promise<string> => new Promise(resolve => {
  execFile(file, args, { timeout: 3_000, encoding: 'utf8' }, (error, stdout) => resolve(error ? '' : String(stdout)))
})

export const localProbe: BrowserProbe = {
  listeners: async port => [...new Set((await run('/usr/sbin/lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fp'])).split('\n').filter(line => /^p\d+$/.test(line)).map(line => Number(line.slice(1))))],
  executable: async pid => (await run('/bin/ps', ['-ww', '-o', 'comm=', '-p', String(pid)])).trim() || undefined,
  bundleId: async app => (await run('/usr/bin/plutil', ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', `${app}/Contents/Info.plist`])).trim() || undefined,
  addresses: () => Object.values(networkInterfaces()).flatMap(entries => (entries ?? []).map(entry => entry.address)),
  resolve: name => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${name} did not resolve in time`)), 2_000)
    lookup(name, { all: true }).then(found => resolve(found.map(entry => entry.address)), reject).finally(() => clearTimeout(timer))
  }),
}

/** Addresses that are this machine whatever its interfaces are: loopback, and the unspecified address, since a connection to it reaches this host. */
const ALWAYS_HERE: readonly (readonly [string, number, 'ipv4' | 'ipv6'])[] = [['127.0.0.0', 8, 'ipv4'], ['0.0.0.0', 32, 'ipv4'], ['::1', 128, 'ipv6'], ['::', 128, 'ipv6']]
const family = (address: string): 'ipv4' | 'ipv6' => isIP(address) === 6 ? 'ipv6' : 'ipv4'

/**
 * Where an endpoint's host is, going by its addresses and not by how it is written: `here` when every address is
 * this machine's (loopback, the unspecified address, an address of one of its interfaces), `elsewhere` when none
 * is, `both` for a name that leads to each. An IPv6 address that carries an IPv4 one counts as that one.
 * `localhost` and the names under it are this machine by definition (RFC 6761), with or without the root dot; any
 * other name is resolved. Throws when a name does not resolve.
 */
async function placeOf(hostname: string, probe: BrowserProbe): Promise<'here' | 'elsewhere' | 'both'> {
  const host = hostname.replace(/^\[|\]$/g, '')
  const name = host.toLowerCase().replace(/\.$/, '')
  if (name === 'localhost' || name.endsWith('.localhost')) return 'here'
  const mine = new BlockList()
  for (const [network, prefix, kind] of ALWAYS_HERE) mine.addSubnet(network, prefix, kind)
  for (const address of probe.addresses()) if (isIP(address)) mine.addAddress(address, family(address))
  // A resolver may name the interface a link-local address belongs to (`fe80::1%en0`); the address is what counts.
  const addresses = isIP(host) ? [host] : (await probe.resolve(host)).map(address => address.replace(/%.*$/, ''))
  if (!addresses.length) throw new Error(`${host} has no address`)
  const here = addresses.filter(address => isIP(address) !== 0 && mine.check(address, family(address))).length
  return here === addresses.length ? 'here' : here ? 'both' : 'elsewhere'
}

// The outermost app: a browser's helper processes live in apps inside it.
const APP = /^(.+?\.app)\/Contents\//

/**
 * The app behind a DevTools endpoint. `browserPid` asks the browser for its own process id; it is called only for
 * an endpoint that is on this machine and nowhere else, and that something listens on. Never throws: what cannot
 * be established is a `reason`.
 */
export async function identifyBrowser(endpoint: string, browserPid: () => Promise<number | undefined>, probe: BrowserProbe = localProbe): Promise<BrowserIdentity> {
  let url: URL
  try { url = new URL(endpoint) } catch { return { reason: 'the endpoint is not a URL' } }
  let place: Awaited<ReturnType<typeof placeOf>>
  try { place = await placeOf(url.hostname, probe) } catch (error) { return { reason: `where the endpoint is could not be told: ${error instanceof Error ? error.message : String(error)}` } }
  if (place === 'elsewhere') return { reason: 'the endpoint is on another machine' }
  const port = Number(url.port) || (url.protocol === 'wss:' || url.protocol === 'https:' ? 443 : 80)
  try {
    const appOf = async (pid: number): Promise<string | undefined> => {
      const app = APP.exec(await probe.executable(pid) ?? '')?.[1]
      return app ? probe.bundleId(app) : undefined
    }
    const pids = await probe.listeners(port)
    if (!pids.length) return { reason: 'no process of this user listens on the port' }
    // A name that leads here and elsewhere may have been followed to the other machine, where a browser's process
    // id means nothing here: what listens here is held against the page, and nobody is taken for its browser.
    const pid = place === 'here' ? await browserPid() : undefined
    if (pid !== undefined && pids.includes(pid)) {
      const bundle = await appOf(pid)
      return bundle ? { bundle } : { reason: 'the browser is not an app with a bundle id' }
    }
    // Something listens that is not known to be the browser: a port forward, or a browser that will not say.
    const listener = (await Promise.all(pids.map(appOf))).find(Boolean)
    const reason = place === 'both' ? 'the endpoint\'s name leads to this machine and to another one'
      : pid === undefined ? 'the browser did not say which process it is' : 'the process that listens on the port is not the browser'
    return { ...(listener ? { listener } : {}), reason }
  } catch (error) {
    return { reason: `the listening process could not be read: ${error instanceof Error ? error.message : String(error)}` }
  }
}
