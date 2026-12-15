import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ScreenRefusal } from '../src/types.ts'
import { CdpBackend, listCdpTargets } from '../src/capabilities/index.ts'
import type { WebSocketLike } from '../src/capabilities/index.ts'

const CHROME_PATHS = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
]

/** The Chrome on this machine, or the one CHROME_BIN names. Null when there is none: tests that need one skip. */
export const installedChrome = (): string | null => {
  const wanted = process.env.CHROME_BIN
  if (wanted) return existsSync(wanted) ? wanted : null
  return CHROME_PATHS.find(p => existsSync(p)) ?? null
}

export const needsChrome = { skip: installedChrome() ? false : 'no Chrome on this machine' }

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

/**
 * How long a browser that was just started is given for each of its first answers, in milliseconds: its DevTools
 * port, the list of its pages and each of the first commands its page is sent. A browser gives these only once it
 * has started, which can take far longer than any answer after that. On a busy machine it has taken longer than the
 * 2 s the library gives a list of pages and the 10 s it gives a DevTools call, and those are waits a test times.
 */
export const BROWSER_START_MS = 60_000

/**
 * The first commands the page of a started browser is sent, to see that it answers: its own thread, a script, and
 * what draws it. The override overrides nothing (0 leaves a size and a scale as they are), so the page is as it was
 * when the connection that sent it is closed.
 */
const FIRST_COMMANDS: [method: string, params: Record<string, unknown>][] = [
  ['Page.enable', {}],
  ['Runtime.evaluate', { expression: '1', returnByValue: true }],
  ['Emulation.setDeviceMetricsOverride', { width: 0, height: 0, deviceScaleFactor: 0, mobile: false }],
]

/** What a test is told of a browser that was started and did not answer as a started one does. It is never the call the test times. */
const notStarted = (what: string): Error => new Error(`the browser did not start: ${what}`)

/**
 * Waits for a browser that has printed its DevTools port to answer as a started one does: it lists a page, and that
 * page answers its first commands, each within `limit` (BROWSER_START_MS). They go over a connection of their own,
 * which is closed again. What runs out here is the start, and the error says so. A test's own calls come after it
 * with the library's waits, so what runs out there is the call under test. `gone` says that the browser's process
 * has ended, which ends the wait for its list. `webSocket` stands in for the page's socket where a test has no
 * browser.
 */
export async function browserAnswers(port: number, options: { limit?: number; gone?: () => boolean; webSocket?: (url: string) => WebSocketLike } = {}): Promise<void> {
  const limit = options.limit ?? BROWSER_START_MS
  const within = `in ${limit / 1000} s`
  const until = Date.now() + limit
  // The port is printed before the first page is listed, and before the list is answered at all.
  let wsUrl: string | undefined
  let last = ''
  while (!wsUrl) {
    const left = until - Date.now()
    if (left <= 0) throw notStarted(`it listed no page at its DevTools port ${within} (${last})`)
    if (options.gone?.()) throw notStarted(`it exited before it listed a page at its DevTools port${last && ` (${last})`}`)
    try {
      // One ask is given 5 s at most and then made again: an ask that a starting browser took and never answered
      // must not use up the whole wait.
      wsUrl = (await listCdpTargets(`http://127.0.0.1:${port}`, Math.min(left, 5_000)))[0]?.webSocketDebuggerUrl
      last = 'its list had no page'
    } catch (error) { last = error instanceof Error ? error.message : String(error) }
    if (!wsUrl) await sleep(Math.min(100, Math.max(0, until - Date.now())))
  }
  const page = new CdpBackend({ wsUrl, timeoutMs: limit, connectTimeoutMs: limit, stallMs: limit, ...(options.webSocket ? { webSocket: options.webSocket } : {}) })
  try {
    for (const [method, params] of FIRST_COMMANDS) {
      try { await page.send(method, params) } catch (error) {
        if (!(error instanceof ScreenRefusal) || (error.code !== 'timeout' && error.code !== 'unavailable')) throw error
        throw notStarted(error.code === 'timeout' ? `it gave no answer to ${method}, one of its first commands, ${within}`
          : `its DevTools connection failed at ${method}, one of its first commands (${error.message})`)
      }
    }
  } finally { page.close() }
}

export interface TestChrome {
  /** The browser's DevTools port. The browser has answered as a started one does (browserAnswers). */
  port: number
  /** The browser's first tab showing this HTML, attached and loaded. */
  open(html: string): Promise<CdpBackend>
  stop(): Promise<void>
}

/**
 * A headless Chrome of our own on a free port, with a profile that is removed with it. It is returned once it has
 * started: it printed its port, listed its first page, and that page answered its first commands (browserAnswers).
 * Every test that starts a real browser starts it here, so that none of them times a browser that is still
 * starting. A browser that does not start is an error that says so, and it is stopped. `flags` are added to the
 * command line.
 */
export async function headlessChrome(flags: string[] = []): Promise<TestChrome> {
  const profile = mkdtempSync(join(tmpdir(), 'clara-pages-'))
  const proc = spawn(installedChrome()!, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', ...flags, '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] })
  const pages: CdpBackend[] = []
  const stop = async (): Promise<void> => {
    for (const page of pages) page.close()
    const gone = new Promise<void>(r => proc.once('exit', () => r()))
    proc.kill('SIGTERM')
    await Promise.race([gone, new Promise<void>(r => setTimeout(() => { proc.kill('SIGKILL'); r() }, 3000))])
    rmSync(profile, { recursive: true, force: true, maxRetries: 3 })
  }
  try {
    const port = await new Promise<number>((resolve, reject) => {
      let stderr = ''
      const timer = setTimeout(() => reject(notStarted(`it printed no DevTools port in ${BROWSER_START_MS / 1000} s. It wrote: ${stderr}`)), BROWSER_START_MS)
      proc.stderr.on('data', chunk => {
        stderr += String(chunk)
        const match = stderr.match(/DevTools listening on ws:\/\/[^:]+:(\d+)\//)
        if (match) { clearTimeout(timer); resolve(Number(match[1])) }
      })
      proc.once('exit', code => { clearTimeout(timer); reject(notStarted(`it exited (${code}) before it printed a DevTools port. It wrote: ${stderr}`)) })
    })
    await browserAnswers(port, { gone: () => proc.exitCode !== null || proc.signalCode !== null })
    // Chrome can announce its port before the first tab is ready. Retry discovery only, never a page action.
    const firstTab = async (): Promise<CdpBackend> => {
      for (let attempt = 0; ; attempt++) {
        try { return await CdpBackend.discover(`http://127.0.0.1:${port}`) }
        catch (error) {
          if (attempt >= 3 || proc.exitCode !== null || proc.signalCode !== null || !(error instanceof ScreenRefusal)
              || (error.code !== 'no_window' && !error.retryable)) throw error
          await sleep(100 * (attempt + 1))
        }
      }
    }
    const open = async (html: string): Promise<CdpBackend> => {
      const page = await firstTab()
      pages.push(page)
      const url = `data:text/html;base64,${Buffer.from(html).toString('base64')}`
      await page.send('Page.navigate', { url })
      for (let i = 0; i < 400; i += 1) {
        // The old document can still answer, or nothing can, while the new one loads.
        if (await page.evaluate(`document.readyState === 'complete' && location.href === ${JSON.stringify(url)}`).catch(() => false)) return page
        await sleep(25)
      }
      throw new Error('the test page did not load')
    }
    return { port, open, stop }
  } catch (error) { await stop(); throw error }
}
