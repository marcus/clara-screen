// A pointer model in the loop: the Dexter vla_protocol (msgpack over WebSocket) against headless Chrome. Each control
// tick sends the page as a JPEG with the pointer drawn in, and plays the action rows the server sends back as real
// mouse events over CDP. The model sees pixels only; the DOM is used for nothing but the verdict.
//
// The server is optional. When ws://<host>:8765/ws cannot be reached the driver says so and every task is skipped.
import { decode, encode } from '@msgpack/msgpack';
import { existsSync } from 'node:fs';
import type { EvalTask, TaskStep } from '../../tasks/types.ts';
import { skipped } from '../types.ts';
import type { Availability, EvalDriver, EvalTaskResult } from '../types.ts';
import { CdpPage, runWebTask, surfaceUrl, VIEW } from './cdp-dom.ts';
import type { PointerActor } from './cdp-dom.ts';

export const PROTOCOL_VERSION = 106;
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

type Wire = Record<string, unknown> & { type: string };
type Row = [number, number, number, number, number];

/** The wire side of vla_protocol: typed sends, and receives that wait for the next message with a deadline. */
export class VlaConnection {
  private inbox: Wire[] = [];
  private waiters: { resolve: (m: Wire) => void; reject: (e: Error) => void }[] = [];
  private closed: Error | null = null;
  private ws: WebSocket;

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener('message', ev => {
      if (typeof ev.data === 'string') return;
      const msg = decode(new Uint8Array(ev.data as ArrayBuffer)) as Wire;
      const w = this.waiters.shift();
      if (w) w.resolve(msg);
      else this.inbox.push(msg);
    });
    ws.addEventListener('close', ev => {
      this.closed = new Error(`the VLA server closed the connection (${ev.code}${ev.reason ? ` ${ev.reason}` : ''})`);
      this.waiters.splice(0).forEach(w => w.reject(this.closed!));
    });
  }

  static connect(url: string, timeoutMs = 3000): Promise<VlaConnection> {
    return new Promise((ok, fail) => {
      let ws: WebSocket;
      try {
        ws = new WebSocket(url);
      } catch (e) {
        return fail(new Error(`bad VLA endpoint ${url}: ${(e as Error).message}`));
      }
      ws.binaryType = 'arraybuffer';
      const timer = setTimeout(() => {
        ws.close();
        fail(new Error(`no answer from ${url} within ${timeoutMs} ms`));
      }, timeoutMs);
      ws.addEventListener('open', () => (clearTimeout(timer), ok(new VlaConnection(ws))), { once: true });
      ws.addEventListener('error', () => (clearTimeout(timer), fail(new Error(`cannot reach ${url}`))), { once: true });
    });
  }

  send(type: string, body: Record<string, unknown> = {}): void {
    if (this.closed) throw this.closed;
    this.ws.send(encode({ type, ...body }));
  }

  recv(timeoutMs = 20000): Promise<Wire> {
    const ready = this.inbox.shift();
    if (ready) return Promise.resolve(ready);
    if (this.closed) return Promise.reject(this.closed);
    return new Promise((ok, fail) => {
      const waiter = {
        resolve: (m: Wire) => (clearTimeout(timer), ok(m)),
        reject: (e: Error) => (clearTimeout(timer), fail(e)),
      };
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter(w => w !== waiter);
        fail(new Error(`the VLA server sent nothing for ${timeoutMs} ms`));
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }

  /** Receive until a message of this type arrives; keepalives and stragglers from an ended session are dropped. */
  async expect(type: string, timeoutMs = 20000): Promise<Wire> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const m = await this.recv(Math.max(1, deadline - Date.now()));
      if (m.type === type) return m;
      if (m.type === 'view_refused') throw new Error(`the VLA server refused the view: ${String(m.reason)}`);
    }
  }

  close(): void {
    try {
      this.ws.close();
    } catch {}
  }
}

// The pointer the model sees. It follows the page's own mousemove events, so every CDP move redraws it for free.
const CURSOR_SCRIPT = `(() => {
  const add = () => {
    if (document.getElementById('__eval_cursor')) return;
    const c = document.createElement('div');
    c.id = '__eval_cursor';
    c.style.cssText = 'position:fixed;left:0;top:0;width:16px;height:24px;pointer-events:none;z-index:2147483647;transform:translate(${VIEW.width / 2}px,${VIEW.height / 2}px)';
    c.innerHTML = '<svg width="16" height="24" viewBox="-1 -1 16 24"><polygon points="0,0 0,18 4,14 8,21 11,19 7,12 13,12" fill="#0f0f12" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/></svg>';
    document.documentElement.appendChild(c);
    addEventListener('mousemove', e => { c.style.transform = 'translate(' + e.clientX + 'px,' + e.clientY + 'px)'; }, true);
  };
  if (document.documentElement) add(); else addEventListener('DOMContentLoaded', add);
  addEventListener('DOMContentLoaded', add);
})()`;

export interface InstructionOutcome {
  instruction: string;
  /** `released:left`, `released:right`, `status:complete`, `status:impossible` or `timeout`. */
  outcome: string;
  elapsedMs: number;
  frames: number;
  inferenceCalls: number;
  inferenceMs: number;
  /** Where the pointer was when the step ended, in page pixels. */
  end: [number, number];
}

export class DexterSession {
  private sessions = 0;
  private conn: VlaConnection;
  controlHz = 30;
  requestStride = 4;
  model = '';

  constructor(conn: VlaConnection) {
    this.conn = conn;
  }

  /** config, view and warmup, in the order the server wants them. */
  async handshake(firstFrame: Uint8Array): Promise<void> {
    this.conn.send('config', { protocol_version: PROTOCOL_VERSION, package_version: '0.1.0', platform: 'macos', features: [] });
    const cfg = await this.conn.expect('server_config');
    if (typeof cfg.control_hz === 'number' && cfg.control_hz > 0) this.controlHz = cfg.control_hz;
    const stride = (cfg.image_schedule as { request_stride?: number } | undefined)?.request_stride;
    if (stride && stride > 0) this.requestStride = stride;
    if (typeof cfg.model === 'string') this.model = cfg.model;
    const rect = { x: 0, y: 0, w: VIEW.width, h: VIEW.height };
    this.conn.send('view', { display: rect, wanted: rect });
    await this.conn.expect('view_set');
    this.conn.send('warmup', { frame: firstFrame });
    await this.conn.expect('warmup_done', 90000);
  }

  /** One instruction, from session_begin to session_ended, played on the page at the server's control rate. */
  async run(page: CdpPage, instruction: string, endRule: 'release' | 'status', timeoutMs: number): Promise<InstructionOutcome> {
    const sid = `s${++this.sessions}`;
    this.conn.send('session_begin', { session_id: sid });
    await this.conn.expect('session_ready');
    this.conn.send('instruction', { session_id: sid, text: instruction, frame_id: 0 });

    let pending: Row[] = [];
    let scrollAcc = 0;
    let unreportedScroll = 0;
    let inferenceMs = 0;
    let calls = 0;
    let frame = 0;
    let outcome = 'timeout';
    const t0 = performance.now();
    const tick = 1000 / this.controlHz;

    while (performance.now() - t0 < timeoutMs) {
      const stepStart = performance.now();
      const row = pending.shift();
      if (row) {
        const [nx, ny, left, right, scroll] = row;
        const scrollVal = Math.abs(scroll) >= 0.5 ? scroll : 0;
        scrollAcc += scrollVal;
        const ticks = Math.trunc(scrollAcc);
        scrollAcc -= ticks;
        if (Math.abs(scrollVal) > Math.abs(unreportedScroll)) unreportedScroll = scrollVal;
        const released = await applyMouse(page, nx * VIEW.width, ny * VIEW.height, left > 0.5, right > 0.5, ticks);
        if (endRule === 'release' && released) {
          outcome = `released:${released}`;
          break;
        }
      }
      const jpeg = await page.screenshotJpeg();
      const state = [page.x / VIEW.width, page.y / VIEW.height, page.leftDown ? 1 : 0, page.rightDown ? 1 : 0, unreportedScroll];
      unreportedScroll = 0;
      this.conn.send('obs', { session_id: sid, frame: jpeg, state, frame_id: frame, t: frame / this.controlHz, request: frame % this.requestStride === 0 });
      frame++;

      let status = '';
      for (;;) {
        const m = await this.conn.recv(15000);
        if (m.session_id !== sid) continue;
        if (m.type === 'actions') {
          calls++;
          inferenceMs += Number(m.inference_ms) || 0;
          pending = m.rows as Row[];
          if (m.step_status === 'complete' || m.step_status === 'impossible') status = m.step_status;
        } else if (m.type === 'obs_ack') break;
      }
      if (endRule === 'status' && status) {
        outcome = `status:${status}`;
        break;
      }
      const rest = tick - (performance.now() - stepStart);
      if (rest > 0) await sleep(rest);
    }
    if (page.leftDown || page.rightDown) await applyMouse(page, page.x, page.y, false, false, 0);
    this.conn.send('session_end', { session_id: sid });
    await this.conn.expect('session_ended');
    return { instruction, outcome, elapsedMs: Math.round(performance.now() - t0), frames: frame, inferenceCalls: calls, inferenceMs: Math.round(inferenceMs), end: [Math.round(page.x), Math.round(page.y)] };
  }
}

/** Play one action row: move, then any button change, then wheel notches. Returns the button released, if one was. */
async function applyMouse(page: CdpPage, x: number, y: number, wantLeft: boolean, wantRight: boolean, scrollTicks: number): Promise<'left' | 'right' | null> {
  await page.move(x, y);
  let released: 'left' | 'right' | null = null;
  if (wantLeft && !page.leftDown) await page.press('left');
  else if (!wantLeft && page.leftDown) {
    await page.release('left');
    released = 'left';
  }
  if (wantRight && !page.rightDown) await page.press('right');
  else if (!wantRight && page.rightDown) {
    await page.release('right');
    released ??= 'right';
  }
  if (scrollTicks !== 0) await page.wheel(-scrollTicks * 40);
  return released;
}

export interface DexterOptions {
  /** ws://<host>:8765/ws */
  url: string;
  playground?: string;
  chrome?: string;
  /** What an hour of the GPU behind the server costs, for the cost column. */
  gpuUsdPerHour?: number;
  connectTimeoutMs?: number;
}

export class DexterCdpDriver implements EvalDriver {
  readonly name = 'dexter-cdp';
  readonly label = 'Dexter-1 over CDP';
  private page: CdpPage | null = null;
  private conn: VlaConnection | null = null;
  private session: DexterSession | null = null;
  private options: DexterOptions;

  constructor(options: DexterOptions) {
    this.options = options;
  }

  async setup(): Promise<Availability> {
    // The endpoint first: without a server there is no reason to start Chrome.
    try {
      this.conn = await VlaConnection.connect(this.options.url, this.options.connectTimeoutMs);
    } catch (e) {
      return { available: false, reason: `vla_unavailable: ${(e as Error).message}` };
    }
    if (this.options.playground && !/^https?:/.test(this.options.playground) && !existsSync(this.options.playground.replace(/^file:\/\//, ''))) {
      await this.teardown();
      return { available: false, reason: `driver_unavailable: no playground page at ${this.options.playground}` };
    }
    try {
      this.page = await CdpPage.launch(this.options.chrome);
      await this.page.send('Page.addScriptToEvaluateOnNewDocument', { source: CURSOR_SCRIPT });
      await this.page.navigate('data:text/html,<body style="background:%23eef1f6">');
      this.session = new DexterSession(this.conn);
      await this.session.handshake(await this.page.screenshotJpeg());
      return { available: true };
    } catch (e) {
      await this.teardown();
      return { available: false, reason: `vla_unavailable: ${(e as Error).message}` };
    }
  }

  skipReason(task: EvalTask): string | null {
    if (task.surface.kind === 'web-playground') return this.options.playground ? null : 'unsupported_surface: pass --playground <path to playground.html>';
    return task.surface.kind === 'web-inline' ? null : 'unsupported_surface: this driver only drives web pages';
  }

  async runTask(task: EvalTask): Promise<EvalTaskResult> {
    const url = surfaceUrl(task, this.options.playground);
    const { page, session } = this;
    if (!page || !session || !url) return skipped(task, 'vla', 'vla_unavailable: no session');
    const outcomes: InstructionOutcome[] = [];
    const actor: PointerActor = {
      backend: 'vla',
      async pointer(p, step: Extract<TaskStep, { kind: 'pointer' }>) {
        const o = await session.run(p, step.instruction, step.endRule ?? 'release', step.timeoutMs ?? 8000);
        outcomes.push(o);
        return { ...o };
      },
    };
    const result = await runWebTask(page, task, url, actor);
    const inferenceMs = outcomes.reduce((n, o) => n + o.inferenceMs, 0);
    result.estimatedCostUsd = Number(((inferenceMs / 3_600_000) * (this.options.gpuUsdPerHour ?? 0.5)).toFixed(6));
    result.detail = {
      ...result.detail,
      model: session.model,
      inferenceCalls: outcomes.reduce((n, o) => n + o.inferenceCalls, 0),
      inferenceMs,
      frames: outcomes.reduce((n, o) => n + o.frames, 0),
    };
    return result;
  }

  async teardown(): Promise<void> {
    this.conn?.close();
    this.conn = null;
    this.session = null;
    await this.page?.close();
    this.page = null;
  }
}
