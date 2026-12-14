#!/usr/bin/env node
/**
 * clara-screen as a stdio MCP server: JSON-RPC 2.0, one message per line, no SDK. The same tool table backs the
 * CLI (`clara-screen call <tool>` and its named commands), so neither surface can do something the other cannot.
 *
 * Porcelain: desktop_intent, desktop_open, desktop_quit, desktop_batch. Plumbing: desktop_windows, desktop_window, desktop_look, desktop_ax,
 * desktop_clipboard, desktop_act, desktop_vla, desktop_cdp, desktop_lease, desktop_health, desktop_policy.
 */
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir, userInfo } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import {
  ACTION_CLASSES, ACT_KINDS, AUTO_ROUTES, CapabilityRegistry, CdpBackend, DesktopSession, INTENT_VERBS, OffHelperPort, PolicyEngine, STRATEGIES, ScreenRefusal,
  SocketHelperPort, VlaBackend, parsePolicyConfig, refuseUnknownKeys,
} from '../../core/src/index.ts'
import { InitialFocusRefusal, validateExpectation, waitBudget } from '../../core/src/router/session.ts'
import { vlaFocus } from '../../core/src/router/router.ts'
import type { Verification } from '../../core/src/router/session.ts'
import type { ActionClass, AppLauncher, AuditSink, Caller, ClipboardRequest, HelperPort, Intent, PolicyConfig, SessionActRequest, SurfaceTarget, VlaControls } from '../../core/src/index.ts'

export const VERSION = '0.1.6'
export const MCP_PROTOCOL_VERSIONS: readonly string[] = ['2025-06-18', '2025-03-26', '2024-11-05']

// Runtime: what both the CLI and the server are built on

export interface RuntimeOptions {
  /** Path to the helper socket, or `off` for a host with no helper. */
  socket?: string
  vlaUrls?: string[]
  /** `http://host:port` of a browser's DevTools endpoint, or a page's `ws://` URL. */
  cdpUrl?: string
  /** A real window number the page belongs to. Without it the page is a virtual window, -1. */
  cdpWindow?: number
  policyPath?: string
  /** Overrides the policy file's default profile. */
  profile?: string
  caller?: string
  surface?: SurfaceTarget
  /** Append the audit trail here as JSON lines. */
  auditPath?: string
  /** For tests: a helper port to use instead of the socket. */
  helper?: HelperPort
  /** For tests: how desktop_open and desktop_quit find, start and stop an app, instead of Launch Services. */
  launcher?: AppLauncher
  /**
   * The file shots are kept in between processes, or `off` for memory only (CLARA_SCREEN_SHOTS_FILE). Default:
   * `~/Library/Caches/clara-screen/shots.json`, except with an injected `helper`, where the default is memory only so
   * a test never writes to the home folder.
   */
  shotsPath?: string
  /** How long desktop_open watches a just-started app's first window (see SessionOptions.openSettleMs). */
  openSettleMs?: number
}

/** Where shots are kept between CLI invocations unless told otherwise. */
export const defaultShotsPath = (): string => join(homedir(), 'Library/Caches/clara-screen/shots.json')

export interface Runtime { session: DesktopSession; registry: CapabilityRegistry; caller: Caller; warnings: string[]; policyPath?: string }

const env = (name: string): string | undefined => process.env[name] || undefined
const list = (value: string | undefined): string[] => (value ?? '').split(',').map(s => s.trim()).filter(Boolean)

export async function createRuntime(options: RuntimeOptions = {}): Promise<Runtime> {
  const warnings: string[] = []
  const socket = options.socket ?? env('CLARA_SCREEN_SOCKET')
  const helper: HelperPort = options.helper ?? (socket === 'off' ? new OffHelperPort() : new SocketHelperPort(socket ? { path: socket } : {}))
  const cdpUrl = options.cdpUrl ?? env('CLARA_SCREEN_CDP_URL')
  const surface = options.surface ?? (socket === 'off' && cdpUrl ? 'headless-cdp' : 'local-macos')
  const vlaUrls = options.vlaUrls?.length ? options.vlaUrls : list(env('CLARA_SCREEN_VLA_URLS'))
  const registry = new CapabilityRegistry({ surface, helper, vla: new VlaBackend({ endpoints: vlaUrls, surface }) })

  if (cdpUrl) {
    try {
      const page = /^wss?:/.test(cdpUrl) ? new CdpBackend({ wsUrl: cdpUrl, surface }) : await CdpBackend.discover(cdpUrl, { surface })
      registry.attachCdp(page, options.cdpWindow !== undefined ? { window: options.cdpWindow } : {})
    } catch (error) { warnings.push(`cdp: ${error instanceof Error ? error.message : String(error)}`) }
  }

  const defaultPath = join(homedir(), '.config/clara-screen/policy.json')
  const policyPath = options.policyPath ?? env('CLARA_SCREEN_POLICY') ?? (existsSync(defaultPath) ? defaultPath : undefined)
  let config: PolicyConfig = {}
  if (policyPath) {
    const parsed = parsePolicyConfig(readFileSync(policyPath, 'utf8'))
    config = parsed.config
    warnings.push(...parsed.warnings.map(w => `policy: ${w}`))
  }
  if (options.profile) config = { ...config, defaultProfile: options.profile }

  const auditPath = options.auditPath ?? env('CLARA_SCREEN_AUDIT')
  const audit: AuditSink | undefined = auditPath ? { record: entry => appendFileSync(auditPath, JSON.stringify(entry) + '\n') } : undefined
  const id = options.caller ?? env('CLARA_SCREEN_CALLER') ?? `cli-${userInfo().username}`
  const shotsGiven = options.shotsPath ?? env('CLARA_SCREEN_SHOTS_FILE') ?? (options.helper ? 'off' : defaultShotsPath())
  const shotsPath = shotsGiven === 'off' ? undefined : shotsGiven
  const session = new DesktopSession({
    registry, policy: new PolicyEngine(config, audit ? { audit } : {}), ...(audit ? { audit } : {}), ...(options.launcher ? { launcher: options.launcher } : {}),
    ...(shotsPath ? { shotsPath } : {}), ...(options.openSettleMs !== undefined ? { openSettleMs: options.openSettleMs } : {}),
  })
  return { session, registry, caller: { id, name: id }, warnings, ...(policyPath ? { policyPath } : {}) }
}

// Tools

export interface ToolDef { name: string; description: string; inputSchema: { type: 'object'; properties: Record<string, unknown>; required?: string[]; additionalProperties: false } }

const STATUS_ITEMS = 'For right-side status items (NSStatusItem or tray icons), find app: "Window Server", title: "Menubar" in desktop_windows. Use that window number in desktop_ax with query for the app or icon label.'
const MENUBAR = 'On an app window, menubar: true reads the left-side main menu bar (File, Edit). ' + STATUS_ITEMS
const WINDOW = { type: 'integer', description: 'Window number from desktop_windows. Pages attached over CDP have numbers below zero.' }
const TARGET = {
  description: 'What to act on: a name as a string ("Save"), or "ref:e12", "point:120,40" (window points), "shot:<id>:x,y" (pixels of a desktop_look image), "selector:#save", "text:Save", "role:button"; or an object with any of ref, role, name, text, selector, point {x,y}, shotPoint {shot,x,y}, description.',
  anyOf: [{ type: 'string' }, { type: 'object' }],
}
const POINT_TARGET = {
  description: 'An object: {ref} from desktop_ax, {point:{x,y}} in window points, or {shot,x,y} in the pixels of a desktop_look image. Or the same as a string: "ref:e12", "point:120,40", "shot:<id>:x,y".',
  anyOf: [{ type: 'object' }, { type: 'string' }],
}

const WAIT = { type: 'integer', minimum: 0, maximum: 30000 }
const BOOL = { type: 'boolean' }
const VLA_CONTROLS = {
  roi: {
    description: 'Magnify a sub-region of a native window for Dexter. Give x, y, width, height in window points from the top-left corner, as {"x":100,"y":40,"width":300,"height":200} or "100,40,300,200". Include both ends of a drag. Each run reports view.effectiveRoi, view.jpegSize and view.magnification. Unsupported on CDP pages.',
    anyOf: [
      { type: 'object', required: ['x', 'y', 'width', 'height'], properties: {
        x: { type: 'number', minimum: 0 }, y: { type: 'number', minimum: 0 },
        width: { type: 'number', exclusiveMinimum: 0 }, height: { type: 'number', exclusiveMinimum: 0 },
      } },
      { type: 'string', description: 'x,y,w,h' },
    ],
  },
  trace: { type: 'boolean', description: 'Include per-observation timing and pointer state in each model result, without images.' },
  noProgress: {
    type: 'object', additionalProperties: false, description: 'For release tasks, stop a stalled model after both thresholds are met.',
    properties: { windowMs: { type: 'number', exclusiveMinimum: 0, default: 2200 }, minCalls: { type: 'integer', minimum: 2, default: 10 } },
  },
}
const EXPECT = {
  type: 'object', additionalProperties: false, anyOf: [{ required: ['ax'] }, { required: ['window'] }],
  description: 'Verify all requested conditions before continuing. Returns verification.outcome verified, failed or inconclusive. Verification never replays input. Default waitMs 1000.',
  properties: {
    waitMs: WAIT,
    ax: { type: 'object', additionalProperties: false, minProperties: 1, description: 'Give exactName or role, or use the named or ref target of the action.',
      properties: { exactName: { type: 'string' }, role: { type: 'string' }, value: { type: ['string', 'number', 'boolean'] },
        valueChanged: BOOL, focused: BOOL, selected: BOOL, exists: BOOL } },
    window: { type: 'object', additionalProperties: false, minProperties: 1,
      properties: { opened: BOOL, closed: BOOL, titleContains: { type: 'string' }, titleChanged: BOOL } },
  },
}
const REQUIRE_EFFECT = [{ type: 'boolean' }, { type: 'string', enum: ['changed'] }]
const STEP = {
  type: 'object', additionalProperties: false, required: ['tool'],
  properties: {
    tool: { type: 'string', description: 'Any other tool name. Use desktop_act with act, desktop_intent with verb, or desktop_vla with instruction. Put roi and trace in args as on the individual tools. Verify with desktop_ax or desktop_look.' },
    args: { type: 'object' }, waitMs: WAIT, expect: EXPECT,
    requireEffect: { description: 'true: fail this step as no_effect when its act changed nothing. "changed": fail it unless the act is known to have changed something. A state verb goes by the state it read back: the one it names passes both (already: true, or visible: true after scroll_to), the other (checked: false after check) fails both. expectChanged: true is the same as true.', anyOf: REQUIRE_EFFECT },
    expectChanged: { description: 'Alias for requireEffect.', anyOf: REQUIRE_EFFECT },
  },
}

// Each schema lists every key its tool takes and is closed: callTool refuses what the schema does not list, so the
// table is the only list there is and the two cannot drift.
export const TOOLS: readonly ToolDef[] = [
  {
    name: 'desktop_intent',
    description: `Do something to a window and let the engine pick how. Verbs: ${INTENT_VERBS.join(', ')}. Routes tried in order: ${Object.entries(AUTO_ROUTES).map(([v, r]) => `${v}: ${r.join(' > ')}`).join('; ')}. choose (not set_field) brings a dropdown to the option text names: exact, then ignoring case, then one unique part. One approval per route covers its focus, keys, presses, click and Escape. detail has chosen, valueAfter, verified, already (nothing was sent); no match, or several, is not_found with error.detail.options or candidates. Returns ok, backendUsed, triedBackends, skipped, blocker and error; blocker is set whenever a prompt only a person can clear is up, even when ok. A bad_request or a person refusing the foreground (user_denied) ends the intent at once. Only the pointer model uses roi and trace. Pin strategy to vla to require it. An unreachable model then fails as vla_unavailable.`,
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['window'],
      properties: {
        ...VLA_CONTROLS, expect: EXPECT, verb: { type: 'string', enum: [...INTENT_VERBS], description: 'Required unless intent is supplied.' },
        intent: { type: 'string', enum: [...INTENT_VERBS], description: 'Alias for verb.' }, window: WINDOW, target: TARGET, from: TARGET, to: TARGET,
        text: { type: 'string', description: 'set_field: the text to put in the field. choose: the option, as its list writes it.' },
        path: { anyOf: [{ type: 'array', items: { type: 'string' } }, { type: 'string' }], description: 'menu: whole item titles from the menu bar down to a command, as ["File","Export","PNG"] or "File>Export>PNG" (› also separates). A trailing … may be left out. A path that stops short presses nothing and says where.' },
        targetText: { type: 'string', description: 'scroll_until: text that must become visible.' },
        container: TARGET,
        strategy: { type: 'string', enum: [...STRATEGIES] },
        hint: { type: 'string', description: 'The instruction for a pointer model, instead of one built from the target.' },
        button: { type: 'string', enum: ['left', 'right'] }, count: { type: 'integer' }, submit: { type: 'boolean' },
        direction: { type: 'string', enum: ['down', 'up'] }, maxSteps: { type: 'integer' }, step: { type: 'number' }, timeoutMs: { type: 'integer' },
      },
    },
  },
  {
    name: 'desktop_clipboard',
    description: 'Read clipboard text, replace it with text, or copy the selection once from a native window and restore the previous items. Read and copy can include type names. Clipboard access needs separate permission. Never retry uncertain delivery.',
    inputSchema: { type: 'object', required: ['action'], additionalProperties: false, properties: {
      action: { type: 'string', enum: ['read', 'write', 'copy'] },
      text: { type: 'string', description: 'Required for write only.' },
      window: { type: 'integer', minimum: 1, description: 'Required for copy only.' },
      includeTypes: { type: 'boolean', description: 'Include type names on read or copy.' },
    } },
  },
  { name: 'desktop_windows', description: 'List windows: number, app, bundle, title, frame. Start here. ' + STATUS_ITEMS + ' app keeps only windows whose app name, bundle id or Open/Save panel owner contains it (case-insensitive).', inputSchema: { type: 'object', additionalProperties: false, properties: { app: { type: 'string', description: 'Only windows of this app: a case-insensitive part of its name or bundle id.' }, onScreenOnly: { type: 'boolean', description: 'Skip minimized and off-screen windows for a faster list.' } } } },
  {
    name: 'desktop_window',
    description: 'Move or resize a native app window in the background. Give at least one coordinate, dimension or display. Global points start at the main display’s top left. Returns before, requested, after, moved, resized and effect. ok is false if the app adjusted or ignored the requested frame.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['window'], properties: {
      window: { type: 'integer', minimum: 1, description: 'Native app window number from desktop_windows.' },
      x: { type: 'number', description: 'Global left edge, negative on displays to the left.' },
      y: { type: 'number', description: 'Global top edge, increasing downwards.' },
      width: { type: 'number', exclusiveMinimum: 0, description: 'New width in points. Omit to keep current width.' },
      height: { type: 'number', exclusiveMinimum: 0, description: 'New height in points. Omit to keep current height.' },
      display: { anyOf: [{ type: 'string', enum: ['main', 'secondary'] }, { type: 'integer', minimum: 1 }],
        description: 'Main display, first secondary display or numeric display id. Centers omitted coordinates and clamps the origin to the usable area, excluding the menu bar and Dock. Oversized windows align to the top or left.' },
    } },
  },
  {
    name: 'desktop_look',
    description: 'Screenshot a window. Returns a shot id and the image path. When occluded is true, the windows in occludedBy cover the entire image region. Pixels may be stale, so prefer desktop_ax. Shot pixels can be used as targets in this process or a later one. edge sets the longest side in pixels, and the result\'s edge says when the image came back smaller (clamped). crop takes only part of the window, and the result\'s crop says whether it was applied.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['window'], properties: { window: WINDOW, out: { type: 'string' }, edge: { type: 'integer', description: 'Longest side of the image in pixels (default 1280; the helper has a ceiling).' }, crop: { description: 'Part of the window in window points from its top left: {x, y, width, height} or "x,y,w,h".', anyOf: [{ type: 'object' }, { type: 'string' }] }, quality: { type: 'number' }, annotate: { type: 'boolean', description: 'Draw element refs on the image.' }, image: { type: 'boolean', description: 'Attach the image itself (default true over MCP).' } } },
  },
  {
    name: 'desktop_ax',
    description: 'Read a window as text with element refs. ' + MENUBAR + ' If sheetInParentWindow is present, read that window for the sheet controls. Add waitMs to poll fresh reads for a query, role or exactName match. A timeout fails the step. A page attached over DevTools is read as an outline that takes query, role, exactName and maxBytes, in waits too; when it leaves elements out, truncated is true and its last line says how many.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['window'], properties: { window: WINDOW, query: { type: 'string' }, role: { type: 'string' }, exactName: { type: 'string' }, exact_name: { type: 'string' }, wait_ms: WAIT, max_bytes: { type: 'integer' }, ref: { type: 'string' }, menubar: { type: 'boolean', description: MENUBAR }, skeleton: { type: 'boolean' }, fresh: { type: 'boolean' }, waitMs: { type: 'integer', minimum: 0, maximum: 30000, description: 'Polling budget in ms. A read already in progress may finish later.' }, maxBytes: { type: 'integer' } } },
  },
  {
    name: 'desktop_act',
    description: 'One low-level act. An auto command shortcut reports matchedMenu or refuses a disabled menu item with needs_foreground. Native drag needs method foreground. For cells, one untargeted type with tabs and newlines sends real Tab and Return keys on macOS. method: auto, ax, event (background, window-targeted), foreground (real pointer; the foreground is taken for the act and given back, and a person who says no is user_denied), cdp (the attached page). Targets are objects or strings such as "point:120,40". A shot target is refused as stale_shot once its window changed, you scrolled it or its owner was seen using it. The owner is seen only while you hold the window, so no refusal does not prove the image is current. The result says how it was delivered (methodUsed) and, apart from that, what it did: effect is changed, no_effect (delivered, nothing moved) or unknown (nothing to watch, as on a canvas), and focusRestored says whether the window in front before is in front again. targetAlreadyFront flags a background action on an app already in front during user activity. A refusal names a blocker on the desktop in error.detail.blocker. A page act that raises a JavaScript dialog returns it as dialog. Nothing else reaches that page (dialog_open) until act dialog answers it with name accept or dismiss and optional text for a prompt. Closing the connection dismisses an open dialog.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['act', 'window'],
      properties: {
        expect: EXPECT, act: { type: 'string', enum: [...ACT_KINDS] }, window: WINDOW, target: { ...POINT_TARGET, description: POINT_TARGET.description + ' Also "name:Go Back" or {exactName, role?} for a unique fresh AX match.' }, to: POINT_TARGET, path: { type: 'array', items: POINT_TARGET },
        method: { type: 'string', enum: ['auto', 'ax', 'event', 'foreground', 'cdp'] }, button: { type: 'string', enum: ['left', 'right'] }, count: { type: 'integer' },
        mods: { type: 'array', items: { type: 'string' } }, text: { type: 'string' }, keys: { type: 'array', items: { type: 'string' } }, name: { type: 'string', description: 'For act "action": an action the element lists, or a state verb that reaches a state and reads it back (already: true when it was so): check, uncheck, expand, collapse, clear, scroll_to, select (the element\'s own selected state: a row, a tab, a cell through its row; not a dropdown\'s option).' },
        dx: { type: 'number' }, dy: { type: 'number' }, unit: { type: 'string', enum: ['line', 'pixel'] }, confirm: { type: 'boolean' }, sensitive: { type: 'boolean' },
        generation: { type: 'integer', description: 'The generation in the desktop_ax or desktop_look reply the target came from. Refused as stale_generation if the window was resized since.' },
      },
    },
  },
  {
    name: 'desktop_vla',
    description: 'Give Dexter-1 or another vla_protocol server one instruction or several for a window. Use roi to magnify small targets and trace to inspect each observation. Fails as vla_unavailable when none is configured or reachable.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['window'], properties: { ...VLA_CONTROLS, window: WINDOW, instruction: { type: 'string' }, instructions: { type: 'array', items: { type: 'string' } }, endRule: { type: 'string', enum: ['release', 'status'] }, timeoutMs: { type: 'integer' }, foreground: { type: 'boolean' }, warmup: { type: 'boolean' } } },
  },
  {
    name: 'desktop_open',
    description: 'Start an app by name and wait for its window. It opens in the background, behind whatever is in front; activate brings it forward (a foreground act). Returns the app\'s bundle id and windows, ready for the other tools; timedOut when none appeared in time. A just-started app\'s first window is given a moment, so a splash screen that closes is replaced by the window after it (settled). unexpectedActivation flags a background launch that came forward. Check focusRestored for handback, even for menu-only apps. An app that policy hides or makes look-only is refused before it starts.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['app'], properties: { app: { type: 'string', description: 'The app\'s name, such as "Numbers", its bundle id or the full path of its bundle.' }, activate: { type: 'boolean' }, timeoutMs: { type: 'integer', description: 'How long to wait for a window (default 8000).' } } },
  },
  {
    name: 'desktop_quit',
    description: 'Ask an app to quit, by name, and wait for it to stop and its windows to go. The app is asked, never killed: one that stops to ask about unsaved changes is still there at the deadline, and the reply has quit: false, timedOut and the windows it shows (the sheet or Save panel to answer). An app that was not running is quit: true at once. running is whether its process is still there. An app that policy hides or makes look-only is refused.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['app'], properties: { app: { type: 'string', description: 'The app\'s name, such as "TextEdit", its bundle id or the full path of its bundle.' }, timeoutMs: { type: 'integer', description: 'How long to wait for it to go (default 3000).' } } },
  },
  {
    name: 'desktop_batch',
    description: 'Run planned steps in order on one connection. Use window "$new" or "$opened" in args after an act or intent for a unique new same-owner window, with optional waitMs. A step can carry expect or args.expect. Batch expect checks the last act or intent. Holds the foreground across steps that request it. For inline rename or popovers that dismiss when focus returns, use one batch with holdForeground true. tookFocus reports the initial focus change, focusHeld marks foreground steps under that hold, and focusRestored reports handback. A null means the helper did not report it. A click or press followed by untargeted keys or type in that window stops on no_effect by default. requireEffect false opts out, true rejects no_effect and incidental title or chrome changes, "changed" also rejects unknown. continueOnError runs later steps even after failures. ok means delivery and any requested checks succeeded. Check unverified step indexes and use desktop_ax or desktop_look to verify. A step with an unknown tool, or a key its tool does not take, refuses the batch before step one: nothing runs.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['steps'],
      properties: {
        steps: { type: 'array', minItems: 1, items: STEP },
        holdForeground: { type: 'boolean', description: 'Focus the first native target before step one and hold through reads and input. Keys and type on that target default to foreground. Hand back once at the end unless already held.' },
        expect: EXPECT, compact: { type: 'boolean', description: 'Omit raw helper data from successful acts.' }, continueOnError: { type: 'boolean', description: 'A step whose delivery is unknown (detail.reason delivery_unknown) still ends the batch: read the window first.' },
      },
    },
  },
  {
    name: 'desktop_cdp',
    description: 'Send any Chrome DevTools Protocol method to the page attached to a window. A call that raises a JavaScript dialog returns dialog and no result: answer it with desktop_act dialog.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['window', 'method'], properties: { window: WINDOW, method: { type: 'string' }, params: { type: 'object' } } },
  },
  {
    name: 'desktop_lease',
    description: 'Window leases: list who holds what, hold a window before a run of calls, or release it when done. Input calls hold their window on their own. For inline rename or popovers that dismiss on focus loss, use a single desktop_batch with holdForeground true.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { action: { type: 'string', enum: ['list', 'hold', 'release'] }, window: { description: 'A window number, or "foreground".' } } },
  },
  {
    name: 'desktop_health',
    description: 'Which backends work right now (ax, window_event, foreground_event, cdp, vla), the helper version and buildVersion in backends.ax.detail, any blocker (locked, tcc_modal, auth_sheet, verification_gate), leases, and the pointer model endpoints.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { force: { type: 'boolean', description: 'Probe again, ignoring cached results and open circuits.' } } },
  },
  {
    name: 'desktop_policy',
    description: 'Policy: show (the caller\'s profile, app rules and the systemChrome preference), profiles (every profile and its effects), check (what would be decided for an action class and app).',
    inputSchema: { type: 'object', additionalProperties: false, properties: { action: { type: 'string', enum: ['show', 'profiles', 'check'] }, actionClass: { type: 'string', enum: [...ACTION_CLASSES] }, bundle: { type: 'string' }, userActive: { type: 'boolean' }, caller: { type: 'string' }, trustTier: { type: 'string' } } },
  },
]

type Args = Record<string, unknown>

/** Whether a tool's result reports a failure it did not throw: an intent that did not succeed, or a pointer model run that did not finish. */
export function toolFailed(name: string, result: unknown): boolean {
  if (name === 'desktop_intent' || name === 'desktop_act' || name === 'desktop_window') return (result as { ok?: boolean }).ok === false
  if (name === 'desktop_vla') return ((result as { results?: { ok?: boolean }[] }).results ?? []).some(r => r.ok === false)
  if (name === 'desktop_batch') return (result as { ok?: boolean }).ok === false
  return false
}

export const MAX_BATCH_STEPS = 200
export interface BatchStepResult { tool: string; window?: number; ok: boolean; ms: number; result?: unknown; error?: { code: string; message: string; retryable?: boolean; detail?: Record<string, unknown> } }
export interface BatchResult {
  ok: boolean
  /** Steps that ran and succeeded. */
  completed: number
  total: number
  /** Index of the first step that failed. */
  failedAt?: number
  /** True when steps after the failure were not run. */
  stopped?: boolean
  /** Delivered acts and intents with no observed change, including unknown effects. A state verb goes by the state it read back: listed when that is the other one. */
  unverified?: number[]
  /** The initial focus act changed focus, or null if the helper did not say. */
  tookFocus?: boolean | null
  /** The foreground lease ended and the helper checked the original app. */
  focusRestored?: boolean | null
  error?: BatchStepResult['error']
  verification?: Verification
  results: BatchStepResult[]
}

function axArgs(input: Args): Args {
  const args = { ...input }
  for (const [alias, name] of [['exact_name', 'exactName'], ['wait_ms', 'waitMs'], ['max_bytes', 'maxBytes']]) {
    if (args[alias] === undefined) continue
    if (args[name] !== undefined && args[name] !== args[alias]) throw bad(`conflicting ${alias} and ${name}`)
    args[name] = args[alias]
    delete args[alias]
  }
  return args
}
const isMutation = (tool: string) => tool === 'desktop_act' || tool === 'desktop_intent'
/** A step whose reply was lost: a tool throws it as a refusal, an intent returns it in its result. */
const deliveryUnknown = (entry: BatchStepResult): boolean =>
  [entry.error, isObject(entry.result) ? entry.result.error : undefined].some(e => isObject(e) && isObject(e.detail) && e.detail.reason === 'delivery_unknown')
const isOpened = (window: unknown) => window === '$new' || window === '$opened'

function intentArgs(input: Args, prefix = ''): Args {
  if (input.intent === undefined) return input
  if (input.verb !== undefined && input.verb !== input.intent) throw bad(prefix + 'conflicting verb and intent')
  return { ...input, verb: input.intent }
}

/**
 * A press that changed nothing because nothing needed changing: `already` on an act result, `detail.already` on an
 * intent's. The tab was the selected one, the field had the keyboard: what the next keys need is there.
 */
const nothingToDo = (result: unknown): boolean => isObject(result) && (result.already === true || (isObject(result.detail) && result.detail.already === true))

/**
 * Tool calls in order on one runtime. The session keeps the caller's window lease from one step to the next, so the
 * helper sees one continuous holder. A step fails by throwing a refusal or by a result its own tool counts as failed.
 */
async function runBatch(runtime: Runtime, args: Args, cancelled?: AbortSignal): Promise<BatchResult> {
  const steps = args.steps
  if (!Array.isArray(steps) || !steps.length) throw bad('steps is a list of {tool, args}, at least one')
  if (steps.length > MAX_BATCH_STEPS) throw bad(`a batch takes at most ${MAX_BATCH_STEPS} steps`)
  // Validate the envelope before running. Targets and refs are resolved on the desktop left by the previous step.
  const lastAct = steps.findLastIndex(s => isMutation(s?.tool))
  if (args.expect !== undefined && lastAct < 0) throw bad('A batch expect needs an act or intent')
  const anchors = new Set<number>()
  let anchor = -1
  const calls = steps.map((step, i): { tool: string; args: Args; requireEffect: boolean | 'changed' | undefined } => {
    const s = step as { tool?: unknown; args?: unknown; waitMs?: unknown; expect?: unknown; requireEffect?: unknown; expectChanged?: unknown } | null
    if (isObject(s)) refuseUnknownKeys(`steps[${i}]`, s, Object.keys(STEP.properties), { name: 'tool', arguments: 'args' })
    if (!s || typeof s !== 'object' || typeof s.tool !== 'string') throw bad(`steps[${i}] needs a tool name`)
    if (s.tool === 'desktop_batch') throw bad(`steps[${i}]: a batch cannot hold a batch`)
    if (!TOOLS.some(t => t.name === s.tool)) throw bad(`steps[${i}]: unknown tool ${s.tool}`)
    if (s.args !== undefined && (s.args === null || typeof s.args !== 'object' || Array.isArray(s.args))) throw bad(`steps[${i}]: args is an object`)
    const wanted = s.requireEffect ?? s.expectChanged
    if (wanted !== undefined && typeof wanted !== 'boolean' && wanted !== 'changed') throw bad(`steps[${i}]: requireEffect is false, true or "changed"`)
    if (wanted && s.tool !== 'desktop_act' && s.tool !== 'desktop_intent') throw bad(`steps[${i}]: requireEffect goes on a desktop_act or desktop_intent step`)
    const input = s.tool === 'desktop_ax' ? axArgs((s.args ?? {}) as Args) : { ...((s.args ?? {}) as Args) }
    // Keys are settled for every step before the first one runs: a typo in step seven must not leave six done.
    // What a target or a region holds is read when its step runs, on the desktop the step before it left.
    // The wait for a new window may ride in the arguments of the step that waits: it is the batch's, not the tool's.
    const { waitMs, ...own } = input
    strictArgs(s.tool, isOpened(input.window) ? own : input, `steps[${i}]: `)
    nestedKeys(s.tool, input, `steps[${i}]: `)
    const expectations = [input.expect, s.expect, i === lastAct ? args.expect : undefined].filter(v => v !== undefined)
    if (expectations.length) {
      if (!isMutation(s.tool) || expectations.length > 1) throw bad(`steps[${i}]: use one expect on an act or intent`)
      validateExpectation(expectations[0])
      input.expect = expectations[0]
    }
    if (isOpened(input.window)) {
      if (anchor < 0 || !['desktop_ax', 'desktop_look', 'desktop_window', 'desktop_act', 'desktop_intent', 'desktop_vla'].includes(s.tool)) {
        throw bad(`steps[${i}]: $new needs a prior act or intent with a window number`)
      }
      if (s.waitMs !== undefined && input.waitMs !== undefined && s.waitMs !== input.waitMs) throw bad('conflicting window waits')
      input.waitMs = waitBudget(s.waitMs === undefined ? input.waitMs : s.waitMs)
      anchors.add(anchor)
    } else if (isMutation(s.tool)) anchor = i
    // Reject conflicting names before any input.
    return { tool: s.tool, args: s.tool === 'desktop_intent' ? intentArgs(input, `steps[${i}]: `) : input, requireEffect: wanted }
  })
  if (args.holdForeground !== undefined && typeof args.holdForeground !== 'boolean') throw bad('holdForeground must be boolean')
  let focusWindow: number | undefined
  if (args.holdForeground) {
    const target = calls.find(c => ['desktop_act', 'desktop_intent', 'desktop_ax', 'desktop_look', 'desktop_window', 'desktop_vla'].includes(c.tool))
    if (!target) throw bad('holdForeground needs a step targeting a native window')
    focusWindow = windowOf(target.args)
    for (const { tool, args: input } of calls) {
      if (tool === 'desktop_lease' && input.action === 'release' && (input.window === 'foreground' || Number(input.window) === focusWindow)) {
        throw bad('Cannot release the held foreground or target window during the batch')
      }
      if (tool === 'desktop_act' && Number(input.window) === focusWindow && (input.act === 'keys' || input.act === 'type')) {
        input.method ??= 'foreground'
      }
    }
  }
  // A read or a step in another window does not remove the dependency. The next input in this window decides.
  const keyboardNext = new Set<number | '$new'>()
  // The steps whose requirement is this rule's, not the caller's. One that had nothing to do has met it.
  const implied = new Set<object>()
  for (const call of calls.toReversed()) {
    if (call.tool !== 'desktop_act' && call.tool !== 'desktop_intent') continue
    const window = isOpened(call.args.window) ? '$new' : Number(call.args.window)
    const action = call.tool === 'desktop_act' ? call.args.act : call.args.verb
    if (keyboardNext.has(window) && (action === 'click' || action === 'press') && !call.args.expect && call.requireEffect === undefined) { call.requireEffect = true; implied.add(call) }
    if ((action === 'type' || action === 'keys') && call.args.target === undefined) keyboardNext.add(window)
    else keyboardNext.delete(window)
  }
  const unverified: number[] = []
  const results: BatchStepResult[] = []
  let failedAt: number | undefined
  let tookFocus: boolean | null = null
  let focusError: BatchResult['error']
  let focusRestored: boolean | undefined
  let verification: Verification | undefined
  let resolveOpened: Awaited<ReturnType<DesktopSession['watchOpened']>> | undefined
  // One foreground hold for the whole batch: a step that needs the foreground takes it and the next step keeps it, so
  // focus does not go back to the previous app (and close a context menu) between steps. Given back once at the end.
  await runtime.session.withForegroundHold(runtime.caller, async (beforeStep, taken) => {
    tookFocus = taken
    for (const [i, call] of calls.entries()) {
      // The client cancelled this call: the steps it had left are not run, reads and waits included.
      if (cancelled?.aborted) break
      const t0 = Date.now()
      let entry: BatchStepResult
      try {
        await beforeStep()
        const input = { ...call.args }
        let resolved: number | undefined
        if (anchors.has(i)) {
          resolveOpened = undefined
          resolveOpened = await runtime.session.watchOpened(runtime.caller, windowOf(input), {
            foreground: input.method === 'foreground' || input.strategy === 'foreground', sensitive: input.sensitive === true,
          })
        }
        if (isOpened(input.window)) {
          if (!resolveOpened) throw bad('The opening step failed')
          const child = await resolveOpened(waitBudget(input.waitMs))
          input.window = resolved = child.window
          if (call.tool === 'desktop_act') {
            if (input.generation !== undefined && input.generation !== child.generation) throw new ScreenRefusal('stale_generation', 'Unexpected window generation')
            input.generation = child.generation
          }
          if (call.tool !== 'desktop_ax' || !(input.exactName || input.query || input.role)) delete input.waitMs
          else input.waitMs = Math.max(0, waitBudget(input.waitMs) - (Date.now() - t0))
        }
        const result = await callTool(runtime, call.tool, input)
        if (focusWindow !== undefined && isObject(result) && (result.methodUsed === 'foreground' ||
            result.backendUsed === 'foreground' || result.backendUsed === 'vla+foreground' ||
            (call.tool === 'desktop_vla' && input.foreground === true))) {
          result.focusHeld = true
        }
        entry = { tool: call.tool, ...(resolved !== undefined ? { window: resolved } : {}), ok: !toolFailed(call.tool, result), ms: Date.now() - t0, result }
        if (i === lastAct && args.expect !== undefined && isObject(result)) verification = result.verification as Verification
        if (implied.has(call) && nothingToDo(result)) call.requireEffect = undefined
        if (entry.ok && isMutation(call.tool)) {
          const verified = isObject(result) && isObject(result.verification) && result.verification.outcome === 'verified'
          const intercepted = call.tool === 'desktop_act' && isObject(result) && result.blockedBy
          const state = stateRead(call.tool, call.args, result)
          const missed = intercepted
            ? new ScreenRefusal('no_effect', `steps[${i}] went to another window. Check blockedBy before continuing.`, { detail: { step: i, blockedBy: intercepted } })
            : call.requireEffect ? effectMissed(i, result, call.requireEffect, state) : undefined
          if (missed) entry = { ...entry, ok: false, error: missed.toJSON() }
          else if (!verified && (state ? !state.reached : effectOf(result) !== 'changed' && !saidAlready(result))) unverified.push(i)
          if (entry.ok && args.compact === true && call.tool === 'desktop_act' && isObject(result)) {
            const { raw, ...receipt } = result
            entry.result = receipt
          }
        }
      } catch (error) {
        entry = { tool: call.tool, ok: false, ms: Date.now() - t0, error: error instanceof ScreenRefusal ? error.toJSON() : { code: 'failed', message: error instanceof Error ? error.message : String(error) } }
      }
      if (!entry.ok && anchors.has(i)) resolveOpened = undefined
      // The hold has a limit. The step it ended is named, so the caller knows where to pick the work up.
      const failure = entry.ok ? undefined : entry.error ?? (isObject(entry.result) && isObject(entry.result.error) ? entry.result.error as NonNullable<BatchStepResult['error']> : undefined)
      if (failure?.detail?.reason === 'foreground_limit') {
        entry.error = { ...failure, message: `This batch held the foreground for its limit of ${Math.round(Number(failure.detail.heldMs) / 1000)} s, which ended it at steps[${i}], and the foreground has been given back. Split the batch: look at what steps[${i}] left, then run it and the steps after it in another`, detail: { ...failure.detail, step: i } }
      }
      results.push(entry)
      // continueOnError is for a step that did nothing. One whose reply was lost may have run, and the steps after it
      // were planned for a window it may have changed, so the batch ends there. The step's error says what to read.
      if (!entry.ok) { failedAt ??= i; if (args.continueOnError !== true || deliveryUnknown(entry)) break }
    }
  }, restored => { focusRestored = restored }, focusWindow).catch(error => {
    if (!(error instanceof InitialFocusRefusal)) throw error
    tookFocus = error.tookFocus
    focusError = error.toJSON()
  })
  return {
    ...(focusWindow !== undefined ? { tookFocus, focusRestored: focusRestored ?? null } : focusRestored !== undefined ? { focusRestored } : {}),
    ...(focusError ? { error: focusError } : {}),
    ...(verification ? { verification } : {}),
    ok: !focusError && failedAt === undefined, completed: results.filter(r => r.ok).length, total: calls.length,
    ...(unverified.length ? { unverified } : {}),
    ...(failedAt !== undefined ? { failedAt } : {}), ...(results.length < calls.length ? { stopped: true } : {}), results,
  }
}
const bad = (message: string): ScreenRefusal => new ScreenRefusal('bad_request', message)

/** What an act or an intent says it did: `effect` on an act result, `detail.effect` on an intent's. */
export function effectOf(result: unknown): string | undefined {
  const r = result as { effect?: unknown; detail?: { effect?: unknown } } | null
  const effect = r?.effect ?? r?.detail?.effect
  return typeof effect === 'string' ? effect : undefined
}
/**
 * The step found its target already as it was asked to be, so nothing needed doing: `no_effect`, and not a miss.
 * `already` on an act result, `detail.already` on an intent's.
 */
const saidAlready = (result: unknown): boolean => isObject(result) && (result.already === true || (isObject(result.detail) && result.detail.already === true))
/** The state each state verb is for, under the name its reply reads it back by. `clear` reads none back. */
const VERB_STATE: Record<string, readonly [field: string, want: boolean]> = {
  check: ['checked', true], uncheck: ['checked', false], expand: ['expanded', true], collapse: ['expanded', false],
  select: ['selected', true], scroll_to: ['visible', true],
}
interface StateRead { verb: string; field: string; got: boolean; reached: boolean }
/** What a state verb step read back, beside what its verb is for. Nothing for any other step, or a reply with no such state. */
function stateRead(tool: string, args: Args, result: unknown): StateRead | undefined {
  if (tool !== 'desktop_act' || args.act !== 'action' || typeof args.name !== 'string' || !isObject(result)) return undefined
  const verb = args.name.toLowerCase().replace(/[- ]/g, '_')   // as the helper reads the name
  if (!Object.hasOwn(VERB_STATE, verb)) return undefined
  const [field, want] = VERB_STATE[verb]!
  const got = result[field]
  return typeof got === 'boolean' ? { verb, field, got, reached: got === want } : undefined
}
function effectMissed(step: number, result: unknown, required: true | 'changed', state?: StateRead): ScreenRefusal | undefined {
  const effect = effectOf(result) ?? 'unknown'
  const incidental = isObject(result) && (result.incidentalChange || (isObject(result.detail) && result.detail.incidentalChange))
  if (incidental) return new ScreenRefusal('no_effect', `steps[${step}] changed the title or chrome. Verify the target before continuing.`,
    { retryable: false, detail: { step, effect, incidentalChange: true } })
  // A state verb goes by the state it read back. The one it is for passes under either form, moved or not: a
  // scroll_to always asks the app, so an element that was in view answers no_effect and visible. The other one did
  // not do what the step was for, whatever moved: that is a miss under either form.
  if (state?.reached) return undefined
  const other = state?.reached === false
  if (!other) {
    // Nothing needed doing, and the helper read the state to know it: that is not a miss.
    if (saidAlready(result)) return undefined
    if (effect === 'changed' || (effect !== 'no_effect' && required !== 'changed')) return undefined
  }
  const r = result as { methodUsed?: unknown; backendUsed?: unknown; blockedBy?: unknown }
  const how = typeof r.methodUsed === 'string' ? r.methodUsed : typeof r.backendUsed === 'string' ? r.backendUsed : undefined
  const message = other
    ? `steps[${step}] ran ${state.verb} and read back ${state.field}: ${state.got}. It did not reach the state it is for: look before sending it again.`
    : effect === 'no_effect'
    ? `steps[${step}] was delivered${how ? ` by ${how}` : ''} and changed nothing visible. Check the target before retrying with ${typeof r.backendUsed === 'string' ? 'strategy' : 'method'} foreground. Set requireEffect false for an already selected target.`
    : `steps[${step}] was delivered${how ? ` by ${how}` : ''} and nothing shows whether it changed anything, which requireEffect "changed" does not accept; look to check, or use requireEffect true to let it pass`
  // A state verb that read back the other state was sent and seen not to do it: not the same call again.
  return new ScreenRefusal('no_effect', message, { retryable: !other, detail: { step, effect, required: required === true ? 'not_no_effect' : 'changed', ...(other ? { [state.field]: state.got } : {}), ...(how ? { methodUsed: how } : {}), ...(r.blockedBy ? { blockedBy: r.blockedBy } : {}) } })
}
const windowOf = (args: Args): number => {
  const w = typeof args.window === 'string' && /^-?\d+$/.test(args.window) ? Number(args.window) : args.window
  if (typeof w !== 'number' || !Number.isInteger(w)) throw bad('window must be a window number')
  return w
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
/** `120,40` as a point. */
const xy = (value: string): { x: number; y: number } | undefined => {
  const m = /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/.exec(value)
  return m ? { x: Number(m[1]), y: Number(m[2]) } : undefined
}
/** `<shot id>:x,y` as a shot point. */
const shotXy = (value: string): { shot: string; x: number; y: number } | undefined => {
  const at = value.lastIndexOf(':'), p = at > 0 ? xy(value.slice(at + 1)) : undefined
  return p ? { shot: value.slice(0, at), ...p } : undefined
}
const pointOf = (value: unknown, what: string): { x: number; y: number } => {
  const p = typeof value === 'string' ? xy(value) : isObject(value) && finite(value.x) && finite(value.y) ? { x: value.x, y: value.y } : undefined
  if (!p) throw bad(`${what}: a point is {x, y} or "x,y"`)
  return p
}

// The keys an object takes in each place one is read. The schemas say them in prose: listing them there too would
// cost every client the bytes on every connection.
const POINT_AIM = ['ref', 'point', 'shot', 'x', 'y', 'shotPoint']
const ACT_TARGET = [...POINT_AIM, 'exactName', 'role']
/** The keys of each way to aim an act, in the order actTargetOf reads them: the first a target has is its aim. */
const ACT_AIMS = [['exactName', 'role'], ['ref'], ['point'], ['shotPoint'], ['shot', 'x', 'y'], ['x', 'y']]
const INTENT_TARGET = ['ref', 'role', 'name', 'text', 'selector', 'point', 'shotPoint', 'description', 'shot', 'x', 'y']
const REGION = ['x', 'y', 'width', 'height', 'w', 'h']
const NO_PROGRESS = Object.keys(VLA_CONTROLS.noProgress.properties)

/**
 * Refuses a key a target does not take, in it and in the point or shot point it holds. A suggestion is made only
 * where taking it gives a target: beside an aim, only that aim's own keys. An intent's name is not offered for an
 * exact name: it also matches a label that only holds the words.
 */
function targetKeys(value: unknown, what: string, accepted: readonly string[]): void {
  if (!isObject(value)) return
  const aim = accepted === INTENT_TARGET ? undefined : ACT_AIMS.find(keys => accepted.includes(keys[0]!) && value[keys[0]!] !== undefined)
  refuseUnknownKeys(what, value, accepted, accepted === ACT_TARGET && !aim ? { name: 'exactName' } : {}, aim ?? accepted)
  if (isObject(value.point)) refuseUnknownKeys(`${what}.point`, value.point, ['x', 'y'])
  if (isObject(value.shotPoint)) refuseUnknownKeys(`${what}.shotPoint`, value.shotPoint, ['shot', 'x', 'y'])
}

/**
 * A desktop_act target in either spelling, as the session takes it: `{ref}`, `{point: {x, y}}` or `{shot, x, y}`.
 * Strings are `ref:e12` (or a bare ref), `point:120,40` (or a bare `120,40`) and `shot:<id>:x,y`.
 */
export function actTargetOf(value: unknown, what = 'target'): Record<string, unknown> {
  const wrong = (): ScreenRefusal => bad(`${what} is {ref}, {point: {x, y}} or {shot, x, y}, or a string: "ref:e12", "point:120,40", "shot:<id>:x,y"`)
  targetKeys(value, what, what === 'target' ? ACT_TARGET : POINT_AIM)
  if (what === 'target' && (typeof value === 'string' && value.startsWith('name:') || isObject(value) && 'exactName' in value)) {
    const named = typeof value === 'string' ? { exactName: value.slice(5).trim() } : value
    if (typeof named.exactName !== 'string' || !named.exactName.trim() || Object.keys(named).some(k => k !== 'exactName' && k !== 'role')) throw wrong()
    return named
  }
  if (typeof value === 'string') {
    const text = value.trim()
    if (text.startsWith('point:')) return { point: pointOf(text.slice(6), what) }
    if (text.startsWith('shot:')) { const s = shotXy(text.slice(5)); if (!s) throw bad(`${what}: a shot point is "shot:<id>:x,y"`); return s }
    const bare = xy(text)
    if (bare) return { point: bare }
    const ref = text.replace(/^ref:/, '')
    if (!ref || /\s/.test(ref)) throw wrong()
    return { ref }
  }
  if (!isObject(value)) throw wrong()
  if (typeof value.ref === 'string' && value.ref) return { ref: value.ref }
  if (value.point !== undefined) return { point: pointOf(value.point, what) }
  const nested = isObject(value.shotPoint) ? value.shotPoint : value
  if (typeof nested.shot === 'string') { if (!finite(nested.x) || !finite(nested.y)) throw bad(`${what}: a shot point is {shot, x, y}`); return { shot: nested.shot, x: nested.x, y: nested.y } }
  if (finite(value.x) && finite(value.y)) return { point: { x: value.x, y: value.y } }
  throw wrong()
}

/**
 * A desktop_intent target in either spelling. A string is a name unless it starts with `ref:`, `point:`, `shot:`,
 * `selector:`, `text:`, `name:`, `role:` or `description:`. An object is a target spec; `{shot, x, y}` and `{x, y}`
 * are taken as the shot point and the point they plainly are.
 */
export function intentTargetOf(value: unknown, what = 'target'): unknown {
  if (typeof value === 'string') {
    const m = /^(ref|point|shot|selector|text|name|role|description):(.*)$/s.exec(value)
    if (!m) return value
    if (m[1] === 'point') return { point: pointOf(m[2], what) }
    if (m[1] === 'shot') { const s = shotXy(m[2]!); if (!s) throw bad(`${what}: a shot point is "shot:<id>:x,y"`); return { shotPoint: s } }
    return { [m[1]!]: m[2] }
  }
  if (!isObject(value)) throw bad(`${what} is a name, or an object with any of ref, role, name, text, selector, point, shotPoint, description`)
  targetKeys(value, what, INTENT_TARGET)
  const { shot, x, y, ...rest } = value
  const out: Record<string, unknown> = typeof shot === 'string' ? { ...rest, shotPoint: { shot, x, y } } : finite(x) && finite(y) && rest.point === undefined ? { ...rest, point: { x, y } } : { ...value }
  if (out.point !== undefined) out.point = pointOf(out.point, what)
  if (out.shotPoint !== undefined) {
    const s = out.shotPoint
    if (typeof s === 'string') { const parsed = shotXy(s.replace(/^shot:/, '')); if (!parsed) throw bad(`${what}: a shot point is "shot:<id>:x,y"`); out.shotPoint = parsed }
    else if (!isObject(s) || typeof s.shot !== 'string' || !finite(s.x) || !finite(s.y)) throw bad(`${what}: a shot point is {shot, x, y}`)
  }
  return out
}

/**
 * A menu path written as one string, `File>Export>PNG`, as its names. `›` separates like `>`, as menus are often
 * written. A name left empty stays in, so `File>Print>` is refused as a path with a nameless item and is not taken
 * for `File>Print`. The CLI and the tool table both split here.
 */
export const menuPathOf = (value: string): string[] => value.split(/[>›]/).map(name => name.trim())

/** A crop in either spelling, `{x, y, width, height}` (or `w`, `h`) or `"x,y,w,h"`, in window points. */
export function cropOf(value: unknown, name: 'crop' | 'roi' = 'crop'): { x: number; y: number; width: number; height: number } {
  const wrong = (): ScreenRefusal => bad(`${name} is {x, y, width, height} or "x,y,w,h" in window points, with a width and height above zero`)
  let n: unknown[]
  if (typeof value === 'string') { n = value.split(','); if (n.length !== 4 || n.some(v => !String(v).trim())) throw wrong(); n = n.map(Number) }
  else if (isObject(value)) { refuseUnknownKeys(name, value, REGION); n = [value.x, value.y, value.width ?? value.w, value.height ?? value.h] }
  else throw wrong()
  const [x, y, width, height] = n
  if (!finite(x) || !finite(y) || !finite(width) || !finite(height) || x < 0 || y < 0 || width <= 0 || height <= 0) throw wrong()
  return { x, y, width, height }
}

export function vlaControls({ roi, trace, noProgress }: Args): VlaControls {
  if (trace !== undefined && typeof trace !== 'boolean') throw bad('trace must be a boolean')
  if (noProgress !== undefined) {
    if (!isObject(noProgress)) throw bad('noProgress takes windowMs and minCalls')
    refuseUnknownKeys('noProgress', noProgress, NO_PROGRESS)
    const { windowMs, minCalls } = noProgress
    if (windowMs !== undefined && (!finite(windowMs) || windowMs <= 0)) throw bad('noProgress.windowMs must be positive')
    if (minCalls !== undefined && (!finite(minCalls) || !Number.isSafeInteger(minCalls) || minCalls < 2)) throw bad('noProgress.minCalls must be an integer of at least 2')
  }
  return {
    ...(roi !== undefined ? { roi: cropOf(roi, 'roi') } : {}),
    ...(trace !== undefined ? { trace } : {}),
    ...(noProgress !== undefined ? { noProgress } : {}),
  }
}

const pick = (args: Args, keys: readonly string[]): Args => Object.fromEntries(keys.filter(k => args[k] !== undefined && args[k] !== null).map(k => [k, args[k]]))

const aims = (keys: readonly string[]): Record<string, string> => Object.fromEntries(keys.map(key => [key, 'target']))
/** What spelling cannot tell about a key a tool does not take: the other tool's word for what to do, or an aim given beside target instead of in it. */
const MEANT: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  desktop_act: { ...aims(ACT_TARGET), verb: 'act', from: 'target' },
  desktop_intent: { ...aims(INTENT_TARGET), act: 'verb' },
}

/**
 * Refuses a key the tool's schema does not list, before anything is asked of the desktop. A key that is dropped
 * instead does something else than was asked: a filter lost lists every window, an aim lost types into whatever
 * has the focus.
 */
function strictArgs(tool: string, args: unknown, at = ''): void {
  const schema = TOOLS.find(t => t.name === tool)?.inputSchema
  if (!schema) return
  if (!isObject(args)) throw bad(`${at}${tool} takes its arguments as an object`)
  const accepted = Object.keys(schema.properties)
  if (at) {
    // In a batch, what is the step's is said to be: the tool's list of keys would not tell where it goes.
    const own = ['requireEffect', 'expectChanged'].filter(key => key in args)
    if (own.length) throw new ScreenRefusal('bad_request', `${at}${own.join(', ')} ${own.length > 1 ? 'go' : 'goes'} on the step, beside tool and args, not in args`, { detail: { unknown: own, suggestions: {} } })
    if ('waitMs' in args && !accepted.includes('waitMs')) throw new ScreenRefusal('bad_request', `${at}waitMs is the wait for window "$new", or for a desktop_ax match: this step has neither`, { detail: { unknown: ['waitMs'], suggestions: {} } })
  }
  refuseUnknownKeys(at + tool, args, accepted, MEANT[tool])
}

/**
 * The keys of the targets and regions inside a tool's arguments, for a batch to settle before step one. Each tool
 * refuses the same keys again where it reads them. The names mean the same on every tool that takes them, and
 * strictArgs has refused them on one that does not.
 */
function nestedKeys(tool: string, args: Args, at = ''): void {
  const act = tool === 'desktop_act'
  for (const key of ['target', 'from', 'to', 'container']) targetKeys(args[key], at + key, !act ? INTENT_TARGET : key === 'target' ? ACT_TARGET : POINT_AIM)
  if (act && Array.isArray(args.path)) args.path.forEach((p, i) => targetKeys(p, `${at}path[${i}]`, POINT_AIM))
  for (const key of ['crop', 'roi']) if (isObject(args[key])) refuseUnknownKeys(at + key, args[key], REGION)
  if (isObject(args.noProgress)) refuseUnknownKeys(`${at}noProgress`, args.noProgress, NO_PROGRESS)
}

/** Runs one tool. Throws a ScreenRefusal for anything refused; desktop_intent reports refusals in its result. */
export async function callTool(runtime: Runtime, name: string, args: Args = {}, cancelled?: AbortSignal): Promise<unknown> {
  const { session, registry } = runtime
  const caller = runtime.caller
  strictArgs(name, args)
  if (isMutation(name) && args.expect !== undefined) validateExpectation(args.expect)
  switch (name) {
    case 'desktop_intent': {
      args = intentArgs(args)
      if (!INTENT_VERBS.includes(args.verb as Intent['verb'])) throw bad(`verb is one of ${INTENT_VERBS.join(', ')}`)
      if (args.strategy !== undefined && !STRATEGIES.includes(args.strategy as never)) throw bad(`strategy is one of ${STRATEGIES.join(', ')}`)
      const picked = pick(args, ['expect', 'verb', 'target', 'from', 'to', 'text', 'path', 'targetText', 'container', 'strategy', 'hint', 'button', 'count', 'submit', 'direction', 'maxSteps', 'step', 'timeoutMs'])
      for (const key of ['target', 'from', 'to', 'container']) if (picked[key] !== undefined) picked[key] = intentTargetOf(picked[key], key)
      if (picked.verb === 'menu' && typeof picked.path === 'string') picked.path = menuPathOf(picked.path)
      const intent = { ...picked, window: windowOf(args), ...vlaControls(args) } as unknown as Intent
      return session.intent(caller, intent)
    }
    case 'desktop_clipboard': return session.clipboard(caller, args as ClipboardRequest)
    case 'desktop_window': return session.windowFrame(caller, { ...args, window: windowOf(args) })
    case 'desktop_windows': return session.listing(caller, { ...(typeof args.app === 'string' ? { app: args.app } : {}), onScreenOnly: args.onScreenOnly === true })
    case 'desktop_look': {
      if (args.edge !== undefined && args.edge !== null && (!finite(args.edge) || args.edge < 1)) throw bad('edge is the longest side of the image in pixels')
      const crop = args.crop !== undefined && args.crop !== null ? cropOf(args.crop) : undefined
      return session.look(caller, { window: windowOf(args), ...pick(args, ['out', 'edge', 'quality', 'annotate']), ...(crop ? { crop } : {}) })
    }
    case 'desktop_ax': args = axArgs(args); return session.ax(caller, { window: windowOf(args), ...pick(args, ['query', 'role', 'exactName', 'ref', 'menubar', 'skeleton', 'fresh', 'waitMs', 'maxBytes']) })
    case 'desktop_act': {
      if (!ACT_KINDS.includes(args.act as never)) throw bad(`act is one of ${ACT_KINDS.join(', ')}`)
      const picked = pick(args, ['expect', 'generation', 'act', 'target', 'to', 'path', 'method', 'button', 'count', 'mods', 'text', 'keys', 'name', 'dx', 'dy', 'unit', 'confirm', 'sensitive'])
      for (const key of ['target', 'to']) if (picked[key] !== undefined) picked[key] = actTargetOf(picked[key], key)
      if (picked.path !== undefined) {
        if (!Array.isArray(picked.path)) throw bad('path is a list of targets')
        picked.path = picked.path.map((p, i) => actTargetOf(p, `path[${i}]`))
      }
      const request = { ...picked, window: windowOf(args) } as unknown as SessionActRequest
      return session.act(caller, request)
    }
    case 'desktop_vla': {
      const results = await session.vla(caller, { window: windowOf(args), ...vlaControls(args), ...pick(args, ['instruction', 'instructions', 'endRule', 'timeoutMs', 'foreground', 'warmup']) })
      return { results, ...vlaFocus(results) }
    }
    case 'desktop_open': {
      if (typeof args.app !== 'string' || !args.app.trim()) throw bad('app is an app name such as "Numbers"')
      return session.open(caller, { app: args.app, ...(args.activate === true ? { activate: true } : {}), ...(typeof args.timeoutMs === 'number' ? { timeoutMs: args.timeoutMs } : {}) })
    }
    case 'desktop_quit': {
      if (typeof args.app !== 'string' || !args.app.trim()) throw bad('app is an app name such as "TextEdit"')
      return session.quit(caller, { app: args.app, ...(typeof args.timeoutMs === 'number' ? { timeoutMs: args.timeoutMs } : {}) })
    }
    // What a batch has used it rests on until it ends, so none of it is swept as idle under a later step.
    case 'desktop_batch': return session.during(() => runBatch(runtime, args, cancelled), cancelled)
    case 'desktop_cdp': {
      if (typeof args.method !== 'string') throw bad('method is a DevTools method name such as Page.navigate')
      const window = windowOf(args)
      const result = await session.cdp(caller, { window, method: args.method, ...(args.params && typeof args.params === 'object' ? { params: args.params as Args } : {}) })
      // A call that raised a JavaScript dialog has no reply to give: the dialog is what came of it.
      const dialog = registry.cdpFor(window)?.dialog
      return { ...(result !== undefined ? { result } : {}), ...(dialog ? { dialog } : {}) }
    }
    case 'desktop_lease': {
      const action = args.action ?? 'list'
      if (action === 'list') return { leases: session.leases.all().map(l => ({ key: l.key, caller: l.caller.id, since: l.since, lastInput: l.lastInput })) }
      const key = args.window === 'foreground' ? 'foreground' as const : windowOf(args)
      if (action === 'hold') { const lease = await session.hold(caller, key); return { held: true, key: lease.key, lease: lease.id } }
      if (action === 'release') {
        const focusRestored = await session.release(caller, key)
        return { released: true, key, ...(focusRestored !== undefined ? { focusRestored } : {}) }
      }
      throw bad('action is list, hold or release')
    }
    case 'desktop_health': {
      const health = await session.health({ force: args.force === true })
      return { ...health, vla: registry.vla?.status() ?? { configured: false, queued: 0, endpoints: [] }, ...(runtime.warnings.length ? { warnings: runtime.warnings } : {}) }
    }
    case 'desktop_policy': {
      const who: Caller = { ...caller, ...(typeof args.caller === 'string' ? { id: args.caller, name: args.caller } : {}), ...(typeof args.trustTier === 'string' ? { trustTier: args.trustTier } : {}) }
      const action = args.action ?? 'show'
      if (action === 'profiles') return { profiles: session.policy.profiles() }
      if (action === 'check') {
        if (!ACTION_CLASSES.includes(args.actionClass as ActionClass)) throw bad(`actionClass is one of ${ACTION_CLASSES.join(', ')}`)
        // Decided as the act would be: the session makes any act on one of the system's own prompts act.sensitive.
        const actionClass = session.actionClassFor(args.actionClass as ActionClass, typeof args.bundle === 'string' ? args.bundle : undefined)
        return session.policy.evaluate({ caller: who, actionClass, ...(typeof args.bundle === 'string' ? { bundle: args.bundle } : {}), ...(typeof args.userActive === 'boolean' ? { userActive: args.userActive } : {}) })
      }
      if (action !== 'show') throw bad('action is show, profiles or check')
      const binding = session.policy.profileFor(who)
      return { caller: who.id, profile: binding.profile, source: binding.source, systemChrome: session.systemChrome, bundles: session.policy.bundleRules(), ...(runtime.policyPath ? { file: runtime.policyPath } : {}), ...(runtime.warnings.length ? { warnings: runtime.warnings } : {}) }
    }
    default: throw bad(`unknown tool ${name}`)
  }
}

// JSON-RPC

export interface JsonRpcMessage { jsonrpc?: string; id?: string | number | null; method?: string; params?: any }
export interface JsonRpcResponse { jsonrpc: '2.0'; id: string | number | null; result?: unknown; error?: { code: number; message: string; data?: unknown } }

const rpcError = (id: JsonRpcMessage['id'], code: number, message: string): JsonRpcResponse => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } })

/** What a call comes to once its client has cancelled it. */
const CANCELLED = Symbol('cancelled')

export class McpServer {
  private runtime: Runtime
  initialized = false
  /** The tools/call requests still running, by request id, each with what cancels it. */
  private running = new Map<string | number, AbortController>()
  constructor(runtime: Runtime) { this.runtime = runtime }

  /**
   * Runs one call so that `notifications/cancelled` can end it, and so that the server's tick ends no lease it is
   * still using. Cancelled while it runs, this call ends and no other of the client: its waits return, the helper
   * ends input it has in flight, and it sends no more. Whatever it then returns or throws, the answer is CANCELLED.
   */
  private async cancellable(id: JsonRpcMessage['id'], run: (cancelled: AbortSignal) => Promise<unknown>): Promise<unknown> {
    const cancel = new AbortController()
    const tracked = typeof id === 'string' || typeof id === 'number'
    if (tracked) this.running.set(id, cancel)
    try {
      const result = await this.runtime.session.during(() => run(cancel.signal), cancel.signal)
      return cancel.signal.aborted ? CANCELLED : result
    } catch (error) {
      if (cancel.signal.aborted) return CANCELLED
      throw error
    } finally {
      if (tracked && this.running.get(id) === cancel) this.running.delete(id)
    }
  }

  /** One message in, one response out; nothing for a notification. */
  async handle(message: unknown): Promise<JsonRpcResponse | undefined> {
    if (!message || typeof message !== 'object' || Array.isArray(message)) return rpcError(null, -32600, 'a request must be an object')
    const { id, method, params } = message as JsonRpcMessage
    if ((message as JsonRpcMessage).jsonrpc !== '2.0' || typeof method !== 'string') return rpcError(id, -32600, 'not a JSON-RPC 2.0 request')
    const notification = id === undefined
    const reply = (result: unknown): JsonRpcResponse | undefined => notification ? undefined : { jsonrpc: '2.0', id: id ?? null, result }
    switch (method) {
      case 'initialize': {
        const asked = params?.protocolVersion
        // A client that names itself is the caller, unless the host already said who it is.
        const client = params?.clientInfo?.name
        if (typeof client === 'string' && client && !process.env.CLARA_SCREEN_CALLER && this.runtime.caller.id.startsWith('cli-')) this.runtime.caller = { id: `mcp-${client}-${process.pid}`, name: client }
        return reply({
          protocolVersion: MCP_PROTOCOL_VERSIONS.includes(asked) ? asked : MCP_PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'clara-screen', version: VERSION },
          instructions: 'See and drive desktop windows. Start with desktop_windows (desktop_open starts an app that is not running, desktop_quit stops one), then desktop_ax or desktop_look. ' + MENUBAR + ' Prefer desktop_intent, which picks a backend and falls back on its own; use desktop_act, desktop_vla and desktop_cdp when you need a specific route. Send a run of steps you have already planned as one desktop_batch. A result with a blocker needs a person: stop and say so.',
        })
      }
      case 'notifications/initialized': this.initialized = true; return undefined
      case 'notifications/cancelled': {
        // The client gave up on a call that is still running, as when a person stops the turn.
        const requestId = params?.requestId
        if (typeof requestId === 'string' || typeof requestId === 'number') this.running.get(requestId)?.abort()
        return undefined
      }
      case 'ping': return reply({})
      case 'tools/list': return reply({ tools: TOOLS })
      case 'tools/call': {
        const name = params?.name
        if (typeof name !== 'string' || !TOOLS.some(t => t.name === name)) return notification ? undefined : rpcError(id, -32602, `unknown tool ${String(name)}`)
        const args: Args = params?.arguments ?? {}
        try {
          const result = await this.cancellable(id, cancelled => callTool(this.runtime, name, args, cancelled))
          // Per MCP a cancelled request gets no reply.
          if (result === CANCELLED) return undefined
          const content: unknown[] = [{ type: 'text', text: JSON.stringify(result) }]
          if (name === 'desktop_look' && args.image !== false) {
            try { content.push({ type: 'image', data: (await readFile((result as { path: string }).path)).toString('base64'), mimeType: 'image/jpeg' }) } catch { /* the path is still in the text */ }
          }
          return reply({ content, structuredContent: result, isError: toolFailed(name, result) })
        } catch (error) {
          const body = error instanceof ScreenRefusal ? { error: error.toJSON() } : { error: { code: 'failed', message: error instanceof Error ? error.message : String(error) } }
          return reply({ content: [{ type: 'text', text: JSON.stringify(body) }], structuredContent: body, isError: true })
        }
      }
      default:
        if (notification) return undefined
        return rpcError(id, -32601, `method ${method} is not supported`)
    }
  }

  /** A line of input as the line to write back, if any. Batches are answered as batches. */
  async handleLine(line: string): Promise<string | undefined> {
    let parsed: unknown
    try { parsed = JSON.parse(line) } catch { return JSON.stringify(rpcError(null, -32700, 'not JSON')) }
    if (Array.isArray(parsed)) {
      if (!parsed.length) return JSON.stringify(rpcError(null, -32600, 'an empty batch'))
      const replies = (await Promise.all(parsed.map(m => this.handle(m)))).filter(r => r !== undefined)
      return replies.length ? JSON.stringify(replies) : undefined
    }
    const response = await this.handle(parsed)
    return response ? JSON.stringify(response) : undefined
  }
}

/**
 * What a single command prints when it leaves a page waiting on a JavaScript dialog. The command's connection ends
 * with it, only that connection could have answered, and closing dismisses what is left open (CdpBackend.close). So
 * the output names the dialogs that went that way: a later command will not find them.
 */
export function dismissedOnExit({ registry }: Runtime, result: unknown): unknown {
  const left = registry.cdpWindows().flatMap(window => { const dialog = registry.cdpFor(window)?.dialog; return dialog ? [{ window, ...dialog }] : [] })
  return left.length && result && typeof result === 'object' && !Array.isArray(result) ? { ...result, dismissedOnExit: left } : result
}

export async function closeRuntime({ session, registry }: Runtime): Promise<void> {
  try { await session.close() } finally {
    for (const window of registry.cdpWindows()) registry.detachCdp(window)
    registry.helper?.port.close?.()
  }
}

function writeLine(output: NodeJS.WritableStream, text: string): Promise<void> {
  // The callback covers both buffered writes and writes accepted without backpressure.
  return new Promise((resolve, reject) => output.write(text + '\n', error => error ? reject(error) : resolve()))
}

/**
 * Serves until stdin closes. Requests run concurrently; each answer is written whole on its own line. A tick sweeps
 * the session, so that the idle and total limits of leases apply and old shots are dropped.
 */
export async function serveStdio(runtime: Runtime, input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stdout,
                                 options: { sweepMs?: number } = {}): Promise<void> {
  const server = new McpServer(runtime)
  const tick = setInterval(() => { try { runtime.session.sweep() } catch { /* the next tick sweeps again */ } }, options.sweepMs ?? 1_000)
  tick.unref()
  const lines = createInterface({ input, crlfDelay: Infinity })
  const running = new Set<Promise<void>>()
  let writes = Promise.resolve()
  let failure: Error | undefined
  const fail = (error: Error) => { failure ??= error; lines.close() }
  output.on('error', fail)
  try {
    await new Promise<void>(resolve => {
      lines.once('close', resolve)
      lines.on('line', line => {
        if (!line.trim() || failure) return
        const job = server.handleLine(line).then(out => {
          if (out) writes = writes.then(() => failure ? undefined : writeLine(output, out)).catch(fail)
        }, error => { process.stderr.write(`clara-screen-mcp: ${error instanceof Error ? error.message : String(error)}\n`) })
          .finally(() => running.delete(job))
        running.add(job)
      })
    })
    await Promise.all(running)
    await writes
    if (failure) throw failure
  } finally {
    clearInterval(tick)
    output.off('error', fail)
    await closeRuntime(runtime)
  }
}

/** `--name value` and `--name=value` flags for the server's own command line. */
export function runtimeOptionsFromArgv(argv: readonly string[]): RuntimeOptions {
  const options: RuntimeOptions = {}
  const vla: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (!arg.startsWith('--')) continue
    const eq = arg.indexOf('=')
    const name = eq > 0 ? arg.slice(2, eq) : arg.slice(2)
    const value = eq > 0 ? arg.slice(eq + 1) : argv[i + 1]
    if (value === undefined) continue
    const used = (): void => { if (eq < 0) i++ }
    switch (name) {
      case 'text': used(); break // A literal value may itself look like a runtime option.
      case 'socket': options.socket = value; used(); break
      case 'vla-url': vla.push(...list(value)); used(); break
      case 'cdp-url': options.cdpUrl = value; used(); break
      case 'cdp-window': options.cdpWindow = Number(value); used(); break
      case 'policy': options.policyPath = value; used(); break
      case 'profile': options.profile = value; used(); break
      case 'caller': options.caller = value; used(); break
      case 'surface': options.surface = value as SurfaceTarget; used(); break
      case 'audit': options.auditPath = value; used(); break
      case 'shots-file': options.shotsPath = value; used(); break
      default: break
    }
  }
  if (vla.length) options.vlaUrls = vla
  return options
}

if (import.meta.main) {
  process.title = 'clara-screen-mcp'
  createRuntime(runtimeOptionsFromArgv(process.argv.slice(2))).then(runtime => serveStdio(runtime)).catch(error => {
    process.stderr.write(`clara-screen-mcp: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  })
}
