// The deterministic baseline: headless Chrome driven over the DevTools protocol, targets found in the DOM, input
// sent as real mouse and wheel events at the element's place. No model and no Dexter. It answers "how fast and how
// right is this task when the structure is readable", which is what a pointer model's numbers are compared against.
//
// CdpPage and runWebTask are shared with the Dexter driver, which swaps only how a pointer step is carried out.
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { EvalTask, TargetHint, TaskStep, VerifierSpec } from '../../tasks/types.ts';
import { skipped } from '../types.ts';
import type { Availability, EvalDriver, EvalTaskResult } from '../types.ts';

export const VIEW = { width: 1280, height: 800 };
export interface View {
  width: number;
  height: number;
}
/** The viewport a task's page is shown in: its own when it names one, 1280 by 800 otherwise. */
export function viewOf(task: EvalTask): View {
  return task.surface.kind === 'web-inline' && task.surface.viewport ? task.surface.viewport : VIEW;
}
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
/** A deadline to race against: it never keeps the process alive once the race is won. */
const deadline = (ms: number) => new Promise<void>(r => setTimeout(r, ms).unref());

const CHROME_PATHS = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
];

export function findChrome(explicit?: string): string | null {
  const wanted = explicit ?? process.env.CHROME_BIN;
  if (wanted) return existsSync(wanted) ? wanted : null;
  return CHROME_PATHS.find(p => existsSync(p)) ?? null;
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * How long a command waits for the browser's answer, in milliseconds. The commands a page is set up with are the
 * first a browser is sent, and it answers them only once it has started, which can take far longer than any answer
 * after that. They wait `first`. Every command after them waits `later`.
 */
export interface AnswerLimits {
  first: number;
  later: number;
}
export const ANSWER_LIMITS: AnswerLimits = { first: 60_000, later: 15_000 };
type Button = 'left' | 'right';

/** One headless Chrome page: a process, a profile folder of its own, and a DevTools socket. */
export class CdpPage {
  private nextId = 0;
  private pending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }>();
  private loadWaiters: (() => void)[] = [];
  private proc: ChildProcess;
  private ws: WebSocket;
  private profile: string;
  /** How long this page's commands wait for their answers. */
  readonly limits: AnswerLimits;
  /** The viewport in CSS pixels, at one device pixel each. */
  view: View = { ...VIEW };
  /** Where the pointer is and which buttons are down, as the page last heard. */
  x = VIEW.width / 2;
  y = VIEW.height / 2;
  leftDown = false;
  rightDown = false;

  private constructor(proc: ChildProcess, ws: WebSocket, profile: string, limits: AnswerLimits) {
    this.proc = proc;
    this.ws = ws;
    this.profile = profile;
    this.limits = limits;
    ws.addEventListener('message', ev => this.onMessage(String(ev.data)));
    ws.addEventListener('close', () => {
      for (const p of this.pending.values()) p.reject(new Error('the DevTools socket closed'));
      this.pending.clear();
    });
  }

  /** `limits` shortens or lengthens the waits for answers (ANSWER_LIMITS): a test of the waits gives its own. */
  static async launch(chromePath?: string, limits: Partial<AnswerLimits> = {}): Promise<CdpPage> {
    const chrome = findChrome(chromePath);
    if (!chrome) throw new Error('no Chrome found; set CHROME_BIN or pass --chrome');
    const profile = mkdtempSync(join(tmpdir(), 'clara-eval-chrome-'));
    const proc = spawn(
      chrome,
      [
        '--headless=new',
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
        '--hide-scrollbars',
        `--window-size=${VIEW.width},${VIEW.height}`,
        '--remote-debugging-port=0',
        `--user-data-dir=${profile}`,
        'about:blank',
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    );
    try {
      const port = await new Promise<number>((ok, fail) => {
        let err = '';
        const timer = setTimeout(() => fail(new Error('Chrome did not print a DevTools port within 15 s')), 15000);
        proc.stderr!.on('data', (chunk: Buffer) => {
          err += chunk.toString();
          const m = /DevTools listening on ws:\/\/[^:]+:(\d+)\//.exec(err);
          if (m) {
            clearTimeout(timer);
            ok(Number(m[1]));
          }
        });
        proc.once('exit', code => {
          clearTimeout(timer);
          fail(new Error(`Chrome exited (${code}) before DevTools was up`));
        });
      });
      let wsUrl = '';
      for (let i = 0; i < 50 && !wsUrl; i++) {
        const tabs = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()) as { type: string; webSocketDebuggerUrl?: string }[];
        wsUrl = tabs.find(t => t.type === 'page' && t.webSocketDebuggerUrl)?.webSocketDebuggerUrl ?? '';
        if (!wsUrl) await sleep(100);
      }
      if (!wsUrl) throw new Error('Chrome has no page target');
      const ws = new WebSocket(wsUrl);
      await new Promise<void>((ok, fail) => {
        ws.addEventListener('open', () => ok(), { once: true });
        ws.addEventListener('error', () => fail(new Error('could not open the DevTools socket')), { once: true });
      });
      const page = new CdpPage(proc, ws, profile, { ...ANSWER_LIMITS, ...limits });
      await page.ask('Emulation.setDeviceMetricsOverride', { ...VIEW, deviceScaleFactor: 1, mobile: false }, true);
      await page.ask('Page.enable', {}, true);
      return page;
    } catch (e) {
      proc.kill('SIGKILL');
      rmSync(profile, { recursive: true, force: true });
      throw e;
    }
  }

  private onMessage(text: string): void {
    const msg = JSON.parse(text) as { id?: number; method?: string; result?: Record<string, unknown>; error?: { message: string } };
    if (msg.method === 'Page.loadEventFired') this.loadWaiters.splice(0).forEach(f => f());
    if (msg.id === undefined) return;
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    if (msg.error) p.reject(new Error(msg.error.message));
    else p.resolve(msg.result ?? {});
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    return this.ask(method, params, false);
  }

  /**
   * One command and its answer. `first` is for the commands a page is set up with: they wait the longer time, and
   * when it runs out the error says that the browser did not answer as it started, which is another failure than a
   * page that stopped answering later.
   */
  private ask(method: string, params: Record<string, unknown>, first: boolean): Promise<Record<string, unknown>> {
    const id = ++this.nextId;
    const limit = first ? this.limits.first : this.limits.later;
    return new Promise((ok, fail) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        fail(new Error(first ? `the browser gave no answer to ${method}, one of its first commands, in ${limit / 1000} s` : `CDP ${method} timed out`));
      }, limit);
      this.pending.set(id, {
        resolve: v => (clearTimeout(timer), ok(v)),
        reject: e => (clearTimeout(timer), fail(new Error(`CDP ${method}: ${e.message}`))),
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  /** Resize the viewport. The pointer goes back to the middle at the next navigate. */
  async setViewport(view: View): Promise<void> {
    if (view.width === this.view.width && view.height === this.view.height) return;
    await this.send('Emulation.setDeviceMetricsOverride', { width: view.width, height: view.height, deviceScaleFactor: 1, mobile: false });
    this.view = { width: view.width, height: view.height };
  }

  /** Load a URL from scratch and wait for its load event, so each task starts from the page's first state. */
  async navigate(url: string): Promise<void> {
    const loaded = new Promise<void>(ok => this.loadWaiters.push(ok));
    await this.send('Page.navigate', { url });
    await Promise.race([loaded, deadline(10000)]);
    this.leftDown = this.rightDown = false;
    this.x = this.view.width / 2;
    this.y = this.view.height / 2;
    await sleep(150);
  }

  async eval(expression: string): Promise<unknown> {
    const r = (await this.send('Runtime.evaluate', { expression, returnByValue: true })) as {
      result?: { value?: unknown };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    };
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? 'page script threw');
    return r.result?.value;
  }

  private buttons(): number {
    return (this.leftDown ? 1 : 0) | (this.rightDown ? 2 : 0);
  }

  async move(x: number, y: number): Promise<void> {
    this.x = Math.max(0, Math.min(this.view.width - 1, x));
    this.y = Math.max(0, Math.min(this.view.height - 1, y));
    // A move with a button held names that button: without it Chrome's own controls (a range thumb) do not drag.
    const button = this.leftDown ? 'left' : this.rightDown ? 'right' : 'none';
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: this.x, y: this.y, button, buttons: this.buttons() });
  }

  async press(button: Button): Promise<void> {
    if (button === 'left') this.leftDown = true;
    else this.rightDown = true;
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: this.x, y: this.y, button, buttons: this.buttons(), clickCount: 1 });
  }

  async release(button: Button): Promise<void> {
    if (button === 'left') this.leftDown = false;
    else this.rightDown = false;
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: this.x, y: this.y, button, buttons: this.buttons(), clickCount: 1 });
  }

  async wheel(deltaY: number): Promise<void> {
    await this.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: this.x, y: this.y, deltaX: 0, deltaY });
  }

  async insertText(text: string): Promise<void> {
    await this.send('Input.insertText', { text });
  }

  async key(combo: string): Promise<void> {
    const parts = combo.toLowerCase().split('+');
    const name = parts.pop() ?? '';
    const named: Record<string, [string, number]> = { return: ['Enter', 13], enter: ['Enter', 13], escape: ['Escape', 27], tab: ['Tab', 9] };
    const [key, code] = named[name] ?? [name, name.toUpperCase().charCodeAt(0)];
    const mods = { alt: 1, opt: 1, ctrl: 2, cmd: 4, meta: 4, shift: 8 } as Record<string, number>;
    const modifiers = parts.reduce((n, m) => n | (mods[m] ?? 0), 0);
    for (const type of ['rawKeyDown', 'keyUp']) {
      await this.send('Input.dispatchKeyEvent', { type, key, windowsVirtualKeyCode: code, modifiers });
    }
  }

  /** `clip` cuts the image to a rect of the viewport, in CSS pixels. */
  async screenshotJpeg(quality = 85, clip?: Rect): Promise<Uint8Array> {
    const r = (await this.send('Page.captureScreenshot', {
      format: 'jpeg',
      quality,
      ...(clip ? { clip: { x: clip.x, y: clip.y, width: clip.w, height: clip.h, scale: 1 } } : {}),
    })) as { data: string };
    return Buffer.from(r.data, 'base64');
  }

  async close(): Promise<void> {
    try {
      this.ws.close();
    } catch {}
    const gone = new Promise<void>(ok => this.proc.once('exit', () => ok()));
    this.proc.kill('SIGTERM');
    await Promise.race([gone, deadline(3000).then(() => void this.proc.kill('SIGKILL'))]);
    rmSync(this.profile, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** The page script that finds a hint's element and says where it is and whether a click at its point would reach it. */
export function locateScript(hint: TargetHint, within?: TargetHint): string {
  return `(() => {
    const pick = h => { const els = [...document.querySelectorAll(h.css)];
      return h.text ? els.find(e => e.textContent.trim().includes(h.text)) : els[0]; };
    const el = pick(${JSON.stringify(hint)});
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const thumb = 16;
    const f = ${hint.fraction === undefined ? 'null' : hint.fraction};
    const px = f === null ? r.left + r.width / 2 : r.left + thumb / 2 + f * (r.width - thumb);
    const py = r.top + r.height / 2;
    const hit = document.elementFromPoint(px, py);
    const box = ${within ? `pick(${JSON.stringify(within)})?.getBoundingClientRect()` : 'null'};
    return { x: r.left, y: r.top, w: r.width, h: r.height, px, py,
      reachable: r.width > 0 && r.height > 0 && !!hit && (hit === el || el.contains(hit) || hit.contains(el)),
      inside: !box || (r.top >= box.top - 1 && r.bottom <= box.bottom + 1) };
  })()`;
}

interface Located extends Rect {
  px: number;
  py: number;
  reachable: boolean;
  inside: boolean;
}

async function locate(page: CdpPage, hint: TargetHint, waitMs = 2000, within?: TargetHint): Promise<Located> {
  if (!hint.css) throw new Error('this driver needs a css target');
  const deadline = Date.now() + waitMs;
  for (;;) {
    const found = (await page.eval(locateScript(hint, within))) as Located | null;
    if (found?.reachable) return found;
    if (Date.now() >= deadline) throw new Error(`target not ${found ? 'reachable' : 'found'}: ${hint.css}${hint.text ? ` "${hint.text}"` : ''}`);
    await sleep(40);
  }
}

/** How a driver carries out one pointer step on the page. Everything else about a web task is shared. */
export interface PointerActor {
  backend: string;
  pointer(page: CdpPage, step: Extract<TaskStep, { kind: 'pointer' }>): Promise<Record<string, unknown> | void>;
}

export const domActor: PointerActor = {
  backend: 'cdp',
  async pointer(page, step) {
    if (!step.target) throw new Error('no DOM target for this step');
    if (step.action === 'click' || step.action === 'right-click') {
      const button: Button = step.action === 'click' ? 'left' : 'right';
      const first = await locate(page, step.target);
      await page.move(first.px, first.py);
      // Look again after the move: a moving target has gone on since the first look.
      const now = await locate(page, step.target);
      await page.move(now.px, now.py);
      await page.press(button);
      await page.release(button);
    } else if (step.action === 'drag') {
      if (!step.to) throw new Error('drag needs to');
      const from = await locate(page, step.target);
      await page.move(from.px, from.py);
      await page.press('left');
      const to = (await page.eval(locateScript(step.to))) as Located | null;
      if (!to) throw new Error(`drag end not found: ${step.to.css}`);
      const steps = 12;
      for (let i = 1; i <= steps; i++) {
        await page.move(from.px + ((to.px - from.px) * i) / steps, from.py + ((to.py - from.py) * i) / steps);
      }
      await page.release('left');
    } else {
      if (!step.to) throw new Error('scroll needs to');
      const box = await locate(page, step.target);
      await page.move(box.px, box.py);
      for (let i = 0; i < 60; i++) {
        const seen = (await page.eval(locateScript(step.to, step.target))) as Located | null;
        if (!seen) throw new Error(`scroll goal not found: ${step.to.css}`);
        if (seen.inside) return;
        await page.wheel(seen.y > box.y ? 60 : -60);
        await sleep(30);
      }
      throw new Error('scrolled 60 notches without bringing the goal into view');
    }
  },
};

export async function checkWeb(page: CdpPage, v: VerifierSpec): Promise<boolean> {
  if (v.kind === 'js') return !!(await page.eval(v.expression));
  if (v.kind === 'all') {
    for (const inner of v.of) if (!(await checkWeb(page, inner))) return false;
    return true;
  }
  throw new Error(`a web task cannot be judged by a ${v.kind} verifier`);
}

export function surfaceUrl(task: EvalTask, playground?: string): string | null {
  if (task.surface.kind === 'web-inline') return `data:text/html;base64,${Buffer.from(task.surface.html).toString('base64')}`;
  if (task.surface.kind === 'web-playground' && playground) return /^(https?|file):/.test(playground) ? playground : pathToFileURL(resolve(playground)).href;
  return null;
}

/** One web task from a fresh page load to its verdict. The actor decides how pointer steps happen. */
export async function runWebTask(page: CdpPage, task: EvalTask, url: string, actor: PointerActor): Promise<EvalTaskResult> {
  const t0 = performance.now();
  const result: EvalTaskResult = {
    taskId: task.id,
    bucket: task.bucket,
    title: task.title,
    passed: false,
    elapsedMs: 0,
    steps: 0,
    focusSteals: 0,
    estimatedTokens: 0,
    estimatedCostUsd: 0,
    backendUsed: actor.backend,
  };
  const stepDetail: unknown[] = [];
  try {
    await page.setViewport(viewOf(task));
    await page.navigate(url);
    if (task.precondition && !(await checkWeb(page, task.precondition))) throw new Error('precondition failed: the page did not start in the expected state');
    for (const step of task.steps) {
      if (step.kind === 'pointer') {
        const detail = await actor.pointer(page, step);
        if (detail) stepDetail.push(detail);
      } else if (step.kind === 'type') {
        if (step.target) await domActor.pointer(page, { kind: 'pointer', action: 'click', instruction: '', target: step.target });
        await page.insertText(step.text);
      } else if (step.kind === 'keys') await page.key(step.combo);
      else if (step.kind === 'wait') await sleep(step.ms);
      else throw new Error(`a web task has no ${step.kind} step`);
      result.steps++;
      await sleep(60);
    }
    result.passed = await checkWeb(page, task.verifier);
    if (!result.passed) result.error = 'verifier did not hold';
  } catch (e) {
    result.error = (e as Error).message;
  }
  if (stepDetail.length) result.detail = { steps: stepDetail };
  result.elapsedMs = Math.round(performance.now() - t0);
  return result;
}

export interface CdpDomOptions {
  playground?: string;
  chrome?: string;
}

export class CdpDomDriver implements EvalDriver {
  readonly name = 'cdp-dom';
  readonly label = 'CDP DOM baseline';
  private page: CdpPage | null = null;
  private options: CdpDomOptions;

  constructor(options: CdpDomOptions = {}) {
    this.options = options;
  }

  async setup(): Promise<Availability> {
    if (this.options.playground && !/^https?:/.test(this.options.playground) && !existsSync(this.options.playground.replace(/^file:\/\//, ''))) {
      return { available: false, reason: `driver_unavailable: no playground page at ${this.options.playground}` };
    }
    try {
      this.page = await CdpPage.launch(this.options.chrome);
      return { available: true };
    } catch (e) {
      return { available: false, reason: `driver_unavailable: ${(e as Error).message}` };
    }
  }

  skipReason(task: EvalTask): string | null {
    if (task.requiresVla) return 'requires_vla: nothing in the DOM names the target';
    if (task.surface.kind === 'web-playground') return this.options.playground ? null : 'unsupported_surface: pass --playground <path to playground.html>';
    return task.surface.kind === 'web-inline' ? null : 'unsupported_surface: this driver only drives web pages';
  }

  async runTask(task: EvalTask): Promise<EvalTaskResult> {
    const url = surfaceUrl(task, this.options.playground);
    if (!this.page || !url) return skipped(task, 'cdp', 'driver_unavailable: no page');
    return runWebTask(this.page, task, url, domActor);
  }

  async teardown(): Promise<void> {
    await this.page?.close();
    this.page = null;
  }
}
