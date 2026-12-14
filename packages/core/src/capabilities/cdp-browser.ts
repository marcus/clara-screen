/**
 * Which app serves a DevTools endpoint. A page with no native window has no owner the helper can name, so policy
 * needs another way to learn whose rules apply to it: the app whose process listens on the endpoint's port on this
 * Mac, and only when the browser says that process is its own. A port forward listens too (an ssh tunnel, a
 * container's published port) and is not the browser. Nothing here asks anything of a page.
 */
import { execFile } from 'node:child_process'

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
}

// By full path, so a shell alias or a PATH entry never answers. A tool that is missing or slow answers nothing.
const run = (file: string, args: string[]): Promise<string> => new Promise(resolve => {
  execFile(file, args, { timeout: 3_000, encoding: 'utf8' }, (error, stdout) => resolve(error ? '' : String(stdout)))
})

export const localProbe: BrowserProbe = {
  listeners: async port => [...new Set((await run('/usr/sbin/lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fp'])).split('\n').filter(line => /^p\d+$/.test(line)).map(line => Number(line.slice(1))))],
  executable: async pid => (await run('/bin/ps', ['-ww', '-o', 'comm=', '-p', String(pid)])).trim() || undefined,
  bundleId: async app => (await run('/usr/bin/plutil', ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', `${app}/Contents/Info.plist`])).trim() || undefined,
}

const LOOPBACK = /^(localhost|127(\.\d{1,3}){3}|::1)$/i
// The outermost app: a browser's helper processes live in apps inside it.
const APP = /^(.+?\.app)\/Contents\//

/**
 * The app behind a DevTools endpoint. `browserPid` asks the browser for its own process id; it is called only for
 * an endpoint on this machine that something listens on. Never throws: what cannot be established is a `reason`.
 */
export async function identifyBrowser(endpoint: string, browserPid: () => Promise<number | undefined>, probe: BrowserProbe = localProbe): Promise<BrowserIdentity> {
  let url: URL
  try { url = new URL(endpoint) } catch { return { reason: 'the endpoint is not a URL' } }
  if (!LOOPBACK.test(url.hostname.replace(/^\[|\]$/g, ''))) return { reason: 'the endpoint is on another machine' }
  const port = Number(url.port) || (url.protocol === 'wss:' || url.protocol === 'https:' ? 443 : 80)
  try {
    const appOf = async (pid: number): Promise<string | undefined> => {
      const app = APP.exec(await probe.executable(pid) ?? '')?.[1]
      return app ? probe.bundleId(app) : undefined
    }
    const pids = await probe.listeners(port)
    if (!pids.length) return { reason: 'no process of this user listens on the port' }
    const pid = await browserPid()
    if (pid !== undefined && pids.includes(pid)) {
      const bundle = await appOf(pid)
      return bundle ? { bundle } : { reason: 'the browser is not an app with a bundle id' }
    }
    // Something listens that is not known to be the browser: a port forward, or a browser that will not say.
    const listener = (await Promise.all(pids.map(appOf))).find(Boolean)
    return { ...(listener ? { listener } : {}), reason: pid === undefined ? 'the browser did not say which process it is' : 'the process that listens on the port is not the browser' }
  } catch (error) {
    return { reason: `the listening process could not be read: ${error instanceof Error ? error.message : String(error)}` }
  }
}
