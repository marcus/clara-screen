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
  /**
   * The lookup could not find out what listens this time: a tool that failed or was slow, a name that did not
   * resolve, a browser that could not be asked while two apps listen. That is not an answer, and the next lookup
   * may have one: until then policy does not know which app's rule the page is under.
   */
  undecided?: true
  /**
   * The browser could not be asked which process it is, and what listens on the port was read: one app at most,
   * which `listener` holds against the page. Whichever listener the browser is, no rule stricter than that can
   * follow, so this is an answer for now. The next lookup may name the browser, and with it the page's own rule.
   */
  unasked?: true
}

/** What identifyBrowser() asks of this machine, so a test can answer instead. */
export interface BrowserProbe {
  /**
   * The ids of the processes that listen on a TCP port here. With `pid`, that process alone is looked at, and it is
   * the only id that can come back: several times quicker than looking at every process there is.
   */
  listeners(port: number, pid?: number): Promise<number[]>
  /** The path of a process's executable. */
  executable(pid: number): Promise<string | undefined>
  /** The bundle id of the app at a path that ends in `.app`. */
  bundleId(app: string): Promise<string | undefined>
  /** The addresses of this machine's own network interfaces. */
  addresses(): string[]
  /** The addresses a host name leads to, found the way a connection to it finds them. */
  resolve(name: string): Promise<string[]>
}

/**
 * Runs a tool and gives what it printed. Exit status 1 is how each tool here says there is none (nobody listens,
 * no such process, no such key), and that is an answer: nothing. A tool that is missing, slow, stopped, or ends
 * any other way has not answered, and that is an error: it must never read as "none".
 */
const run = (file: string, args: string[], timeout: number, stop?: AbortSignal): Promise<string> => new Promise((resolve, reject) => {
  execFile(file, args, { timeout, encoding: 'utf8', ...(stop ? { signal: stop } : {}) }, (error, stdout) => {
    if (!error) resolve(String(stdout))
    else if (error.code === 1) resolve('')
    else reject(new Error(error.code === 'ENOENT' ? `${file} is missing` : error.name === 'AbortError' ? `${file} was stopped` : error.killed ? `${file} did not answer in time` : `${file} failed with status ${error.code ?? error.signal}`))
  })
})

/**
 * What this machine says of its processes, ports and apps. The tools are named by full path, so a shell alias or
 * a PATH entry never answers. `tools` and `timeoutMs` are there for a test, to put a stand-in in a tool's place.
 * `stop` ends whatever is still running when it fires: a tool is killed, and a name is no longer waited for.
 */
export function machineProbe(tools: { lsof: string; ps: string; plutil: string } = { lsof: '/usr/sbin/lsof', ps: '/bin/ps', plutil: '/usr/bin/plutil' }, timeoutMs = 3_000, stop?: AbortSignal): BrowserProbe {
  return {
    listeners: async (port, pid) => {
      const found = await run(tools.lsof, ['-nP', ...(pid === undefined ? [] : ['-a', '-p', String(pid)]), `-iTCP:${port}`, '-sTCP:LISTEN', '-Fp'], timeoutMs, stop)
      return [...new Set(found.split('\n').filter(line => /^p\d+$/.test(line)).map(line => Number(line.slice(1))))]
    },
    executable: async pid => (await run(tools.ps, ['-ww', '-o', 'comm=', '-p', String(pid)], timeoutMs, stop)).trim() || undefined,
    bundleId: async app => (await run(tools.plutil, ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', `${app}/Contents/Info.plist`], timeoutMs, stop)).trim() || undefined,
    addresses: () => Object.values(networkInterfaces()).flatMap(entries => (entries ?? []).map(entry => entry.address)),
    resolve: name => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${name} did not resolve in time`)), 2_000)
      const stopped = (): void => { clearTimeout(timer); reject(new Error(`resolving ${name} was stopped`)) }
      if (stop?.aborted) stopped()
      else stop?.addEventListener('abort', stopped, { once: true })
      lookup(name, { all: true }).then(found => resolve(found.map(entry => entry.address)), reject).finally(() => { clearTimeout(timer); stop?.removeEventListener('abort', stopped) })
    }),
  }
}

export const localProbe: BrowserProbe = machineProbe()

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
 * The app behind a DevTools endpoint. `browserPid` asks the browser for its own process id: undefined when the
 * browser will not say, a throw when it could not be asked. It is called only for an endpoint that is on this
 * machine and nowhere else. Never throws: what cannot be established is a `reason`, and what could not be found
 * out this time is `undecided` as well.
 *
 * Every call on a page with no native window waits for this once per process, so the common case is the quick
 * one: the browser is asked first, and only the process it names is looked at. Everything that listens on the
 * port is looked at when that process is not among them, or the browser named none.
 */
export async function identifyBrowser(endpoint: string, browserPid: () => Promise<number | undefined>, probe: BrowserProbe = localProbe): Promise<BrowserIdentity> {
  let url: URL
  try { url = new URL(endpoint) } catch { return { reason: 'the endpoint is not a URL' } }
  const said = (error: unknown): string => error instanceof Error ? error.message : String(error)
  let place: Awaited<ReturnType<typeof placeOf>>
  try { place = await placeOf(url.hostname, probe) } catch (error) { return { reason: `where the endpoint is could not be told: ${said(error)}`, undecided: true } }
  if (place === 'elsewhere') return { reason: 'the endpoint is on another machine' }
  const port = Number(url.port) || (url.protocol === 'wss:' || url.protocol === 'https:' ? 443 : 80)
  try {
    const appOf = async (pid: number): Promise<string | undefined> => {
      const app = APP.exec(await probe.executable(pid) ?? '')?.[1]
      return app ? probe.bundleId(app) : undefined
    }
    // A name that leads here and elsewhere may have been followed to the other machine, where a browser's process
    // id means nothing here: what listens here is held against the page, and nobody is taken for its browser.
    let pid: number | undefined, unasked: string | undefined
    if (place === 'here') { try { pid = await browserPid() } catch (error) { unasked = said(error) } }
    if (pid !== undefined) {
      const [listening, bundle] = await Promise.all([probe.listeners(port, pid), appOf(pid)])
      if (listening.includes(pid)) return bundle ? { bundle } : { reason: 'the browser is not an app with a bundle id' }
    }
    const pids = await probe.listeners(port)
    if (!pids.length) return { reason: 'no process of this user listens on the port' }
    // Something listens that is not known to be the browser: a port forward, or a browser that will not say. One
    // that could not be asked may yet turn out to be a listener. Its app is held against the page meanwhile, which
    // settles what policy needs unless two apps listen: then the browser may be either, and that question is open.
    const apps = [...new Set((await Promise.all(pids.map(appOf))).filter((app): app is string => Boolean(app)))]
    const listener = apps[0]
    if (place === 'both') return { ...(listener ? { listener } : {}), reason: 'the endpoint\'s name leads to this machine and to another one' }
    if (unasked !== undefined) return { ...(listener ? { listener } : {}), reason: `the browser could not be asked which process it is: ${unasked}`, ...(apps.length > 1 ? { undecided: true as const } : { unasked: true as const }) }
    return { ...(listener ? { listener } : {}), reason: pid === undefined ? 'the browser did not say which process it is' : 'the process that listens on the port is not the browser' }
  } catch (error) {
    return { reason: `the listening process could not be read: ${said(error)}`, undecided: true }
  }
}
