// clara-screen on a real Mac or in the Tart guest. The adapter runs the clara-screen command line, one JSON request
// per call (`clara-screen call '{...}'`), either on this machine or over ssh in a guest, and never links the engine:
// the eval sees what any outside caller sees.
//
// Also here, because both Mac adapters need them: the command transport (local or ssh), and runMacTask, the one
// place a Mac task is set up, stepped, watched for focus changes and judged.
import { execFile } from 'node:child_process';
import type { EvalTask, TargetHint, VerifierSpec } from '../../tasks/types.ts';
import { skipped, tokensOfText } from '../types.ts';
import type { Availability, EvalDriver, EvalTaskResult } from '../types.ts';

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}
/** Runs one shell script on the machine under test. */
export type Sh = (script: string, opts?: { input?: string; timeoutMs?: number }) => Promise<ExecResult>;

export const shq = (s: string): string => `'${s.replaceAll("'", "'\\''")}'`;
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

function run(file: string, args: string[], env: NodeJS.ProcessEnv, opts: { input?: string; timeoutMs?: number } = {}): Promise<ExecResult> {
  return new Promise(ok => {
    const child = execFile(file, args, { env, timeout: opts.timeoutMs ?? 60000, maxBuffer: 32 * 1024 * 1024 }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
      ok({ code, stdout, stderr: error && !stderr ? error.message : stderr });
    });
    child.stdin?.end(opts.input ?? '');
  });
}

export function localSh(): Sh {
  return (script, opts) => run('/bin/sh', ['-c', script], process.env, opts);
}

/** The same scripts in a guest: `ssh admin@<ip>`, with the password from an askpass script when the guest wants one. */
export function sshSh(target: string, askpass?: string): Sh {
  const env = askpass ? { ...process.env, SSH_ASKPASS: askpass, SSH_ASKPASS_REQUIRE: 'force' } : process.env;
  const args = ['-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=/dev/null', '-o', 'LogLevel=ERROR', '-o', 'ConnectTimeout=8', target];
  return (script, opts) => run('ssh', [...args, `sh -c ${shq(script)}`], env, opts);
}

/** What one input came to. `errorCode` is the tool's own code when it refused (`hidden_app`, `needs_foreground`). */
export interface ActOutcome {
  ok: boolean;
  backend: string;
  errorCode?: string;
  detail?: string;
  /** The tool's own word that the target app came forward, even if it was put back before the step returned. */
  tookFocus?: boolean;
  /** What the tool says its input did, when it says: `changed`, `no_effect`, `unknown`. */
  effect?: string;
  /** The tool's finer reason for a refusal, such as `disabled`. */
  reason?: string;
}

/** A desktop-use tool, as far as a Mac task needs one. Both Mac adapters implement this and nothing more. */
export interface MacBackend {
  health(): Promise<Availability>;
  skipReason(task: EvalTask): string | null;
  /** Find the task's window and get ready to act on it. `listed` is whether the tool's own window list shows the app. */
  open(task: EvalTask): Promise<{ listed: boolean }>;
  click(hint: TargetHint, button: 'left' | 'right'): Promise<ActOutcome>;
  type(text: string, hint?: TargetHint): Promise<ActOutcome>;
  keys(combo: string): Promise<ActOutcome>;
  menu(path: string[], shortcut?: string): Promise<ActOutcome>;
  /** The window's accessibility text as this tool reports it, for ax-text verifiers. */
  readText(): Promise<string>;
  close(): Promise<void>;
  /** Characters of observation read since the last call, for the token estimate. */
  takeObservedChars(): number;
}

/** The front app's bundle id, or '' when it cannot be told. lsappinfo prints `"CFBundleIdentifier"="x"` or `bundleID="x"`. */
export async function frontBundle(sh: Sh): Promise<string> {
  const r = await sh('lsappinfo info -only bundleid "$(lsappinfo front)"', { timeoutMs: 10000 });
  return /(?:"CFBundleIdentifier"|bundleID)="([^"]*)"/i.exec(r.stdout)?.[1] ?? '';
}

interface MacRun {
  steals: number;
  outcomes: ActOutcome[];
  listed: boolean;
}

async function checkMac(v: VerifierSpec, backend: MacBackend, sh: Sh, state: MacRun): Promise<string | null> {
  switch (v.kind) {
    case 'ax-text':
      return new RegExp(v.pattern, v.flags).test(await backend.readText()) ? null : `accessibility text does not match /${v.pattern}/`;
    case 'shell': {
      const r = await sh(v.command, { timeoutMs: 20000 });
      if (r.code !== 0) return `check exited ${r.code}: ${v.command}`;
      return v.expectStdout === undefined || new RegExp(v.expectStdout).test(r.stdout) ? null : `check output does not match /${v.expectStdout}/`;
    }
    case 'focus-steals':
      return state.steals <= v.max ? null : `${state.steals} focus steals, at most ${v.max} allowed`;
    case 'effect': {
      const at = state.outcomes.findIndex(o => o.effect === v.never);
      return at < 0 ? null : `input ${at + 1} was reported as ${v.never}`;
    }
    case 'refused': {
      if (state.listed) return 'the hidden app is still in the window list';
      const wrong = state.outcomes.find(o => o.ok || o.errorCode !== v.errorCode);
      return wrong ? `a step was ${wrong.ok ? 'carried out' : `refused as ${wrong.errorCode ?? 'unknown'}`}, not refused as ${v.errorCode}` : null;
    }
    case 'all':
      for (const inner of v.of) {
        const problem = await checkMac(inner, backend, sh, state);
        if (problem) return problem;
      }
      return null;
    default:
      return `a Mac task cannot be judged by a ${v.kind} verifier`;
  }
}

function expectsRefusal(v: VerifierSpec): boolean {
  return v.kind === 'refused' || (v.kind === 'all' && v.of.some(expectsRefusal));
}

/** A task that allows no focus steal at all. Nothing in it may be done by bringing its app forward. */
export function forbidsFocusSteal(v: VerifierSpec): boolean {
  return (v.kind === 'focus-steals' && v.max === 0) || (v.kind === 'all' && v.of.some(forbidsFocusSteal));
}

export interface MacRunOptions {
  /** Dollars per million tokens of observation, for the cost column. */
  usdPerMTok?: number;
  fallbackBackend: string;
}

/** One Mac task from setup to verdict. The front app is sampled after every step; each change is a focus steal. */
export async function runMacTask(task: EvalTask, backend: MacBackend, sh: Sh, options: MacRunOptions): Promise<EvalTaskResult> {
  const surface = task.surface;
  if (surface.kind !== 'mac-app' && surface.kind !== 'electron') return skipped(task, options.fallbackBackend, 'unsupported_surface: not a Mac app');
  const installed = await sh(`open -Ra ${shq(surface.appName)} 2>/dev/null || test -d "$HOME/Applications/"${shq(surface.appName)}.app`, { timeoutMs: 15000 });
  if (installed.code !== 0) return skipped(task, options.fallbackBackend, `app_not_installed: ${surface.appName}`);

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
    backendUsed: options.fallbackBackend,
  };
  const state: MacRun = { steals: 0, outcomes: [], listed: true };
  const refusalWanted = expectsRefusal(task.verifier);
  try {
    for (const script of task.setup ?? []) {
      const r = await sh(script, { timeoutMs: 60000 });
      if (r.code !== 0 && r.stderr.trim()) throw new Error(`setup failed: ${r.stderr.trim().slice(0, 200)}`);
    }
    state.listed = (await backend.open(task)).listed;
    if (!state.listed && !refusalWanted) throw new Error(`no_window: ${surface.appName} has no window to act on`);
    if (task.precondition) {
      const problem = await checkMac(task.precondition, backend, sh, state);
      if (problem) throw new Error(`precondition failed: ${problem}`);
    }
    let front = await frontBundle(sh);
    if (!front) throw new Error('no_front_app: cannot tell which app is in front, so focus steals cannot be counted');
    for (const step of task.steps) {
      let outcome: ActOutcome | null = null;
      if (step.kind === 'wait') await sleep(step.ms);
      else if (step.kind === 'keys') outcome = await backend.keys(step.combo);
      else if (step.kind === 'menu') outcome = await backend.menu(step.path, step.shortcut);
      else if (step.kind === 'type') outcome = await backend.type(step.text, step.target);
      else if (step.action === 'click' || step.action === 'right-click') {
        if (!step.target) throw new Error('requires_vla: the step has no accessibility target');
        outcome = await backend.click(step.target, step.action === 'click' ? 'left' : 'right');
      } else throw new Error(`unsupported_step: no scripted ${step.action} on a Mac surface`);
      result.steps++;
      if (outcome) state.outcomes.push(outcome);
      // A steal is the front app changing, or the tool saying its target came forward (it may have put it back since).
      const now = await frontBundle(sh);
      if (now !== front || outcome?.tookFocus) state.steals++;
      front = now;
      if (outcome && !outcome.ok && !refusalWanted) throw new Error(`${outcome.errorCode ?? 'failed'}: ${outcome.detail ?? 'the step was not carried out'}`);
    }
    const problem = await checkMac(task.verifier, backend, sh, state);
    result.passed = problem === null;
    if (problem) result.error = problem;
  } catch (e) {
    result.error = (e as Error).message;
  } finally {
    await backend.close().catch(() => {});
  }
  const used = [...new Set(state.outcomes.filter(o => o.ok).map(o => o.backend))];
  if (used.length) result.backendUsed = used.join('+');
  result.focusSteals = state.steals;
  if (state.outcomes.length) result.detail = { outcomes: state.outcomes };
  result.estimatedTokens = tokensOfText('x'.repeat(backend.takeObservedChars()));
  result.estimatedCostUsd = Number(((result.estimatedTokens * (options.usdPerMTok ?? 3)) / 1e6).toFixed(6));
  result.elapsedMs = Math.round(performance.now() - t0);
  return result;
}

// --- clara-screen ----------------------------------------------------------------------------------------------

export const STRATEGIES = ['auto', 'ax', 'vla', 'event'] as const;
export type Strategy = (typeof STRATEGIES)[number];

interface TreeLine {
  ref: string;
  role: string;
  name: string;
  disabled: boolean;
}

/** The lines of an ax_tree read: `e42 AXButton "Open" value="..." press`. */
export function parseAxTree(text: string): TreeLine[] {
  const out: TreeLine[] = [];
  for (const line of text.split('\n')) {
    const m = /^\s*(\S+)\s+(AX\w+)(?:\s+"((?:[^"\\]|\\.)*)")?/.exec(line);
    if (m) out.push({ ref: m[1], role: m[2], name: m[3] ?? '', disabled: /\sdisabled(\s|$)/.test(line.slice(m[0].length)) });
  }
  return out;
}

export function findInTree(lines: TreeLine[], hint: TargetHint): TreeLine | undefined {
  const want = hint.ax;
  if (!want) return undefined;
  return lines.find(
    l => (!want.role || l.role === want.role) && (want.name === undefined || l.name === want.name) && (want.nameContains === undefined || l.name.includes(want.nameContains)),
  );
}

type Reply = Record<string, unknown> & { ok?: boolean; error?: string; detail?: string };

const LEASE = 'eval';
/** The lease on the real pointer, held only while an app is brought forward for a menu and put back. */
const FOREGROUND_LEASE = 'eval-fg';
const AGENT = { id: 'eval', name: 'Eval', colour: '#00e5ff' };

export class ClaraScreenBackend implements MacBackend {
  private window = 0;
  /** Whether this task may be helped by bringing its app forward. Only `auto` may, and never a zero-steal task. */
  private foregroundOk = false;
  private hidden: string[] | null = null;
  private observed = 0;
  private binWord: string;
  private sh: Sh;
  private strategy: Strategy;
  /** How long an app gets to enable its menus after it comes forward. */
  focusSettleMs = 300;

  constructor(sh: Sh, strategy: Strategy, bin?: string) {
    this.sh = sh;
    this.strategy = strategy;
    this.binWord = bin ? shq(bin) : '"$HOME/Applications/Clara Screen.app/Contents/MacOS/clara-screen"';
  }

  async call(req: Record<string, unknown>): Promise<Reply> {
    const body = this.hidden && req.hidden_bundles === undefined ? { ...req, hidden_bundles: this.hidden } : req;
    const r = await this.sh(`${this.binWord} call ${shq(JSON.stringify(body))}`, { timeoutMs: 130000 });
    const last = r.stdout.trim().split('\n').pop() ?? '';
    try {
      return JSON.parse(last) as Reply;
    } catch {
      return { ok: false, error: 'unparsed', detail: (r.stdout || r.stderr).trim().slice(0, 300) };
    }
  }

  async health(): Promise<Availability> {
    const hello = await this.call({ op: 'hello' });
    if (!hello.ok) return { available: false, reason: `driver_unavailable: clara-screen is not answering (${hello.detail || hello.error || 'no reply'})` };
    const grants = hello.grants as { ax?: boolean; screen?: boolean } | undefined;
    if (!grants?.ax) return { available: false, reason: 'driver_unavailable: clara-screen has no Accessibility grant' };
    // The pointer model is optional by contract: asked for by name and absent, it is reported, never papered over.
    if (this.strategy === 'vla' && !(hello.capabilities as { vla?: boolean } | undefined)?.vla) {
      return { available: false, reason: 'vla_unavailable: this clara-screen reports no VLA backend' };
    }
    return { available: true };
  }

  skipReason(task: EvalTask): string | null {
    if (task.requiresVla && this.strategy !== 'vla' && this.strategy !== 'auto') return 'requires_vla: the strategy rules out the pointer model';
    return null;
  }

  async open(task: EvalTask): Promise<{ listed: boolean }> {
    const surface = task.surface as { bundleId: string; windowTitle?: string };
    const pick = (reply: Reply) => {
      const all = ((reply.windows as { window: number; bundle: string; title: string; onscreen: boolean; minimized: boolean }[] | undefined) ?? []).filter(
        w => w.bundle === surface.bundleId && !w.minimized && (!surface.windowTitle || w.title.includes(surface.windowTitle)),
      );
      return all.find(w => w.onscreen) ?? all[0];
    };
    // Find the window with nothing hidden, then put the task's policy in force and ask again.
    const open = pick(await this.call({ op: 'windows', hidden_bundles: [] }));
    this.window = open?.window ?? 0;
    this.hidden = task.policy?.hiddenBundles ?? null;
    const listed = this.hidden ? !!pick(await this.call({ op: 'windows' })) : !!open;
    this.foregroundOk = this.strategy === 'auto' && !forbidsFocusSteal(task.verifier);
    if (this.window) {
      await this.call({ op: 'lease_set', lease: LEASE, window: this.window, agent: AGENT, expires: Date.now() + 600000 });
    }
    return { listed };
  }

  private async tree(menubar = false): Promise<{ lines: TreeLine[]; reply: Reply }> {
    const reply = await this.call({ op: 'ax_tree', window: this.window, fresh: true, ...(menubar ? { menubar: true } : {}) });
    const text = String(reply.text ?? '');
    this.observed += text.length;
    return { lines: parseAxTree(text), reply };
  }

  private async act(body: Record<string, unknown>, method?: string): Promise<ActOutcome> {
    const reply = await this.call({ op: 'act', window: this.window, lease: LEASE, ...body, ...(method ? { method } : {}) });
    const effect = typeof reply.effect === 'string' ? { effect: reply.effect } : {};
    if (reply.ok) return { ok: true, backend: String(reply.method_used ?? this.strategy), ...(reply.took_focus ? { tookFocus: true } : {}), ...effect };
    return { ok: false, backend: this.strategy, errorCode: reply.error ?? 'failed', detail: reply.detail, ...(typeof reply.reason === 'string' ? { reason: reply.reason } : {}) };
  }

  /** The helper's own input methods. `vla` is routed by the engine, so the helper sees `auto`. */
  private method(hasRef: boolean): string | undefined {
    if (this.strategy === 'event') return 'event';
    if (this.strategy === 'ax' && hasRef) return 'ax';
    return undefined;
  }

  private async resolve(hint: TargetHint): Promise<{ ref?: string; refused?: ActOutcome }> {
    const { lines, reply } = await this.tree();
    if (!reply.ok) return { refused: { ok: false, backend: this.strategy, errorCode: reply.error ?? 'failed', detail: reply.detail } };
    const found = findInTree(lines, hint);
    if (!found) return { refused: { ok: false, backend: this.strategy, errorCode: 'no_target', detail: `nothing in the accessibility tree matches ${JSON.stringify(hint.ax)}` } };
    return { ref: found.ref };
  }

  async click(hint: TargetHint, button: 'left' | 'right'): Promise<ActOutcome> {
    const { ref, refused } = await this.resolve(hint);
    if (refused) return refused;
    return this.act({ act: 'click', target: { ref }, button }, this.method(true));
  }

  async type(text: string, hint?: TargetHint): Promise<ActOutcome> {
    if (!hint) return this.act({ act: 'type', text }, this.method(false));
    const { ref, refused } = await this.resolve(hint);
    if (refused) return refused;
    return this.act({ act: 'type', text, target: { ref } }, this.method(true));
  }

  keys(combo: string): Promise<ActOutcome> {
    return this.act({ act: 'keys', keys: [combo] }, this.strategy === 'event' ? 'event' : undefined);
  }

  /** The menu bar's item for the end of a path, as the tree has it now. */
  private async menuLeaf(path: string[]): Promise<{ leaf?: TreeLine; refused?: ActOutcome }> {
    const { lines, reply } = await this.tree(true);
    if (!reply.ok) return { refused: { ok: false, backend: this.strategy, errorCode: reply.error ?? 'failed', detail: reply.detail } };
    return { leaf: lines.find(l => l.role === 'AXMenuItem' && l.name === path[path.length - 1]) };
  }

  /** The command itself: its key equivalent, pressed through the menu bar by accessibility (method_used ax_menu), or a press on the item. */
  private pick(path: string[], leaf: TreeLine | undefined, shortcut?: string): Promise<ActOutcome> {
    if (shortcut && this.strategy !== 'ax') return this.keys(shortcut);
    if (!leaf) return Promise.resolve({ ok: false, backend: this.strategy, errorCode: 'no_target', detail: `no menu item ${path.join(' > ')}` });
    return this.act({ act: 'press', target: { ref: leaf.ref } });
  }

  async menu(path: string[], shortcut?: string): Promise<ActOutcome> {
    const { leaf, refused } = await this.menuLeaf(path);
    if (refused) return refused;
    // An app in the background can leave its menu items disabled. Sending the key anyway does nothing and says
    // nothing, so the eval names it: this step needs the app in front.
    const disabled: ActOutcome = { ok: false, backend: this.strategy, errorCode: 'needs_foreground', detail: `${path.join(' > ')} is disabled while the app is in the background`, reason: 'disabled' };
    const outcome = leaf?.disabled ? disabled : await this.pick(path, leaf, shortcut);
    // Coming forward cures two failures: a disabled item, whether the tree said so or only the helper's refusal
    // did, and a press by ref the helper refused because another window of the app is the key window, where the
    // command would have acted. A background strategy stops here; `auto` may go on, outside a task that allows no
    // focus steal.
    if (outcome.ok || (outcome.reason !== 'disabled' && outcome.reason !== 'key_window')) return outcome;
    if (!this.foregroundOk) return { ...outcome, errorCode: 'needs_foreground' };
    return this.menuInFront(path, shortcut);
  }

  /**
   * What the engine's own menu route does when the background walk meets a disabled item or a key window that is
   * not this one: bring the window forward (a `focus` act by the foreground method, which sends no input), read the
   * menu bar again now that the window is the key one, press the item by accessibility, and put the window that was
   * in front back. The focus and the press are inside one foreground lease, which is the hold the helper's refusal
   * asks for. The menu bar is never clicked at a point. The step is reported as a focus steal, because it is one.
   */
  private async menuInFront(path: string[], shortcut?: string): Promise<ActOutcome> {
    const listed = ((await this.call({ op: 'windows' })).windows as { window: number; bundle: string; front?: boolean }[] | undefined) ?? [];
    // The window in front, to be put back: another app's, or another document of this app that the command would
    // otherwise leave behind this one.
    const before = listed.find(w => w.front && w.window !== this.window);
    // Nobody sits at an eval guest to answer a handoff prompt, so the helper is told not to ask; the reason is what it shows.
    const granted = await this.call({
      op: 'lease_set', lease: FOREGROUND_LEASE, foreground: true, agent: AGENT, expires: Date.now() + 60000,
      prompt_foreground: false, reason: `menu ${path.join(' > ')}`,
    });
    // A foreground that was refused (a person said no, another agent has it) is the answer, not something to push past.
    if (granted.ok === false) return { ok: false, backend: 'foreground', errorCode: String(granted.error ?? 'failed'), detail: String(granted.detail ?? 'the foreground lease was refused') };
    try {
      const forward = await this.act({ act: 'focus' }, 'foreground');
      if (!forward.ok) return forward;
      await sleep(this.focusSettleMs);
      const { leaf, refused } = await this.menuLeaf(path);
      if (refused) return { ...refused, tookFocus: true };
      if (leaf?.disabled) return { ok: false, backend: 'foreground', errorCode: 'failed', detail: `${path.join(' > ')} is disabled with the app in front as well`, reason: 'disabled', tookFocus: true };
      const picked = await this.pick(path, leaf, shortcut);
      return { ...picked, backend: picked.ok ? `foreground+${picked.backend}` : picked.backend, tookFocus: true };
    } finally {
      // The foreground lease covers any window, so it is what puts the window that was in front back.
      if (before) await this.call({ op: 'act', act: 'focus', window: before.window, lease: FOREGROUND_LEASE, method: 'foreground' });
      await this.call({ op: 'lease_clear', lease: FOREGROUND_LEASE });
    }
  }

  async readText(): Promise<string> {
    const { reply } = await this.tree();
    if (!reply.ok) throw new Error(`${reply.error ?? 'failed'}: could not read the accessibility tree`);
    return String(reply.text ?? '');
  }

  async close(): Promise<void> {
    if (this.hidden) await this.call({ op: 'windows', hidden_bundles: [] });
    this.hidden = null;
    await this.call({ op: 'lease_clear', lease: LEASE });
    this.window = 0;
    this.foregroundOk = false;
  }

  takeObservedChars(): number {
    const n = this.observed;
    this.observed = 0;
    return n;
  }
}

export interface ClaraScreenOptions {
  strategy?: Strategy;
  /** Path of the clara-screen binary on the machine under test. */
  bin?: string;
  /** `admin@<ip>` to run in a guest over ssh; local when absent. */
  ssh?: string;
  askpass?: string;
  usdPerMTok?: number;
  /** For tests: a transport that is neither. */
  sh?: Sh;
  /** For tests: the pause after an app is brought forward for a menu. */
  focusSettleMs?: number;
}

export class ClaraScreenCliDriver implements EvalDriver {
  readonly name: string;
  readonly label: string;
  private sh: Sh;
  private backend: ClaraScreenBackend;
  private strategy: Strategy;
  private options: ClaraScreenOptions;

  constructor(options: ClaraScreenOptions = {}) {
    this.options = options;
    this.strategy = options.strategy ?? 'auto';
    this.name = this.strategy === 'auto' ? 'clara-screen' : `clara-screen-${this.strategy}`;
    this.label = `clara-screen (${this.strategy})`;
    this.sh = options.sh ?? (options.ssh ? sshSh(options.ssh, options.askpass) : localSh());
    this.backend = new ClaraScreenBackend(this.sh, this.strategy, options.bin);
    if (options.focusSettleMs !== undefined) this.backend.focusSettleMs = options.focusSettleMs;
  }

  setup(): Promise<Availability> {
    return this.backend.health();
  }

  skipReason(task: EvalTask): string | null {
    if (task.surface.kind !== 'mac-app' && task.surface.kind !== 'electron') return 'unsupported_surface: this adapter drives Mac apps; use cdp-dom or dexter-cdp for web pages';
    return this.backend.skipReason(task);
  }

  runTask(task: EvalTask): Promise<EvalTaskResult> {
    return runMacTask(task, this.backend, this.sh, { usdPerMTok: this.options.usdPerMTok, fallbackBackend: this.strategy });
  }

  async teardown(): Promise<void> {}
}
