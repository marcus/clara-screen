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
import { isDeepStrictEqual } from 'node:util'
import {
  ACTION_CLASSES, ACT_KINDS, AUTO_ROUTES, CapabilityRegistry, CdpBackend, DesktopSession, INTENT_VERBS, OffHelperPort, PolicyEngine, STRATEGIES, ScreenRefusal,
  SocketHelperPort, VlaBackend, parsePolicyConfig, refuseUnknownKeys,
} from '../../core/src/index.ts'
import { InitialFocusRefusal, validateExpectation, waitBudget } from '../../core/src/router/session.ts'
import { vlaFocus } from '../../core/src/router/router.ts'
import type { Verification } from '../../core/src/router/session.ts'
import type { ActionClass, AppLauncher, AuditSink, BlockerInfo, Caller, ClipboardRequest, HelperPort, Intent, PolicyConfig, SessionActRequest, SurfaceTarget, VlaControls } from '../../core/src/index.ts'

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
  /** `false` sends each tools/call result as its text block alone (CLARA_SCREEN_STRUCTURED_CONTENT=off). */
  structuredContent?: boolean
}

/** Where shots are kept between CLI invocations unless told otherwise. */
export const defaultShotsPath = (): string => join(homedir(), 'Library/Caches/clara-screen/shots.json')

export interface Runtime { session: DesktopSession; registry: CapabilityRegistry; caller: Caller; warnings: string[]; policyPath?: string; structuredContent?: boolean }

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
  const copies = options.structuredContent === undefined ? env('CLARA_SCREEN_STRUCTURED_CONTENT') : undefined
  if (copies !== undefined && copies !== 'on' && copies !== 'off') warnings.push(`structured content: CLARA_SCREEN_STRUCTURED_CONTENT is ${JSON.stringify(copies)}, not on or off, and was not used`)
  const structuredContent = options.structuredContent ?? copies !== 'off'
  return { session, registry, caller: { id, name: id }, warnings, ...(policyPath ? { policyPath } : {}), ...(structuredContent ? {} : { structuredContent }) }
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
    requireEffect: { description: 'true: fail this step as no_effect when its act changed nothing. "changed": fail it unless the act is known to have changed something. expectChanged: true is the same as true.', anyOf: REQUIRE_EFFECT },
    expectChanged: { description: 'Alias for requireEffect.', anyOf: REQUIRE_EFFECT },
  },
}

// Each schema lists every key its tool takes and is closed: callTool refuses what the schema does not list, so the
// table is the only list there is and the two cannot drift.
export const TOOLS: readonly ToolDef[] = [
  {
    name: 'desktop_intent',
    description: `Do something to a window and let the engine pick how. Verbs: click, drag, set_field, menu, scroll_until. Routes tried in order: ${Object.entries(AUTO_ROUTES).map(([v, r]) => `${v}: ${r.join(' > ')}`).join('; ')}. Returns ok, backendUsed, triedBackends, skipped, blocker and error; blocker is set whenever a prompt only a person can clear is up, even when ok. Once said in full, an ok result repeats only its kind, and desktop_health has the rest. A bad_request or a person refusing the foreground (user_denied) ends the intent at once. Only the pointer model uses roi and trace. Pin strategy to vla to require it. An unreachable model then fails as vla_unavailable.`,
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['window'],
      properties: {
        ...VLA_CONTROLS, expect: EXPECT, verb: { type: 'string', enum: [...INTENT_VERBS], description: 'Required unless intent is supplied.' },
        intent: { type: 'string', enum: [...INTENT_VERBS], description: 'Alias for verb.' }, window: WINDOW, target: TARGET, from: TARGET, to: TARGET,
        text: { type: 'string', description: 'set_field: the text to put in the field.' },
        path: { anyOf: [{ type: 'array', items: { type: 'string' } }, { type: 'string' }], description: 'Menu items from the menu bar down, as ["File","Export","PNG"] or "File>Export>PNG".' },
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
  { name: 'desktop_windows', description: 'List windows: number, app, bundle, title, frame. Start here. ' + STATUS_ITEMS + ' app keeps only windows whose app name, bundle id or Open/Save panel owner contains it (case-insensitive).', inputSchema: { type: 'object', additionalProperties: false, properties: { app: { type: 'string', description: 'Only windows of this app: a case-insensitive part of its name or bundle id.' }, onScreenOnly: { type: 'boolean', description: 'Skip minimized and off-screen windows for a faster list.' }, lines: { type: 'boolean', description: 'A line per window instead of an object, in about a third of the bytes. No bundle id or pid.' }, systemChrome: { type: 'boolean', description: 'false leaves out what sits above app windows: the menu bar, the Dock, status items, open menus.' } } } },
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
    description: 'Read a window as text with element refs. ' + MENUBAR + ' If sheetInParentWindow is present, read that window for the sheet controls. Add waitMs to poll fresh reads for a query, role or exactName match. A timeout fails the step. CDP pages support query for waits.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['window'], properties: { window: WINDOW, query: { type: 'string' }, role: { type: 'string' }, exactName: { type: 'string' }, exact_name: { type: 'string' }, wait_ms: WAIT, max_bytes: { type: 'integer' }, ref: { type: 'string' }, menubar: { type: 'boolean', description: MENUBAR }, skeleton: { type: 'boolean' }, fresh: { type: 'boolean' }, waitMs: { type: 'integer', minimum: 0, maximum: 30000, description: 'Polling budget in ms. A read already in progress may finish later.' }, maxBytes: { type: 'integer' } } },
  },
  {
    name: 'desktop_act',
    description: 'One low-level act. An auto command shortcut reports matchedMenu or refuses a disabled menu item with needs_foreground. Native drag needs method foreground. For cells, one untargeted type with tabs and newlines sends real Tab and Return keys on macOS. method: auto, ax, event (background, window-targeted), foreground (real pointer; the foreground is taken for the act and given back, and a person who says no is user_denied), cdp (the attached page). Targets are objects or strings such as "point:120,40". The result says how it was delivered (methodUsed) and, apart from that, what it did: effect is changed, no_effect (delivered, nothing moved) or unknown (nothing to watch, as on a canvas), and focusRestored says whether the window in front before is in front again. targetAlreadyFront flags a background action on an app already in front during user activity. A refusal names a blocker on the desktop in error.detail.blocker.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['act', 'window'],
      properties: {
        expect: EXPECT, act: { type: 'string', enum: [...ACT_KINDS] }, window: WINDOW, target: { ...POINT_TARGET, description: POINT_TARGET.description + ' Also "name:Go Back" or {exactName, role?} for a unique fresh AX match.' }, to: POINT_TARGET, path: { type: 'array', items: POINT_TARGET },
        method: { type: 'string', enum: ['auto', 'ax', 'event', 'foreground', 'cdp'] }, button: { type: 'string', enum: ['left', 'right'] }, count: { type: 'integer' },
        mods: { type: 'array', items: { type: 'string' } }, text: { type: 'string' }, keys: { type: 'array', items: { type: 'string' } }, name: { type: 'string' },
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
    inputSchema: { type: 'object', additionalProperties: false, required: ['app'], properties: { app: { type: 'string', description: 'The app\'s name, such as "Numbers", or the path of its bundle.' }, activate: { type: 'boolean' }, timeoutMs: { type: 'integer', description: 'How long to wait for a window (default 8000).' } } },
  },
  {
    name: 'desktop_quit',
    description: 'Ask an app to quit, by name, and wait for it to stop and its windows to go. The app is asked, never killed: one that stops to ask about unsaved changes is still there at the deadline, and the reply has quit: false, timedOut and the windows it shows (the sheet or Save panel to answer). An app that was not running is quit: true at once. running is whether its process is still there. An app that policy hides or makes look-only is refused.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['app'], properties: { app: { type: 'string', description: 'The app\'s name, such as "TextEdit", or the path of its bundle.' }, timeoutMs: { type: 'integer', description: 'How long to wait for it to go (default 3000).' } } },
  },
  {
    name: 'desktop_batch',
    description: 'Run planned steps in order on one connection. Use window "$new" or "$opened" in args after an act or intent for a unique new same-owner window, with optional waitMs. A step can carry expect or args.expect. Batch expect checks the last act or intent. Holds the foreground across steps that request it. For inline rename or popovers that dismiss when focus returns, use one batch with holdForeground true. tookFocus reports the initial focus change, focusHeld marks foreground steps under that hold, and focusRestored reports handback. A null means the helper did not report it. A click or press followed by untargeted keys or type in that window stops on no_effect by default. requireEffect false opts out, true rejects no_effect and incidental title or chrome changes, "changed" also rejects unknown. continueOnError runs later steps even after failures. ok means delivery and any requested checks succeeded. Check unverified step indexes and use desktop_ax or desktop_look to verify. A step with an unknown tool, or a key its tool does not take, refuses the batch before step one: nothing runs.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['steps'],
      properties: {
        steps: { type: 'array', minItems: 1, items: STEP },
        holdForeground: { type: 'boolean', description: 'Focus the first native target before step one and hold through reads and input. Keys and type on that target default to foreground. Hand back once at the end unless already held.' },
        expect: EXPECT, compact: { type: 'boolean', description: 'Omit raw helper data from successful acts.' }, continueOnError: { type: 'boolean' },
      },
    },
  },
  {
    name: 'desktop_cdp',
    description: 'Send any Chrome DevTools Protocol method to the page attached to a window.',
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
  /** Delivered acts and intents with no observed change, including unknown effects. */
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
const isOpened = (window: unknown) => window === '$new' || window === '$opened'

function intentArgs(input: Args, prefix = ''): Args {
  if (input.intent === undefined) return input
  if (input.verb !== undefined && input.verb !== input.intent) throw bad(prefix + 'conflicting verb and intent')
  return { ...input, verb: input.intent }
}

/**
 * Tool calls in order on one runtime. The session keeps the caller's window lease from one step to the next, so the
 * helper sees one continuous holder. A step fails by throwing a refusal or by a result its own tool counts as failed.
 */
async function runBatch(runtime: Runtime, args: Args): Promise<BatchResult> {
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
  for (const call of calls.toReversed()) {
    if (call.tool !== 'desktop_act' && call.tool !== 'desktop_intent') continue
    const window = isOpened(call.args.window) ? '$new' : Number(call.args.window)
    const action = call.tool === 'desktop_act' ? call.args.act : call.args.verb
    if (keyboardNext.has(window) && (action === 'click' || action === 'press') && !call.args.expect) call.requireEffect ??= true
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
        if (entry.ok && isMutation(call.tool)) {
          const verified = isObject(result) && isObject(result.verification) && result.verification.outcome === 'verified'
          const intercepted = call.tool === 'desktop_act' && isObject(result) && result.blockedBy
          const missed = intercepted
            ? new ScreenRefusal('no_effect', `steps[${i}] went to another window. Check blockedBy before continuing.`, { detail: { step: i, blockedBy: intercepted } })
            : call.requireEffect ? effectMissed(i, result, call.requireEffect) : undefined
          if (missed) entry = { ...entry, ok: false, error: missed.toJSON() }
          else if (!verified && effectOf(result) !== 'changed') unverified.push(i)
          if (entry.ok && args.compact === true && call.tool === 'desktop_act' && isObject(result)) {
            const { raw, ...receipt } = result
            entry.result = saidOnce(receipt)
          }
        }
      } catch (error) {
        entry = { tool: call.tool, ok: false, ms: Date.now() - t0, error: error instanceof ScreenRefusal ? error.toJSON() : { code: 'failed', message: error instanceof Error ? error.message : String(error) } }
      }
      if (!entry.ok) entry = await blockerOnFailedStep(runtime, entry, call.args.window)
      if (!entry.ok && anchors.has(i)) resolveOpened = undefined
      results.push(entry)
      if (!entry.ok) { failedAt ??= i; if (args.continueOnError !== true) break }
    }
  }, restored => { focusRestored = restored }, focusWindow).catch(error => {
    if (!(error instanceof InitialFocusRefusal)) throw error
    tookFocus = error.tookFocus
    focusError = error.toJSON()
  })
  // A batch that could not take the focus it was to hold ran no step: its own error says what is in the way.
  if (focusError && !namesBlocker(focusError)) focusError = naming(focusError, await lookForBlocker(runtime, focusWindow))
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
function effectMissed(step: number, result: unknown, required: true | 'changed'): ScreenRefusal | undefined {
  const effect = effectOf(result) ?? 'unknown'
  const incidental = isObject(result) && (result.incidentalChange || (isObject(result.detail) && result.detail.incidentalChange))
  if (incidental) return new ScreenRefusal('no_effect', `steps[${step}] changed the title or chrome. Verify the target before continuing.`,
    { retryable: false, detail: { step, effect, incidentalChange: true } })
  if (effect === 'changed' || (effect !== 'no_effect' && required !== 'changed')) return undefined
  const r = result as { methodUsed?: unknown; backendUsed?: unknown; blockedBy?: unknown }
  const how = typeof r.methodUsed === 'string' ? r.methodUsed : typeof r.backendUsed === 'string' ? r.backendUsed : undefined
  const message = effect === 'no_effect'
    ? `steps[${step}] was delivered${how ? ` by ${how}` : ''} and changed nothing visible. Check the target before retrying with method foreground. Set requireEffect false for an already selected target.`
    : `steps[${step}] was delivered${how ? ` by ${how}` : ''} and nothing shows whether it changed anything, which requireEffect "changed" does not accept; look to check, or use requireEffect true to let it pass`
  return new ScreenRefusal('no_effect', message, { retryable: true, detail: { step, effect, required: required === true ? 'not_no_effect' : 'changed', ...(how ? { methodUsed: how } : {}), ...(r.blockedBy ? { blockedBy: r.blockedBy } : {}) } })
}

/**
 * The blocker each caller was last told of in full, by what tells one from another, and when. A session may serve
 * several callers (a host that embeds the tool table), and what one of them has read the others have not. An entry
 * goes when its caller is told that there is none, and all of them go with the session. Nothing else drops one: a
 * caller that leaves while a blocker is up leaves a short string and a time behind.
 */
const BLOCKER_TOLD = new WeakMap<DesktopSession, Map<string, { key: string; at: number }>>()
/**
 * How long a telling lasts. A prompt can stay up for hours, and by then the reader may not be the one who was told.
 * Counted on a clock that only runs forward: the time of day can be set back, which would make a telling last longer.
 */
const BLOCKER_TOLD_MS = 5 * 60_000
/** What finds the blockers desktop_health reports too: the lock screen and the prompts among the windows, not a page's wall. */
const HEALTH_SEES: readonly string[] = ['helper.hello', 'window_list', 'refusal']
/** What a shortened result left out, for a batch that fails its step after all. */
const BLOCKER_LEFT_OUT = new WeakMap<object, BlockerInfo>()

const blockerKey = (blocker: BlockerInfo): string => JSON.stringify([blocker.kind, blocker.surface, blocker.bundle, blocker.app, blocker.window, blocker.title])

/** A caller is being told of this blocker in full, or that there is none, which forgets the last one. */
function tellBlocker({ session, caller }: Runtime, blocker: BlockerInfo | undefined): void {
  const told = BLOCKER_TOLD.get(session) ?? new Map<string, { key: string; at: number }>()
  if (blocker) BLOCKER_TOLD.set(session, told.set(caller.id, { key: blockerKey(blocker), at: performance.now() }))
  else told.delete(caller.id)
}

/**
 * An intent result as a caller reads it. A prompt only a person can clear is named on every intent result while it
 * is up, and a result that succeeded repeated all of it: some 260 bytes on each step of a batch. Once a caller has
 * been told, a result that succeeded keeps its `kind` alone, so the signal to stop is still on every result and
 * desktop_health has the rest. All of it is said again on a failed result, when another blocker takes its place or it
 * comes back, after five minutes, and every time for one that desktop_health cannot see.
 */
function blockerOnce<T extends { ok: boolean; blocker?: BlockerInfo }>(runtime: Runtime, result: T): T | Omit<T, 'blocker'> & { blocker: { kind: BlockerInfo['kind'] } } {
  const { blocker } = result, last = BLOCKER_TOLD.get(runtime.session)?.get(runtime.caller.id)
  const told = blocker && last?.key === blockerKey(blocker) && performance.now() - last.at < BLOCKER_TOLD_MS && HEALTH_SEES.includes(blocker.detectedBy)
  if (!blocker || !told || !result.ok) { tellBlocker(runtime, blocker); return result }
  const brief = { ...result, blocker: { kind: blocker.kind } }
  BLOCKER_LEFT_OUT.set(brief, blocker)
  return brief
}

type Failure = NonNullable<BatchStepResult['error']>
const namesBlocker = (error: unknown): boolean => isObject(error) && isObject(error.detail) && isObject(error.detail.blocker)
/** An error with a blocker in its detail, where a refused act has it. */
const naming = (error: Failure, blocker: BlockerInfo | undefined): Failure => blocker ? { ...error, detail: { ...error.detail, blocker } } : error

/**
 * What is in the way right now, for a failure that does not say. The caller is being told all of it, or that there is
 * none. The look is at the window the failed call named, read as that call read it (a number, or its digits as a
 * string), since a page's wall is found only through its window. A call that named none is looked at on the desktop.
 */
async function lookForBlocker(runtime: Runtime, window: unknown): Promise<BlockerInfo | undefined> {
  let blocker: BlockerInfo | undefined
  let where: number | undefined
  try { where = windowOf({ window }) } catch { /* no window, or none that can be read: the desktop */ }
  try { blocker = await runtime.session.blocker(where) } catch { /* nothing to add */ }
  tellBlocker(runtime, blocker)
  return blocker
}

/**
 * A failed step says all of a blocker that is up, whatever its tool and whatever was said before: the step may have
 * failed because of it, and a failed batch must not leave it to an earlier step that said its kind alone. Three
 * kinds of step have been looked at by their own call and are not looked at again: an intent, whose result holds
 * all of it once what a shortened one left out is put back, an act that answers `ok: false` or was refused mid-act,
 * whose error names it, and a pointer model call with a run that did not finish. Any other failure is looked at
 * here: a read that was refused, a step the batch failed for lack of effect, and a result of any other tool that
 * says it failed and names none, so that a tool cannot fail a batch and leave what is in the way unsaid. The
 * blocker goes in the step's error detail, where a refused act has it, or beside a result that has no error.
 */
async function blockerOnFailedStep(runtime: Runtime, entry: BatchStepResult, window: unknown): Promise<BatchStepResult> {
  const result = isObject(entry.result) ? entry.result : undefined
  const whole = result && BLOCKER_LEFT_OUT.get(result)
  if (whole) { result.blocker = whole; tellBlocker(runtime, whole) }
  if (isObject(result?.blocker) || namesBlocker(result?.error) || namesBlocker(entry.error)) return entry
  if (result && (entry.tool === 'desktop_intent' || ((entry.tool === 'desktop_act' || entry.tool === 'desktop_vla') && toolFailed(entry.tool, result)))) return entry
  const blocker = await lookForBlocker(runtime, entry.window ?? window)
  if (!blocker) return entry
  return entry.error ? { ...entry, error: naming(entry.error, blocker) } : result ? { ...entry, result: { ...result, blocker } } : entry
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

/** A window as the list has it. The helper adds who holds its lease. */
type Listed = Awaited<ReturnType<DesktopSession['windows']>>[number] & { heldBy?: string }

/**
 * A window list as text, a line a window: `4800 Ferry Desk "Timetable" @40,38 1440×900 front`. A line has what a
 * window is picked by (its number, app, title and frame, and whether it is in front, minimized, off screen or system
 * chrome) in about a third of the bytes of the object. The frame is written as a tree line writes one. A display is
 * named only when the list spans several. The bundle id and pid are left to the objects, except that a window whose
 * owner has no name is called by its bundle id.
 */
function windowLines(windows: readonly Listed[]): string[] {
  const displays = new Set(windows.map(w => w.display).filter(Boolean))
  return windows.map(w => [
    w.window, w.app || w.bundle || '?', JSON.stringify(w.title ?? ''), `@${w.frame.x},${w.frame.y}`, `${w.frame.width}×${w.frame.height}`,
    ...(w.front ? ['front'] : []), ...(w.minimized ? ['minimized'] : []), ...(w.onScreen === false ? ['offscreen'] : []), ...(w.systemChrome ? ['system'] : []),
    ...(displays.size > 1 && w.display ? [`display ${w.display}`] : []),
    ...(w.panelFor ? [`panel for ${JSON.stringify(w.panelFor)}`] : []), ...(w.heldBy ? [`held by ${JSON.stringify(w.heldBy)}`] : []),
  ].join(' '))
}

/** Runs one tool. Throws a ScreenRefusal for anything refused; desktop_intent reports refusals in its result. */
export async function callTool(runtime: Runtime, name: string, args: Args = {}): Promise<unknown> {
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
      if (picked.verb === 'menu' && typeof picked.path === 'string') picked.path = picked.path.split('>').map(part => part.trim())
      const intent = { ...picked, window: windowOf(args), ...vlaControls(args) } as unknown as Intent
      return blockerOnce(runtime, await session.intent(caller, intent))
    }
    case 'desktop_clipboard': return session.clipboard(caller, args as ClipboardRequest)
    case 'desktop_window': return session.windowFrame(caller, { ...args, window: windowOf(args) })
    case 'desktop_windows': {
      const listed = await session.windows(caller, { ...(typeof args.app === 'string' ? { app: args.app } : {}), onScreenOnly: args.onScreenOnly === true })
      const windows = args.systemChrome === false ? listed.filter(w => w.systemChrome !== true) : listed
      return args.lines === true ? { lines: windowLines(windows) } : { windows }
    }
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
      return actReceipt(await session.act(caller, request))
    }
    case 'desktop_vla': {
      const results = await session.vla(caller, { window: windowOf(args), ...vlaControls(args), ...pick(args, ['instruction', 'instructions', 'endRule', 'timeoutMs', 'foreground', 'warmup']) })
      // A run that did not finish is a failed result, and like any other it says what a person must clear.
      const blocker = results.some(run => run.ok === false) ? await lookForBlocker(runtime, args.window) : undefined
      return { results, ...vlaFocus(results), ...(blocker ? { blocker } : {}) }
    }
    case 'desktop_open': {
      if (typeof args.app !== 'string' || !args.app.trim()) throw bad('app is an app name such as "Numbers"')
      return session.open(caller, { app: args.app, ...(args.activate === true ? { activate: true } : {}), ...(typeof args.timeoutMs === 'number' ? { timeoutMs: args.timeoutMs } : {}) })
    }
    case 'desktop_quit': {
      if (typeof args.app !== 'string' || !args.app.trim()) throw bad('app is an app name such as "TextEdit"')
      return session.quit(caller, { app: args.app, ...(typeof args.timeoutMs === 'number' ? { timeoutMs: args.timeoutMs } : {}) })
    }
    case 'desktop_batch': return runBatch(runtime, args)
    case 'desktop_cdp': {
      if (typeof args.method !== 'string') throw bad('method is a DevTools method name such as Page.navigate')
      return { result: await session.cdp(caller, { window: windowOf(args), method: args.method, ...(args.params && typeof args.params === 'object' ? { params: args.params as Args } : {}) }) }
    }
    case 'desktop_lease': {
      const action = args.action ?? 'list'
      if (action === 'list') return { leases: session.leases.all().map(l => ({ key: l.key, caller: l.caller.id, since: l.since, lastInput: l.lastInput })) }
      const key = args.window === 'foreground' ? 'foreground' as const : windowOf(args)
      if (action === 'hold') { const lease = await session.lease(caller, key); return { held: true, key: lease.key, lease: lease.id } }
      if (action === 'release') {
        const focusRestored = await session.release(caller, key)
        return { released: true, key, ...(focusRestored !== undefined ? { focusRestored } : {}) }
      }
      throw bad('action is list, hold or release')
    }
    case 'desktop_health': {
      const health = await session.health({ force: args.force === true })
      tellBlocker(runtime, health.blocker)
      return { ...health, vla: registry.vla?.status() ?? { configured: false, queued: 0, endpoints: [] }, ...(runtime.warnings.length ? { warnings: runtime.warnings } : {}) }
    }
    case 'desktop_policy': {
      const who: Caller = { ...caller, ...(typeof args.caller === 'string' ? { id: args.caller, name: args.caller } : {}), ...(typeof args.trustTier === 'string' ? { trustTier: args.trustTier } : {}) }
      const action = args.action ?? 'show'
      if (action === 'profiles') return { profiles: session.policy.profiles() }
      if (action === 'check') {
        if (!ACTION_CLASSES.includes(args.actionClass as ActionClass)) throw bad(`actionClass is one of ${ACTION_CLASSES.join(', ')}`)
        return session.policy.evaluate({ caller: who, actionClass: args.actionClass as ActionClass, ...(typeof args.bundle === 'string' ? { bundle: args.bundle } : {}), ...(typeof args.userActive === 'boolean' ? { userActive: args.userActive } : {}) })
      }
      if (action !== 'show') throw bad('action is show, profiles or check')
      const binding = session.policy.profileFor(who)
      return { caller: who.id, profile: binding.profile, source: binding.source, systemChrome: session.systemChrome, bundles: session.policy.bundleRules(), ...(runtime.policyPath ? { file: runtime.policyPath } : {}), ...(runtime.warnings.length ? { warnings: runtime.warnings } : {}) }
    }
    default: throw bad(`unknown tool ${name}`)
  }
}

// Results

const camel = (key: string): string => key.replace(/_([a-z0-9])/g, (_, letter: string) => letter.toUpperCase())

/**
 * An act result as a caller reads it. `raw` is the helper's reply as it came, and nearly all of it is said again by
 * a field beside it. A key stays in `raw` unless the field of its name in camelCase holds the same value, so one a
 * newer helper adds, or one a field says differently, still arrives. The request id and `ok: true` are the socket's
 * and say nothing of the act. With nothing left there is no `raw`.
 */
function actReceipt<T extends { raw: Record<string, unknown> }>(result: T): Omit<T, 'raw'> & { raw?: Record<string, unknown> } {
  const { raw, ...named } = result
  const said: Record<string, unknown> = named
  const left = Object.entries(raw).filter(([key, value]) => key !== 'id' && !(key === 'ok' && value === true) && !isDeepStrictEqual(said[camel(key)], value))
  return left.length ? { ...named, raw: Object.fromEntries(left) } : named
}

/**
 * A compact step with what the helper says twice said once. The element a click by point was pressed on comes as
 * `picked`, a line of its role and label, and as `acted`, which holds both: `picked` goes when it is that line. The
 * menu item one key combination was pressed through comes as `menuItem` and as `matchedMenu`: `menuItem` goes when
 * they are the same. Anything else either of them says stays.
 */
function saidOnce(receipt: Record<string, unknown>): Record<string, unknown> {
  const { acted, picked, menuItem, matchedMenu } = receipt
  if (typeof picked === 'string' && isObject(acted) && typeof acted.role === 'string' && typeof acted.label === 'string' && isLineOf(picked, acted.role, acted.label)) delete receipt.picked
  if (menuItem !== undefined && menuItem === matchedMenu) delete receipt.menuItem
  return receipt
}

/** Whether a line is the one the helper writes for an element: its role, then its label on one line in plain quotes, cut at forty characters. */
function isLineOf(line: string, role: string, label: string): boolean {
  const whole = `${role} "${label.replace(/\r\n|[\n\r\v\f\u0085\u2028\u2029]/g, ' ').replaceAll('"', "'")}"`
  // A label that was cut ends in an ellipsis where the rest would be. A window button with no label of its own has only its role.
  const kept = line.slice(0, -2)
  return line === role || line === whole || (line.endsWith('…"') && whole.startsWith(kept) && [...kept].length >= [...role].length + 2 + 40)
}

// JSON-RPC

export interface JsonRpcMessage { jsonrpc?: string; id?: string | number | null; method?: string; params?: any }
export interface JsonRpcResponse { jsonrpc: '2.0'; id: string | number | null; result?: unknown; error?: { code: number; message: string; data?: unknown } }

const rpcError = (id: JsonRpcMessage['id'], code: number, message: string): JsonRpcResponse => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } })

export class McpServer {
  private runtime: Runtime
  initialized = false
  constructor(runtime: Runtime) { this.runtime = runtime }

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
      case 'ping': return reply({})
      case 'tools/list': return reply({ tools: TOOLS })
      case 'tools/call': {
        const name = params?.name
        if (typeof name !== 'string' || !TOOLS.some(t => t.name === name)) return notification ? undefined : rpcError(id, -32602, `unknown tool ${String(name)}`)
        const args: Args = params?.arguments ?? {}
        // The result goes twice, as the text block the protocol asks for beside structuredContent. Most clients hand
        // their model one of the two. One that hands it both can be served the text alone, which every client reads.
        const structured = (body: unknown): { structuredContent?: unknown } => this.runtime.structuredContent === false ? {} : { structuredContent: body }
        try {
          const result = await callTool(this.runtime, name, args)
          const content: unknown[] = [{ type: 'text', text: JSON.stringify(result) }]
          if (name === 'desktop_look' && args.image !== false) {
            try { content.push({ type: 'image', data: (await readFile((result as { path: string }).path)).toString('base64'), mimeType: 'image/jpeg' }) } catch { /* the path is still in the text */ }
          }
          return reply({ content, ...structured(result), isError: toolFailed(name, result) })
        } catch (error) {
          const body = error instanceof ScreenRefusal ? { error: error.toJSON() } : { error: { code: 'failed', message: error instanceof Error ? error.message : String(error) } }
          return reply({ content: [{ type: 'text', text: JSON.stringify(body) }], ...structured(body), isError: true })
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

/** Serves until stdin closes. Requests run concurrently; each answer is written whole on its own line. */
export async function serveStdio(runtime: Runtime, input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stdout): Promise<void> {
  const server = new McpServer(runtime)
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
    output.off('error', fail)
    await closeRuntime(runtime)
  }
}

/** A command line that cannot be read. The exit status is 2. */
export class OptionError extends Error {}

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
    // An option with no value after it is left out, except the one whose absence would go unsaid.
    if (value === undefined) { if (name === 'structured-content') throw new OptionError('--structured-content needs a value'); continue }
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
      case 'structured-content':
        // Any other word would be read as on, and a mistyped off would go on sending both copies unsaid.
        if (value !== 'on' && value !== 'off') throw new OptionError('--structured-content expects on or off')
        options.structuredContent = value === 'on'; used(); break
      default: break
    }
  }
  if (vla.length) options.vlaUrls = vla
  return options
}

if (import.meta.main) {
  process.title = 'clara-screen-mcp'
  Promise.resolve().then(() => createRuntime(runtimeOptionsFromArgv(process.argv.slice(2)))).then(runtime => serveStdio(runtime)).catch(error => {
    process.stderr.write(`clara-screen-mcp: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = error instanceof OptionError ? 2 : 1
  })
}
