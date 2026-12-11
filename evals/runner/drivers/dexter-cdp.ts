// A pointer model in the loop: the Dexter vla_protocol (msgpack over WebSocket) against headless Chrome. Each control
// tick sends the page as a JPEG with the pointer drawn in, and plays the action rows the server sends back as real
// mouse events over CDP. The model sees pixels only; the DOM is used for nothing but the verdict.
//
// The protocol side is the engine's own VlaBackend (packages/core), so this driver measures what clara-screen does
// with a pointer model and not a second copy of it: the rect the server asks to see, the warmup a new frame size
// needs, and the pointer mapping between that rect and the page are all the engine's. Only the page is the eval's.
//
// The server is optional. When ws://<host>:8765/ws cannot be reached the driver says so and every task is skipped.
import { existsSync } from 'node:fs';
import { VlaBackend } from '../../../packages/core/src/capabilities/index.ts';
import type { CaptureRect, MouseButton, MouseState, VlaSurface } from '../../../packages/core/src/capabilities/index.ts';
import type { EvalTask, TaskStep } from '../../tasks/types.ts';
import { skipped } from '../types.ts';
import type { Availability, EvalDriver, EvalTaskResult } from '../types.ts';
import { CdpPage, runWebTask, surfaceUrl } from './cdp-dom.ts';
import type { PointerActor } from './cdp-dom.ts';

// The pointer the model sees. It follows the page's own mousemove events, so every CDP move redraws it for free.
const CURSOR_SCRIPT = `(() => {
  const add = () => {
    if (document.getElementById('__eval_cursor')) return;
    const c = document.createElement('div');
    c.id = '__eval_cursor';
    c.style.cssText = 'position:fixed;left:0;top:0;width:16px;height:24px;pointer-events:none;z-index:2147483647;transform:translate(' + innerWidth / 2 + 'px,' + innerHeight / 2 + 'px)';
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

/**
 * The eval's page as the surface the engine drives. Frames are the viewport, cut to the rect the server asked for;
 * the pointer is always in whole-viewport pixels.
 */
export class PageSurface implements VlaSurface {
  private clip: CaptureRect | undefined;
  private page: CdpPage;

  constructor(page: CdpPage) {
    this.page = page;
  }

  get width(): number {
    return this.page.view.width;
  }
  get height(): number {
    return this.page.view.height;
  }
  get mouse(): Readonly<MouseState> {
    return { x: this.page.x, y: this.page.y, left: this.page.leftDown, right: this.page.rightDown };
  }

  setCaptureRect(rect: CaptureRect | undefined): void {
    this.clip = rect;
  }

  captureJpeg(): Promise<Uint8Array> {
    return this.page.screenshotJpeg(85, this.clip);
  }

  /** Play one action row: move, then any button change, then wheel notches. */
  async applyMouse(x: number, y: number, wantLeft: boolean, wantRight: boolean, scrollTicks: number): Promise<ReadonlySet<MouseButton>> {
    const page = this.page;
    const released = new Set<MouseButton>();
    await page.move(x, y);
    if (wantLeft && !page.leftDown) await page.press('left');
    else if (!wantLeft && page.leftDown) {
      await page.release('left');
      released.add('left');
    }
    if (wantRight && !page.rightDown) await page.press('right');
    else if (!wantRight && page.rightDown) {
      await page.release('right');
      released.add('right');
    }
    if (scrollTicks !== 0) await page.wheel(-scrollTicks * 40);
    return released;
  }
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
  private vla: VlaBackend | null = null;
  private surface: PageSurface | null = null;
  private options: DexterOptions;

  constructor(options: DexterOptions) {
    this.options = options;
  }

  async setup(): Promise<Availability> {
    // The endpoint first: without a server there is no reason to start Chrome.
    const budget = this.options.connectTimeoutMs ?? 3000;
    // A short cooldown: one bad step should cost the next task a moment, not the engine's 30 seconds.
    const vla = new VlaBackend({ endpoints: [this.options.url], surface: 'headless-cdp', healthTimeoutMs: budget, connectTimeoutMs: budget, cooldownMs: 1500 });
    const health = await vla.health({ force: true });
    if (!health.available) {
      return { available: false, reason: `vla_unavailable: ${vla.status().endpoints[0]?.lastError ?? health.reason ?? 'no answer'} (${this.options.url})` };
    }
    if (this.options.playground && !/^https?:/.test(this.options.playground) && !existsSync(this.options.playground.replace(/^file:\/\//, ''))) {
      return { available: false, reason: `driver_unavailable: no playground page at ${this.options.playground}` };
    }
    try {
      this.page = await CdpPage.launch(this.options.chrome);
      await this.page.send('Page.addScriptToEvaluateOnNewDocument', { source: CURSOR_SCRIPT });
      await this.page.navigate('data:text/html,<body style="background:%23eef1f6">');
      this.surface = new PageSurface(this.page);
      // Warm the usual page size here, so no task's time includes it. A task with a viewport of its own is warmed
      // by the engine on its first instruction, which is the thing that task is there to check.
      await vla.warm(this.surface);
      this.vla = vla;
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
    const { page, vla, surface } = this;
    if (!page || !vla || !surface || !url) return skipped(task, 'vla', 'vla_unavailable: no session');
    const outcomes: InstructionOutcome[] = [];
    const actor: PointerActor = {
      backend: 'vla',
      async pointer(_page, step: Extract<TaskStep, { kind: 'pointer' }>) {
        const r = await vla.run(surface, step.instruction, { endRule: step.endRule ?? 'release', timeoutMs: step.timeoutMs ?? 8000 });
        const o: InstructionOutcome = {
          instruction: r.instruction,
          outcome: r.outcome,
          elapsedMs: Math.round(r.elapsedMs),
          frames: r.frames,
          inferenceCalls: r.calls,
          inferenceMs: Math.round((r.inferenceMsAvg ?? 0) * r.calls),
          end: [Math.round(r.end.x), Math.round(r.end.y)],
        };
        outcomes.push(o);
        return { ...o };
      },
    };
    const result = await runWebTask(page, task, url, actor);
    const inferenceMs = outcomes.reduce((n, o) => n + o.inferenceMs, 0);
    result.estimatedCostUsd = Number(((inferenceMs / 3_600_000) * (this.options.gpuUsdPerHour ?? 0.5)).toFixed(6));
    result.detail = {
      ...result.detail,
      model: vla.status().endpoints[0]?.model ?? '',
      inferenceCalls: outcomes.reduce((n, o) => n + o.inferenceCalls, 0),
      inferenceMs,
      frames: outcomes.reduce((n, o) => n + o.frames, 0),
    };
    return result;
  }

  async teardown(): Promise<void> {
    this.vla = null;
    this.surface = null;
    await this.page?.close();
    this.page = null;
  }
}
