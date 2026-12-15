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
  /** Every app that listens on the port and is not known to be the browser. Policy may hold their rules against a page, never for it. */
  listeners?: string[]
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
   * which `listeners` holds against the page. The page is an unidentified one for now, held as any such page is,
   * and the browser is asked again: the next lookup may name it, and with it the page's own rule.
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

/** How long a caller waits for the addresses of a name, its time in line included. */
const NAME_WAIT_MS = 2_000
/** How many of the system's lookups this process runs at once. */
const LOOKUPS_AT_ONCE = 2

/** A name's turn at the system's lookup. */
export interface NameLookup {
  /** The addresses the name leads to, or the error its lookup ended with, as it was thrown. */
  found: Promise<string[]>
  /** Takes the name out of the line when its lookup has not begun. One that has begun runs to its end. */
  leave(): void
}

/**
 * Looks names up through `find`, `atOnce` at a time. The system's lookup cannot be cancelled. One whose caller has
 * stopped waiting runs on to its own end, which can be half a minute, on one of the few threads a process has for
 * lookups, files and hashing together (four, unless its host set another number). Left unbounded, a handful of
 * names that do not answer hold every one of them. So:
 *
 * - No more than `atOnce` lookups run. A lookup keeps its place until it ends, not until its caller stops waiting.
 * - A name that is asked for while its lookup runs joins that lookup: asking again starts no second one.
 * - A name that finds every place taken waits in line, and `leave` takes it out, so that no lookup begins for a
 *   caller that has stopped waiting.
 *
 * Nothing is kept of a lookup that has ended. The next call for its name looks it up afresh.
 */
export function nameLookups(find: (name: string) => Promise<string[]>, atOnce = LOOKUPS_AT_ONCE): (name: string) => NameLookup {
  const running = new Map<string, Promise<string[]>>()
  const line: { name: string; join(found: Promise<string[]>): void }[] = []
  const begin = (name: string): Promise<string[]> => {
    // Whatever `find` does, a throw of its own included, is the lookup's end.
    const found = (async () => find(name))()
    running.set(name, found)
    const ended = (): void => {
      running.delete(name)
      const next = line[0]
      if (!next) return
      // The first in line begins, and every caller in line for that name goes with it.
      const begun = begin(next.name)
      for (const waiter of line.filter(waiter => waiter.name === next.name)) {
        line.splice(line.indexOf(waiter), 1)
        waiter.join(begun)
      }
    }
    found.then(ended, ended)
    return found
  }
  return name => {
    const going = running.get(name)
    if (going) return { found: going, leave: () => {} }
    if (running.size < atOnce) return { found: begin(name), leave: () => {} }
    let waiter!: (typeof line)[number]
    const found = new Promise<string[]>(join => { waiter = { name, join }; line.push(waiter) })
    return { found, leave: () => { const at = line.indexOf(waiter); if (at >= 0) line.splice(at, 1) } }
  }
}

/** The one line for the system's lookups of this process: its threads are shared by every probe it makes. */
const SYSTEM_LOOKUPS = nameLookups(async name => (await lookup(name, { all: true })).map(entry => entry.address))

/**
 * What this machine says of its processes, ports and apps. The tools are named by full path, so a shell alias or
 * a PATH entry never answers. `tools` and `timeoutMs` are there for a test, to put a stand-in in a tool's place,
 * and so is `names`: the line names are looked up in, and how long a caller waits for one.
 * `stop` ends whatever is still running when it fires: a tool is killed, and a name is no longer waited for.
 */
export function machineProbe(tools: { lsof: string; ps: string; plutil: string } = { lsof: '/usr/sbin/lsof', ps: '/bin/ps', plutil: '/usr/bin/plutil' }, timeoutMs = 3_000, stop?: AbortSignal, names: { lookups?: (name: string) => NameLookup; waitMs?: number } = {}): BrowserProbe {
  const lookups = names.lookups ?? SYSTEM_LOOKUPS, nameWaitMs = names.waitMs ?? NAME_WAIT_MS
  return {
    listeners: async (port, pid) => {
      const found = await run(tools.lsof, ['-nP', ...(pid === undefined ? [] : ['-a', '-p', String(pid)]), `-iTCP:${port}`, '-sTCP:LISTEN', '-Fp'], timeoutMs, stop)
      return [...new Set(found.split('\n').filter(line => /^p\d+$/.test(line)).map(line => Number(line.slice(1))))]
    },
    executable: async pid => (await run(tools.ps, ['-ww', '-o', 'comm=', '-p', String(pid)], timeoutMs, stop)).trim() || undefined,
    bundleId: async app => (await run(tools.plutil, ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', `${app}/Contents/Info.plist`], timeoutMs, stop)).trim() || undefined,
    addresses: () => Object.values(networkInterfaces()).flatMap(entries => (entries ?? []).map(entry => entry.address)),
    resolve: name => new Promise((resolve, reject) => {
      // A probe that is stopped already looks nothing up.
      if (stop?.aborted) { reject(new Error(`resolving ${name} was stopped`)); return }
      const asked = lookups(name)
      // However the wait ends, it leaves nothing behind: no timer, no listener, and no place in line.
      const over = (settle: () => void): void => { clearTimeout(timer); stop?.removeEventListener('abort', stopped); asked.leave(); settle() }
      const timer = setTimeout(() => over(() => reject(new Error(`${name} did not resolve in time`))), nameWaitMs)
      const stopped = (): void => over(() => reject(new Error(`resolving ${name} was stopped`)))
      stop?.addEventListener('abort', stopped, { once: true })
      // Each caller has a list of its own: several can share one lookup.
      asked.found.then(found => over(() => resolve([...found])), error => over(() => reject(error)))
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
    // Something listens that is not known to be the browser: a port forward, or a browser that will not say. Every
    // app among them is held against the page. A browser that could not be asked may yet turn out to be a
    // listener: with one app there the page is an unidentified one meanwhile, and with two that question is open.
    const apps = [...new Set((await Promise.all(pids.map(appOf))).filter((app): app is string => Boolean(app)))]
    const listeners = apps.length ? { listeners: apps } : {}
    if (place === 'both') return { ...listeners, reason: 'the endpoint\'s name leads to this machine and to another one' }
    if (unasked !== undefined) return { ...listeners, reason: `the browser could not be asked which process it is: ${unasked}`, ...(apps.length > 1 ? { undecided: true as const } : { unasked: true as const }) }
    return { ...listeners, reason: pid === undefined ? 'the browser did not say which process it is' : 'the process that listens on the port is not the browser' }
  } catch (error) {
    return { reason: `the listening process could not be read: ${said(error)}`, undecided: true }
  }
}
