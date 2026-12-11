// Vercel's agent-desktop on the same Mac tasks, for a like-for-like comparison with clara-screen. It follows the
// loop the tool's own guide prescribes: observe (snapshot or find), act on a ref, observe again to verify. Headless
// only: `--headed` is never passed, so what is measured is its background behaviour, as with clara-screen.
//
// Every command prints one JSON envelope: { ok, command, data } or { ok: false, error: { code, message } }.
import type { EvalTask, TargetHint } from '../../tasks/types.ts';
import type { Availability, EvalDriver, EvalTaskResult } from '../types.ts';
import { localSh, runMacTask, shq, sshSh } from './clara-screen-cli.ts';
import type { ActOutcome, MacBackend, Sh } from './clara-screen-cli.ts';

interface Envelope {
  ok: boolean;
  data?: unknown;
  error?: { code?: string; message?: string };
  raw: string;
}

// agent-desktop names roles in lowercase without the AX prefix. Only the ones the suite uses are mapped; any other
// role is left out of the search and the name alone decides.
const ROLES: Record<string, string> = { AXButton: 'button', AXTextField: 'textfield', AXTextArea: 'textfield', AXCheckBox: 'checkbox', AXMenuItem: 'menuitem' };
const REF = /@[A-Za-z0-9]+:e\d+/;
// `press` takes key names, not every character: these are the ones the suite types that need spelling out.
const KEY_NAMES: Record<string, string> = { ' ': 'space', '*': 'shift+8', '+': 'shift+=', '\n': 'return' };

/** Every string in a snapshot, one per line: what an ax-text pattern is matched against. */
export function flattenText(node: unknown, out: string[] = []): string[] {
  if (typeof node === 'string') out.push(node);
  else if (Array.isArray(node)) node.forEach(n => flattenText(n, out));
  else if (node && typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) if (k !== 'ref_id' && k !== 'snapshot_id') flattenText(v, out);
  }
  return out;
}

export class AgentDesktopBackend implements MacBackend {
  private app = '';
  private windowId = '';
  private observed = 0;
  private binWord: string;
  private sh: Sh;

  constructor(sh: Sh, bin?: string) {
    this.sh = sh;
    this.binWord = bin ? shq(bin) : 'agent-desktop';
  }

  async cmd(args: string[], timeoutMs = 60000): Promise<Envelope> {
    const r = await this.sh(`${this.binWord} ${args.map(shq).join(' ')}`, { timeoutMs });
    const raw = r.stdout.trim();
    try {
      return { ...(JSON.parse(raw.slice(raw.indexOf('{'))) as Omit<Envelope, 'raw'>), raw };
    } catch {
      return { ok: false, error: { code: r.code === 127 ? 'NOT_INSTALLED' : 'UNPARSED', message: (r.stderr || raw).trim().slice(0, 300) }, raw };
    }
  }

  async health(): Promise<Availability> {
    const status = await this.cmd(['status'], 20000);
    if (!status.ok) return { available: false, reason: `driver_unavailable: agent-desktop status failed (${status.error?.code ?? 'no reply'}: ${status.error?.message ?? ''})` };
    const acc = (status.data as { permissions?: { accessibility?: unknown } } | undefined)?.permissions?.accessibility;
    const state = typeof acc === 'object' && acc ? ((acc as { state?: unknown; status?: unknown }).state ?? (acc as { status?: unknown }).status) : acc;
    if (state !== undefined && state !== true && state !== 'granted') return { available: false, reason: `driver_unavailable: agent-desktop has no Accessibility grant (${String(state)})` };
    return { available: true };
  }

  skipReason(task: EvalTask): string | null {
    if (task.policy?.hiddenBundles?.length) return 'unsupported_policy: agent-desktop has no per-app hide list';
    if (task.requiresVla) return 'requires_vla: agent-desktop acts on accessibility refs only';
    return null;
  }

  private scope(): string[] {
    return this.windowId ? ['--app', this.app, '--window-id', this.windowId] : ['--app', this.app];
  }

  async open(task: EvalTask): Promise<{ listed: boolean }> {
    const surface = task.surface as { appName: string; windowTitle?: string };
    this.app = surface.appName;
    this.windowId = '';
    const list = await this.cmd(['list-windows', '--app', this.app], 20000);
    this.observed += list.raw.length;
    const data = list.data as { windows?: unknown[] } | unknown[] | undefined;
    const windows = ((Array.isArray(data) ? data : data?.windows) ?? []) as { id?: unknown; window_id?: unknown; title?: string; name?: string }[];
    const idOf = (w: { id?: unknown; window_id?: unknown }) => String(w.id ?? w.window_id ?? '');
    let titled = surface.windowTitle ? windows.filter(w => (w.title ?? w.name ?? '').includes(surface.windowTitle!)) : windows;
    // Without Screen Recording the list gives the app's name for every title. Then the window is the one whose
    // own shallow snapshot carries the title.
    if (surface.windowTitle && !titled.length) {
      for (const w of windows) {
        const peek = await this.cmd(['snapshot', '--app', this.app, '--window-id', idOf(w), '--max-depth', '3']);
        this.observed += peek.raw.length;
        if (peek.ok && peek.raw.includes(surface.windowTitle)) {
          titled = [w];
          break;
        }
      }
    }
    // A window id is only needed to tell several windows apart; one window is addressed by the app alone.
    if (windows.length > 1 && titled[0]) this.windowId = idOf(titled[0]);
    return { listed: list.ok && titled.length > 0 };
  }

  private fail(e: Envelope): ActOutcome {
    return { ok: false, backend: 'agent-desktop', errorCode: e.error?.code ?? 'failed', detail: e.error?.message };
  }

  private async find(hint: TargetHint, surface?: string): Promise<{ ref?: string; failed?: ActOutcome }> {
    const want = hint.ax ?? {};
    const args = ['find', ...this.scope(), '--first'];
    if (surface) args.push('--surface', surface);
    if (want.role && ROLES[want.role]) args.push('--role', ROLES[want.role]);
    if (want.name !== undefined) args.push('--name', want.name, '--exact');
    else if (want.nameContains !== undefined) args.push('--text', want.nameContains);
    const found = await this.cmd(args);
    this.observed += found.raw.length;
    if (!found.ok) return { failed: this.fail(found) };
    const ref = REF.exec(found.raw)?.[0];
    return ref ? { ref } : { failed: { ok: false, backend: 'agent-desktop', errorCode: 'no_target', detail: `find matched nothing for ${JSON.stringify(want)}` } };
  }

  private async act(args: string[]): Promise<ActOutcome> {
    const done = await this.cmd(args);
    return done.ok ? { ok: true, backend: 'agent-desktop' } : this.fail(done);
  }

  async click(hint: TargetHint, button: 'left' | 'right'): Promise<ActOutcome> {
    const { ref, failed } = await this.find(hint);
    return ref ? this.act([button === 'left' ? 'click' : 'right-click', ref]) : failed!;
  }

  async type(text: string, hint?: TargetHint): Promise<ActOutcome> {
    if (hint) {
      const { ref, failed } = await this.find(hint);
      if (!ref) return failed!;
      const typed = await this.act(['type', ref, text]);
      // Headless, a field without focus refuses typed text; the tool's guide names set-value as the headless route.
      return typed.errorCode === 'POLICY_DENIED' ? this.act(['set-value', ref, text]) : typed;
    }
    // No field to name: send the keys to the app one at a time, as the guide's `press --app` allows.
    for (const ch of text) {
      const sent = await this.act(['press', KEY_NAMES[ch] ?? (/[A-Z]/.test(ch) ? `shift+${ch.toLowerCase()}` : ch), '--app', this.app]);
      if (!sent.ok) return sent;
    }
    return { ok: true, backend: 'agent-desktop' };
  }

  keys(combo: string): Promise<ActOutcome> {
    return this.act(['press', combo, '--app', this.app]);
  }

  async menu(path: string[], shortcut?: string): Promise<ActOutcome> {
    const { ref } = await this.find({ ax: { role: 'AXMenuItem', name: path[path.length - 1] } }, 'menubar');
    if (ref) return this.act(['click', ref]);
    return shortcut ? this.keys(shortcut) : { ok: false, backend: 'agent-desktop', errorCode: 'no_target', detail: `no menu item ${path.join(' > ')}` };
  }

  async readText(): Promise<string> {
    const snap = await this.cmd(['snapshot', ...this.scope(), '--max-depth', '40']);
    this.observed += snap.raw.length;
    if (!snap.ok) throw new Error(`${snap.error?.code ?? 'failed'}: could not snapshot ${this.app}`);
    return flattenText(snap.data).join('\n');
  }

  async close(): Promise<void> {
    this.windowId = '';
  }

  takeObservedChars(): number {
    const n = this.observed;
    this.observed = 0;
    return n;
  }
}

export interface AgentDesktopOptions {
  /** Path of the agent-desktop binary on the machine under test; `agent-desktop` on PATH when absent. */
  bin?: string;
  ssh?: string;
  askpass?: string;
  usdPerMTok?: number;
  sh?: Sh;
}

export class VercelAgentDesktopDriver implements EvalDriver {
  readonly name = 'agent-desktop';
  readonly label = 'Vercel agent-desktop';
  private sh: Sh;
  private backend: AgentDesktopBackend;
  private options: AgentDesktopOptions;

  constructor(options: AgentDesktopOptions = {}) {
    this.options = options;
    this.sh = options.sh ?? (options.ssh ? sshSh(options.ssh, options.askpass) : localSh());
    this.backend = new AgentDesktopBackend(this.sh, options.bin);
  }

  setup(): Promise<Availability> {
    return this.backend.health();
  }

  skipReason(task: EvalTask): string | null {
    if (task.surface.kind !== 'mac-app' && task.surface.kind !== 'electron') return 'unsupported_surface: this adapter drives Mac apps';
    return this.backend.skipReason(task);
  }

  runTask(task: EvalTask): Promise<EvalTaskResult> {
    return runMacTask(task, this.backend, this.sh, { usdPerMTok: this.options.usdPerMTok, fallbackBackend: 'agent-desktop' });
  }

  async teardown(): Promise<void> {}
}
