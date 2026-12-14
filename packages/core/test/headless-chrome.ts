import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ScreenRefusal } from '../src/types.ts'
import { CdpBackend } from '../src/capabilities/index.ts'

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

export interface TestChrome {
  port: number
  /** The browser's first tab showing this HTML, attached and loaded. */
  open(html: string): Promise<CdpBackend>
  stop(): Promise<void>
}

/** A headless Chrome of our own on a free port, with a profile that is removed with it. */
export async function headlessChrome(): Promise<TestChrome> {
  const profile = mkdtempSync(join(tmpdir(), 'clara-pages-'))
  const proc = spawn(installedChrome()!, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] })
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
      const timer = setTimeout(() => reject(new Error(`Chrome did not start: ${stderr}`)), 20_000)
      proc.stderr.on('data', chunk => {
        stderr += String(chunk)
        const match = stderr.match(/DevTools listening on ws:\/\/[^:]+:(\d+)\//)
        if (match) { clearTimeout(timer); resolve(Number(match[1])) }
      })
      proc.once('exit', code => { clearTimeout(timer); reject(new Error(`Chrome exited (${code}): ${stderr}`)) })
    })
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
