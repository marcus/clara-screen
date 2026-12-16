#!/usr/bin/env node
/**
 * clara-screen as a stdio MCP server: JSON-RPC 2.0, one message per line, no SDK. The same tool table backs the
 * CLI (`clara-screen call <tool>` and its named commands), so neither surface can do something the other cannot.
 *
 * Porcelain: desktop_intent, desktop_open, desktop_quit, desktop_batch. Plumbing: desktop_windows, desktop_window, desktop_look, desktop_read_text,
 * desktop_ax, desktop_clipboard, desktop_act, desktop_vla, desktop_cdp, desktop_lease, desktop_health, desktop_policy.
 */
import { appendFileSync, lstatSync, readFileSync, statSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { homedir, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { isDeepStrictEqual } from 'node:util'
import {
  ACTION_CLASSES, ACT_KINDS, AUTO_ROUTES, CapabilityRegistry, CdpBackend, DecisionBackend, DesktopSession, INTENT_VERBS, OffHelperPort, PolicyEngine, STRATEGIES, SURFACE_TARGETS, ScreenRefusal,
  SocketHelperPort, VlaBackend, callerColour, countingSent, hexColour, listedAs, parsePolicyConfig, refuseUnknownKeys, strayKeys,
} from '../../core/src/index.ts'
import { DIALOG_KINDS, InitialFocusRefusal, PAGE_GENERATION_ERROR, PAGE_SETTLE_ERROR, WINDOW_ACTIONS, borrowRefused, validateExpectation, waitBudget, waitsOnPage } from '../../core/src/router/session.ts'
import { modifierFlags, parseKeys } from '../../core/src/capabilities/cdp-keys.ts'
import { chooses, optionText } from '../../core/src/router/target-facts.ts'
import { MAX_BOUND_TEXT_BYTES, bindingForm, planBindings, refOfRead, standIn, unbound, unreadValue, valueOfRead, windowOfListing, windowOfOpen } from '../../core/src/router/bindings.ts'
import type { BindingUse } from '../../core/src/router/bindings.ts'
import { ELSEWHERE, HINTED_VERBS, vlaFocus } from '../../core/src/router/router.ts'
import type { ExitDialog, ExitDialogs, Verification, WindowAction, WindowsWait } from '../../core/src/router/session.ts'
import type { ActKind, ActionClass, AddressProbe, AfterShot, AppLauncher, AuditSink, BatchGuardCheck, BatchGuardOptions, BlockerInfo, Caller, Changed, ClipboardRequest, DecisionDialect, DecisionEndpointConfig, DecisionLocality, DecisionQuestion, HelperPort, Intent, IntentVerb, PolicyConfig, SessionActRequest, SurfaceTarget, VlaControls } from '../../core/src/index.ts'

export const VERSION = '0.8.1'
/**
 * The revisions of the protocol the server speaks, the latest first. A client that asks for one of them is answered
 * with it, and one that asks for any other with the first. Beyond 2025-06-18, 2025-11-25 asks this of a server that
 * offers tools over stdio and no tasks: tool names of letters, digits, `_`, `-` and `.`; input schemas that read as
 * JSON Schema 2020-12, the default where a schema names no dialect; a bad argument answered as a failed tool result
 * and not as a protocol error; and a call that asks to run as a task run as any other call.
 */
export const MCP_PROTOCOL_VERSIONS: readonly string[] = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']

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
  /**
   * The caller's cursor colour, as hex (`#2f6fd0`, CLARA_SCREEN_COLOUR or CLARA_SCREEN_COLOR). Default: one of
   * CALLER_COLOURS, fixed by the caller id, so two agents on one screen are told apart without being told to.
   */
  colour?: string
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
  /** How long a window that has just opened is watched before desktop_open or "$new" answers with it (see SessionOptions.openSettleMs). */
  openSettleMs?: number
  /** How many browser windows of its own a caller may have open at once (CLARA_SCREEN_OWN_WINDOWS, 1 to 64; see SessionOptions.ownWindows). Default 3. */
  ownWindows?: number
  /** For tests: what the address check of desktop_open with a url asks of this machine, instead of its interfaces and its resolver. */
  addressProbe?: AddressProbe
  /** `false` sends each tools/call result as its text block alone (CLARA_SCREEN_STRUCTURED_CONTENT=off). */
  structuredContent?: boolean
  /** `true` takes a picture after every act and every intent, whatever a call says (CLARA_SCREEN_AFTER_SHOT=on). See SessionOptions.afterShot. */
  afterShot?: boolean
  /** `true` asks every act, intent and batch that does not say for what changed (CLARA_SCREEN_CHANGED=on). See Runtime.changed. */
  changed?: boolean
  /** Optional decision model endpoint (CLARA_SCREEN_DECISION_URL). */
  decision?: Partial<DecisionEndpointConfig>
  /** Optional local decision model endpoint for localOnly calls (CLARA_SCREEN_DECISION_LOCAL_URL). */
  decisionLocal?: Partial<DecisionEndpointConfig>
  /** Optional bundle ids restricted to local decision endpoints (CLARA_SCREEN_DECISION_LOCAL_BUNDLES). */
  decisionLocalBundles?: string[]
  /** For tests: an injected DecisionBackend instance. */
  decisionBackend?: DecisionBackend
}

/** Where shots are kept between CLI invocations unless told otherwise. */
export const defaultShotsPath = (): string => join(homedir(), 'Library/Caches/clara-screen/shots.json')

export interface Runtime {
  session: DesktopSession; registry: CapabilityRegistry; caller: Caller; warnings: string[]; policyPath?: string
  /** The cursor colour that was asked for, when one was: a caller that changes its id then keeps it. */
  colour?: string
  structuredContent?: boolean
  /**
   * What a `desktop_act`, a `desktop_intent` and a `desktop_batch` get that do not say `changed` themselves: `true`
   * asks for the block, as if each had (`--changed on`). It is the host's choice for its callers and no more: a call
   * that says `changed: false` gets none, since the block is for the caller and costs it a read. A step of a batch
   * gets one only where its own args ask, because the batch says once, at its end, what changed. It is held here,
   * with the tools, and not in the session: a session that added it to every act would add it to the acts it makes
   * for itself.
   */
  changed?: boolean
}

/**
 * The id that createRuntime made up for a session's caller, where nobody named the caller: no `--caller`, no
 * CLARA_SCREEN_CALLER, no caller from the host. Only a caller that still has that id takes the name its client
 * gives itself at `initialize`, and it takes one name. A name that was given is the one a policy file binds: it
 * stays, whatever it is.
 * The mark goes with the first tool call as well (callTool). A lease and a person's stop are kept by the caller's
 * id. Renamed after a call, a client left its lease with a caller that no call speaks for any more, and went on
 * sending under its new id after the person had stopped the old one. A client that introduces itself first, as
 * the protocol has it, is renamed before it calls anything.
 * This is no field of the runtime. A runtime is a plain object, copied for a rehearsal and put together by hand,
 * and the mark is true of one thing only, the session that createRuntime made.
 */
const MADE_UP_ID = new WeakMap<DesktopSession, string>()

const env = (name: string): string | undefined => process.env[name] || undefined
const list = (value: string | undefined): string[] => (value ?? '').split(',').map(s => s.trim()).filter(Boolean)

/** What the system called an error of its own, as a code (`ENOENT`), where it is one. */
const errno = (error: unknown): string | undefined => typeof (error as { code?: unknown } | null)?.code === 'string' ? (error as { code: string }).code : undefined
/** Whether a name is a link, asked without following it. */
const isLink = (path: string): boolean => { try { return lstatSync(path).isSymbolicLink() } catch { return false } }

/**
 * The refusal for a policy file that cannot be read: `file` is the policy file as it was looked up or named, `at`
 * is the name on its way that the error is about (the file itself, or a folder above it), and `error` is what the
 * system said, or its code. One sentence names the file and says why in words. It names paths as they were looked
 * up and nothing a link leads to: no link is read here. `unnamed` is for the default place, which nobody named: the
 * sentence then ends with whose it is to settle. Whoever ran the command reads it, and that may be an agent. Told
 * how to run by another file, an agent could name one of its own, which holds none of the user's rules.
 */
function unreadablePolicy(file: string, at: string, error: unknown, unnamed = false): ScreenRefusal {
  const code = typeof error === 'string' ? error : errno(error)
  const what = at === file ? 'it' : at
  const why = code === 'ENOENT' ? (isLink(at) ? `${what} is a link to something that is not there` : at === file ? 'there is no such file' : `${at} is not there`)
    : code === 'ELOOP' ? `${what} is a link that leads in a circle`
    : code === 'EACCES' || code === 'EPERM' ? (at === file ? 'permission denied' : `${at} cannot be searched (permission denied)`)
    : code === 'EISDIR' ? 'it is a folder'
    : code === 'ENOTDIR' ? (at === file ? 'a name on its way is not a folder' : `${at} is not a folder`)
    : `the system refused it${code ? ` (${code})` : ''}`
  return new ScreenRefusal('bad_config', `the policy file ${file} cannot be read: ${why}${unnamed ? ". That is the user's to settle: tell them, and name no other file in its place" : ''}`, {
    detail: { reason: 'policy_unreadable', file, ...(code ? { cause: code } : {}) },
  })
}

/** Where the policy file is looked for in the home folder when none is named. */
const DEFAULT_PLACE = '.config/clara-screen/policy.json'

/**
 * What stands at the default place, asked once its file could not be read: the file's own name, or nothing where
 * there is none. There is none only where a name on the way is not there: the home folder, `.config` in it,
 * `clara-screen` in that, or the file itself, each asked without following it, and where the home is no folder
 * at all, since nothing can stand under that. Whatever else is there has to lead on. A link to nothing or in a
 * circle, a folder that cannot be searched or is no folder: something stands where the policy is kept and cannot
 * be read, which is not the same as no policy. Read as none, the session ran under the default profile with
 * nothing hidden and said nothing. So that stops the session (unreadablePolicy), as a file that is there and
 * cannot be read does. Where every name is there and leads on, it is the file itself that could not be read, and
 * whoever read it says why.
 */
function defaultPolicyFile(home: string): string | undefined {
  const file = join(home, DEFAULT_PLACE)
  // The names are those of the file's own path, so what is asked about is what was read: the home folder as the
  // path has it, `.config`, `clara-screen`, the file.
  const folder = dirname(file), config = dirname(folder)
  for (const at of [dirname(config), config, folder, file]) {
    try { lstatSync(at) } catch (error) {
      if (errno(error) === 'ENOENT') return undefined
      // The name could not be asked about: the folder it is in cannot be searched.
      throw unreadablePolicy(file, dirname(at), error, true)
    }
    if (at === file) break
    let leadsOn: boolean
    try { leadsOn = statSync(at).isDirectory() } catch (error) { throw unreadablePolicy(file, at, error, true) }
    // A home that is no folder is no home: a file, a link to one, a device. No rules can stand under it, so none
    // are left out, and `HOME=/dev/null` is how a process is given no home.
    if (!leadsOn && at === dirname(config)) return undefined
    if (!leadsOn) throw unreadablePolicy(file, at, 'ENOTDIR', true)
  }
  return file
}

/**
 * The policy file a session runs by, and its text: the file that was named, by an option or the environment, and
 * with none named the one at the default place. Nothing where none was named and none is there. A file that is
 * named is the policy whatever stands at the default place, which is then not looked at. One that cannot be read
 * stops the session: its rules are not left out. `home` is for a test, which asks about a home of its own making.
 *
 * The file is read first, and the default place is asked about only where that failed. So a file that can be read
 * is the policy whatever the system says, or will not say, of a folder above it, as it was when the place was
 * asked only whether it exists.
 */
export function policyFile(named?: string, home: string = homedir()): { path: string; text: string } | undefined {
  const path = named ?? join(home, DEFAULT_PLACE)
  if (!path) return undefined
  try { return { path, text: readFileSync(path, 'utf8') } } catch (error) {
    if (named === undefined && !defaultPolicyFile(home)) return undefined
    throw unreadablePolicy(path, path, error, named === undefined)
  }
}

export async function createRuntime(options: RuntimeOptions = {}): Promise<Runtime> {
  const warnings: string[] = []
  const socket = options.socket ?? env('CLARA_SCREEN_SOCKET')
  const helper: HelperPort = options.helper ?? (socket === 'off' ? new OffHelperPort() : new SocketHelperPort(socket ? { path: socket } : {}))
  const cdpUrl = options.cdpUrl ?? env('CLARA_SCREEN_CDP_URL')
  const surface = options.surface ?? (socket === 'off' && cdpUrl ? 'headless-cdp' : 'local-macos')
  const vlaUrls = options.vlaUrls?.length ? options.vlaUrls : list(env('CLARA_SCREEN_VLA_URLS'))
  const decisionUrl = options.decision?.url ?? env('CLARA_SCREEN_DECISION_URL')
  const rawDialect = options.decision?.dialect ?? env('CLARA_SCREEN_DECISION_DIALECT')
  let decisionDialect: DecisionDialect | undefined
  if (rawDialect !== undefined) {
    if (rawDialect === 'systemone' || rawDialect === 'google') decisionDialect = rawDialect
    else warnings.push(`decision: CLARA_SCREEN_DECISION_DIALECT expects systemone or google, got ${JSON.stringify(rawDialect)}; inferring from URL`)
  }
  const rawLocality = options.decision?.locality ?? env('CLARA_SCREEN_DECISION_LOCALITY')
  let decisionLocality: DecisionLocality | undefined
  if (rawLocality !== undefined) {
    if (rawLocality === 'local' || rawLocality === 'hosted') decisionLocality = rawLocality
    else warnings.push(`decision: CLARA_SCREEN_DECISION_LOCALITY expects local or hosted, got ${JSON.stringify(rawLocality)}; assuming hosted`)
  }
  if (!decisionUrl && options.decision && Object.keys(options.decision).length > 0) {
    warnings.push('decision: decision options were passed without --decision-url or CLARA_SCREEN_DECISION_URL; ignoring')
  }
  const decisionEndpoint: DecisionEndpointConfig | undefined = decisionUrl ? {
    ...options.decision,
    url: decisionUrl,
    ...(decisionDialect ? { dialect: decisionDialect } : {}),
    ...(decisionLocality ? { locality: decisionLocality } : {}),
    ...((options.decision?.model ?? env('CLARA_SCREEN_DECISION_MODEL')) ? { model: options.decision?.model ?? env('CLARA_SCREEN_DECISION_MODEL') } : {}),
    ...((options.decision?.apiKeyEnv ?? env('CLARA_SCREEN_DECISION_KEY_ENV')) ? { apiKeyEnv: options.decision?.apiKeyEnv ?? env('CLARA_SCREEN_DECISION_KEY_ENV') } : {}),
    ...(options.decision?.supportsImages !== undefined ? { supportsImages: options.decision.supportsImages } : env('CLARA_SCREEN_DECISION_TEXT_ONLY') === '1' ? { supportsImages: false } : {}),
  } : undefined
  const decisionLocalUrl = options.decisionLocal?.url ?? env('CLARA_SCREEN_DECISION_LOCAL_URL')
  if (!decisionLocalUrl && options.decisionLocal && Object.keys(options.decisionLocal).length > 0) {
    warnings.push('decision: local decision options were passed without --decision-local-url or CLARA_SCREEN_DECISION_LOCAL_URL; ignoring')
  }
  const decisionLocalEndpoint: DecisionEndpointConfig | undefined = decisionLocalUrl ? {
    ...options.decisionLocal,
    url: decisionLocalUrl,
    locality: 'local',
    ...((options.decisionLocal?.model ?? env('CLARA_SCREEN_DECISION_LOCAL_MODEL')) ? { model: options.decisionLocal?.model ?? env('CLARA_SCREEN_DECISION_LOCAL_MODEL') } : {}),
    ...((options.decisionLocal?.apiKeyEnv ?? env('CLARA_SCREEN_DECISION_LOCAL_KEY_ENV')) ? { apiKeyEnv: options.decisionLocal?.apiKeyEnv ?? env('CLARA_SCREEN_DECISION_LOCAL_KEY_ENV') } : {}),
  } : undefined
  const decision = options.decisionBackend ?? new DecisionBackend({
    ...(decisionEndpoint ? { endpoint: decisionEndpoint } : {}),
    ...(decisionLocalEndpoint ? { localEndpoint: decisionLocalEndpoint } : {}),
    surface,
  })
  const registry = new CapabilityRegistry({ surface, helper, vla: new VlaBackend({ endpoints: vlaUrls, surface }), decision })

  if (cdpUrl) {
    try {
      const page = /^wss?:/.test(cdpUrl) ? new CdpBackend({ wsUrl: cdpUrl, surface }) : await CdpBackend.discover(cdpUrl, { surface })
      registry.attachCdp(page, options.cdpWindow !== undefined ? { window: options.cdpWindow } : {})
    } catch (error) { warnings.push(`cdp: ${error instanceof Error ? error.message : String(error)}`) }
  }

  // A file that was named is the policy. With none named, the default place is looked at, and there is no policy
  // only where nothing stands there (policyFile).
  const policy = policyFile(options.policyPath ?? env('CLARA_SCREEN_POLICY'))
  const policyPath = policy?.path
  let config: PolicyConfig = {}
  if (policy) {
    const parsed = parsePolicyConfig(policy.text)
    config = parsed.config
    warnings.push(...parsed.warnings.map(w => `policy: ${w}`))
  }
  if (options.profile) config = { ...config, defaultProfile: options.profile }

  const auditPath = options.auditPath ?? env('CLARA_SCREEN_AUDIT')
  const audit: AuditSink | undefined = auditPath ? { record: entry => appendFileSync(auditPath, JSON.stringify(entry) + '\n') } : undefined
  const named = options.caller ?? env('CLARA_SCREEN_CALLER')
  const id = named ?? `cli-${userInfo().username}`
  const asked = options.colour ?? env('CLARA_SCREEN_COLOUR') ?? env('CLARA_SCREEN_COLOR')
  const colour = hexColour(asked)
  // The helper draws a colour it cannot read in pink and says nothing, so say it here and keep the caller's own.
  if (asked !== undefined && !colour) warnings.push(`colour: ${String(asked).slice(0, 40)} is not a hex colour such as #2f6fd0; using the one for this caller id`)
  const shotsGiven = options.shotsPath ?? env('CLARA_SCREEN_SHOTS_FILE') ?? (options.helper ? 'off' : defaultShotsPath())
  const shotsPath = shotsGiven === 'off' ? undefined : shotsGiven
  const pictures = options.afterShot === undefined ? env('CLARA_SCREEN_AFTER_SHOT') : undefined
  if (pictures !== undefined && pictures !== 'on' && pictures !== 'off') warnings.push(`after shot: CLARA_SCREEN_AFTER_SHOT is ${JSON.stringify(pictures)}, not on or off, and was not used`)
  const afterShot = options.afterShot ?? pictures === 'on'
  const blocks = options.changed === undefined ? env('CLARA_SCREEN_CHANGED') : undefined
  if (blocks !== undefined && blocks !== 'on' && blocks !== 'off') warnings.push(`changed: CLARA_SCREEN_CHANGED is ${JSON.stringify(blocks)}, not on or off, and was not used`)
  const changed = options.changed ?? blocks === 'on'
  const ownGiven = options.ownWindows ?? (env('CLARA_SCREEN_OWN_WINDOWS') !== undefined ? Number(env('CLARA_SCREEN_OWN_WINDOWS')) : undefined)
  const ownWindows = ownGiven !== undefined && Number.isInteger(ownGiven) && ownGiven >= 1 && ownGiven <= 64 ? ownGiven : undefined
  if (ownGiven !== undefined && ownWindows === undefined) warnings.push('own windows: CLARA_SCREEN_OWN_WINDOWS is a whole number from 1 to 64; using 3')
  const decisionLocalBundles = options.decisionLocalBundles?.length ? options.decisionLocalBundles : list(env('CLARA_SCREEN_DECISION_LOCAL_BUNDLES'))
  const session = new DesktopSession({
    registry, policy: new PolicyEngine(config, audit ? { audit } : {}), ...(audit ? { audit } : {}), ...(options.launcher ? { launcher: options.launcher } : {}),
    ...(decisionLocalBundles.length ? { localDecisionBundles: decisionLocalBundles } : {}),
    ...(shotsPath ? { shotsPath } : {}), ...(options.openSettleMs !== undefined ? { openSettleMs: options.openSettleMs } : {}),
    ...(ownWindows !== undefined ? { ownWindows } : {}), ...(options.addressProbe ? { addressProbe: options.addressProbe } : {}),
    ...(afterShot ? { afterShot } : {}),
  })
  if (named === undefined) MADE_UP_ID.set(session, id)
  const copies = options.structuredContent === undefined ? env('CLARA_SCREEN_STRUCTURED_CONTENT') : undefined
  if (copies !== undefined && copies !== 'on' && copies !== 'off') warnings.push(`structured content: CLARA_SCREEN_STRUCTURED_CONTENT is ${JSON.stringify(copies)}, not on or off, and was not used`)
  const structuredContent = options.structuredContent ?? copies !== 'off'
  return { session, registry, caller: { id, name: id, colour: colour ?? callerColour(id) }, warnings, ...(structuredContent ? {} : { structuredContent }), ...(policyPath ? { policyPath } : {}), ...(colour ? { colour } : {}), ...(changed ? { changed } : {}) }
}

// Tools

export interface ToolDef { name: string; description: string; inputSchema: { type: 'object'; properties: Record<string, unknown>; required?: string[]; additionalProperties: false } }

const STATUS_ITEMS = 'For right-side status items (NSStatusItem or tray icons), find app: "Window Server", title: "Menubar" in desktop_windows. Use that window number in desktop_ax with query for the app or icon label.'
const MENUBAR = 'On an app window, menubar: true reads the left-side main menu bar (File, Edit). ' + STATUS_ITEMS
const WINDOW = { type: 'integer', description: 'Window number from desktop_windows. Pages attached over CDP have numbers below zero.' }
const TARGET = {
  description: 'What to act on: a name as a string ("Save"), or "ref:e12", "point:120,40" (window points), "shot:<id>:x,y" (pixels of a desktop_look image), "selector:#save", "text:Save", "role:button"; or an object with any of ref, role, name, exactName, text, within (card/row/dialog scope string or {ref?, role?, name?, text?}), selector, point {x,y}, shotPoint {shot,x,y}, description.',
  anyOf: [{ type: 'string' }, { type: 'object' }],
}
const POINT_TARGET = {
  description: 'An object: {ref} from desktop_ax, {point:{x,y}} in window points, or {shot,x,y} in the pixels of a desktop_look image. Or the same as a string: "ref:e12", "point:120,40", "shot:<id>:x,y".',
  anyOf: [{ type: 'object' }, { type: 'string' }],
}

/**
 * How many look images one batch attaches over MCP, and how large its whole reply may grow with them. Some clients
 * drop a tool result past a megabyte, and a batch's reply is also the receipt of its acts, so the pictures are what
 * gives way. A window at the default size is a few hundred KB of JPEG and a third more in base64: two fit, and a
 * smaller edge or a crop fits more. The newest image is sent whatever its size: a look alone sends it too, and its
 * size is the caller's choice of edge and quality.
 */
export const MAX_BATCH_IMAGES = 8
export const MAX_BATCH_REPLY_BYTES = 1_000_000

/** What desktop_ax reads of a window when no size is asked for, and the least a read takes. */
const DEFAULT_READ_BYTES = 8192, LEAST_READ_BYTES = 512
/**
 * How large the result of a desktop_windows call with `orient` may be, as JSON: the default read of a window, a
 * quarter over for how JSON writes that text, and 2 KB for the listing and the rest of the block. Like any result
 * it goes out as text and once more as structuredContent, and the picture asked for with `look` is beside it. To
 * keep within it the listing gives way first, then the read (orientIn).
 */
export const MAX_ORIENT_REPLY_BYTES = 12_288
/** How many of the other windows that fit an orient call names by number. Their lines are in its listing. */
export const MAX_ORIENT_OTHERS = 8
/**
 * The room an orient reply holds for the part of a picture before one is taken: its shot, its path, its size and
 * scale, or the refusal in its place. A reply with no room for that and for the line that stands in for a read
 * left out is refused before the picture is taken and the window is read.
 */
export const ORIENT_LOOK_BYTES = 512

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
  type: 'object', additionalProperties: false, anyOf: [{ required: ['ax'] }, { required: ['window'] }, { required: ['heading'] }, { required: ['visual'] }],
  description: 'Verify all requested conditions before continuing: give ax, window, heading, visual, or a combination. Returns verification.outcome verified, failed or inconclusive. Verification never replays input. Default waitMs 1000 (5000 on desktop_open).',
  properties: {
    waitMs: WAIT,
    heading: { type: 'string', description: 'Wait for a visible heading whose text contains this substring (case-insensitive).' },
    ax: { type: 'object', additionalProperties: false, minProperties: 1, description: 'Give exactName, nameContains or role, or use the named or ref target of the action.',
      properties: { exactName: { type: 'string' }, nameContains: { type: 'string' }, role: { type: 'string' }, value: { type: ['string', 'number', 'boolean'], description: 'The value as text. A number is taken as its text, and true or false for a checkbox or switch that reads 1 or 0.' },
        valueChanged: BOOL, focused: BOOL, selected: BOOL, exists: BOOL } },
    window: { type: 'object', additionalProperties: false, minProperties: 1,
      properties: { opened: BOOL, closed: BOOL, titleContains: { type: 'string' }, titleChanged: BOOL, urlContains: { type: 'string' }, dialog: { anyOf: [BOOL, { type: 'string' }], description: 'true/false for an open dialog, or text the dialog contains.' } } },
    visual: { type: 'object', additionalProperties: false, required: ['condition'],
      properties: { condition: { type: 'string' }, threshold: { type: 'number', minimum: 0.01, maximum: 1 }, includeAx: BOOL, model: { type: 'string' }, localOnly: BOOL } },
  },
}
const REQUIRE_EFFECT = [{ type: 'boolean' }, { type: 'string', enum: ['changed'] }]
const AFTER_SHOT = { type: 'boolean', description: 'Take a picture of the window once this is done. afterShot in the result has its shot and path, or error when none could be taken; a refused act has it in error.detail. No image is attached and nobody is asked for it. None after a call that was refused before it was let through to the window.' }
const CHANGED = { type: 'boolean', description: 'changed in the result: the lines of the window\'s outline (as desktop_ax writes them, refs included) that appeared, are gone or were updated since your last whole read of it or your last changed, windows the app opened, and focus. One read after the call: an empty list says that this read found no such line, never that nothing changed. more or timedOut: not all of it, read the window. replaced: not a difference, appeared is the outline from its top. error: no read was allowed or possible (nobody is asked for one), and the call\'s own answer stands. changedBytes (default 1024) and changedMs (default 500) are the most it takes. A refused act that sent input has it in error.detail.' }
const CHANGED_AS_ACT = { type: 'boolean', description: 'changed in the result, as on desktop_act, read once the intent has ended.' }
/** The most a `changed` block takes, in bytes as JSON and in time. What they are is said once, where `changed` is described. */
const CHANGED_BYTES = { type: 'integer', minimum: 256, maximum: 8192 }
const CHANGED_MS = { type: 'integer', minimum: 50, maximum: 5000 }
/** What an act, an intent and a batch take to say what changed afterwards. */
const AFTERWARDS: readonly string[] = ['changed', 'changedBytes', 'changedMs']
const STEP = {
  type: 'object', additionalProperties: false, required: ['tool'],
  properties: {
    tool: { type: 'string', description: 'Any other tool name. Use desktop_act with act, desktop_intent with verb, or desktop_vla with instruction. Put roi and trace in args as on the individual tools. Verify with desktop_ax or desktop_look.' },
    args: { type: 'object', description: 'window "$new" is the new window that stays (one that closes again first is passed over), kept for later steps. Several that stay are refused with their numbers and titles.' },
    waitMs: WAIT, expect: EXPECT,
    requireEffect: { description: 'true: fail this step as no_effect when its act changed nothing. "changed": fail it unless the act is known to have changed something. A state verb goes by the state it read back: the one it names passes both (already: true, or visible: true after scroll_to), the other (checked: false after check) fails both. expectChanged: true is the same as true.', anyOf: REQUIRE_EFFECT },
    expectChanged: { description: 'Alias for requireEffect.', anyOf: REQUIRE_EFFECT },
    as: { type: 'string', description: 'A name for this step, as "w". A later step may then write "$w.window" as its window (this step\'s window, the one an orient chose, or the one window a desktop_windows or desktop_open step listed), "$w.opened" as its window (the new window that stays after this act or intent, as "$new"), "$w.ref" as its target (the one match of this desktop_ax search by exactName, for that window) or "$w.value" as its text (the value of that match, read by its ref when that step runs). One that names nothing, or several, fails its step with candidates and sends nothing. The step\'s entry says what was bound: window, and bound.target or bound.text. Keys or text with no target are not taken in a bound window.' },
  },
}

// Each schema lists every key its tool takes and is closed: callTool refuses what the schema does not list, so the
// table is the only list there is and the two cannot drift. A value is held to the shapes its schema names here
// (checkValues). What a client is given is TOOLS, below the table: the same keys, each said as `listed` says it.
export const TOOL_TABLE: readonly ToolDef[] = [
  {
    name: 'desktop_intent',
    description: `Do something to a window and let the engine pick how. Verbs: ${INTENT_VERBS.join(', ')}. Routes tried in order: ${Object.entries(AUTO_ROUTES).map(([v, r]) => `${v}: ${r.join(' > ')}`).join('; ')}. Use {exactName, role?} for a whole label. Ambiguous matches return error.detail.candidates (reason target_ambiguous) before any route is tried. A named target is looked for once past the visible part of the window unless a control of that very name is in view (an exactName: unless an element in view has it); one match from a read that fell short comes back as a candidate, and one that stays out of view when asked to scroll there is refused with its ref (reason out_of_view). choose (not set_field) brings a dropdown to the option text names: exact, then ignoring case, then one unique part. One approval per route covers its focus, keys, presses, click and Escape. detail has chosen, valueAfter, verified, already (nothing was sent); no match, or several, is not_found with error.detail.options or candidates. Returns ok, backendUsed, triedBackends, skipped, blocker and error; blocker is set whenever a prompt only a person can clear is up, even when ok. A bad_request or a person refusing the foreground (user_denied) ends the intent at once. Only the pointer model uses roi and trace. Pin strategy to vla to require it. An unreachable model then fails as vla_unavailable.`,
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['window'],
      properties: {
        ...VLA_CONTROLS, expect: EXPECT, verb: { type: 'string', enum: [...INTENT_VERBS], description: 'Required unless intent is supplied.' },
        intent: { type: 'string', enum: [...INTENT_VERBS], description: 'Alias for verb.' }, window: WINDOW, target: TARGET, from: TARGET, to: TARGET,
        text: { type: 'string', description: 'set_field: the text to put in the field. choose: the option, as its list writes it. One line, at most 200 characters and 800 bytes.' },
        path: { anyOf: [{ type: 'array', items: { type: 'string' } }, { type: 'string' }], description: 'menu: whole item titles from the menu bar down to a command, as ["File","Export","PNG"] or "File>Export>PNG" (› also separates). A trailing … may be left out. A path that stops short presses nothing and says where.' },
        targetText: { type: 'string', description: 'scroll_until: text that must become visible.' },
        visual: { type: 'string', description: 'scroll_until: visual/semantic target description judged by the decision model.' },
        container: TARGET,
        strategy: { type: 'string', enum: [...STRATEGIES] },
        hint: { type: 'string', description: 'The instruction for a pointer model, instead of one built from the target.' },
        button: { type: 'string', enum: ['left', 'right'] }, count: { type: 'integer' }, submit: { type: 'boolean' },
        direction: { type: 'string', enum: ['down', 'up'] }, maxSteps: { type: 'integer' }, step: { type: 'number' }, timeoutMs: { type: 'integer' }, decisionThreshold: { type: 'number', minimum: 0.01, maximum: 1 },
        afterShot: AFTER_SHOT,
        changed: CHANGED_AS_ACT, changedBytes: CHANGED_BYTES, changedMs: CHANGED_MS,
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
  {
    name: 'desktop_windows',
    description: 'List windows: number, app, bundle, title, frame. Start here. If only attached pages answered, nativeError says why. ' + STATUS_ITEMS + ' app keeps only windows whose app name, bundle id or Open/Save panel owner contains it (case-insensitive). orient: true with app or titleContains also reads the best window (yours, else in front, else first on screen) in this call: orient has window, others that fit, any blocker, down (backends), policy (may: what each action class may do there) and ax, a first desktop_ax read. A part that failed has error in its place.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {
      app: { type: 'string', description: 'Only windows of this app: a case-insensitive part of its name or bundle id.' },
      titleContains: { type: 'string', description: 'Only titles containing this, in any case.' },
      onScreenOnly: { type: 'boolean', description: 'Skip minimized and off-screen windows for a faster list.' },
      waitMs: { ...WAIT, description: 'Wait this long for a window that fits app or titleContains. A timeout fails the call.' },
      gone: { type: 'boolean', description: 'With waitMs: wait until none fits. neverSeen: none ever did.' },
      lines: { type: 'boolean', description: 'A line per window instead of an object, in about a third of the bytes. No bundle id or pid.' }, systemChrome: { type: 'boolean', description: 'false leaves out what sits above app windows: the menu bar, the Dock, status items, open menus.' },
      orient: { type: 'boolean', description: `Add orient. The listing is lines, the reply at most ${MAX_ORIENT_REPLY_BYTES} bytes.` },
      look: { type: 'boolean', description: 'With orient: attach the annotated picture of that window.' },
    } },
  },
  {
    name: 'desktop_window',
    description: 'Move, resize, close, minimize or restore a native app window in the background. Give action alone, or at least one coordinate, dimension or display. Global points start at the main display’s top left. A frame returns before, requested, after, moved, resized and effect. ok is false if the app adjusted or ignored the requested frame. A close that asks first, as about unsaved changes, is ok false: windows lists what it opened.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['window'], properties: {
      window: { type: 'integer', minimum: 1, description: 'Native app window number from desktop_windows.' },
      action: { type: 'string', enum: [...WINDOW_ACTIONS] },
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
    description: 'Screenshot a window. Returns a shot id and the image path. When occluded is true, the windows in occludedBy cover the entire image region. Pixels may be stale, so prefer desktop_ax. Shot pixels can be used as targets in this process or a later one. edge sets the longest side in pixels, and the result\'s edge says when the image came back smaller (clamped). crop takes only part of the window, and the result\'s crop says whether it was applied. ms and bytes say what the picture cost: the helper\'s time and the file\'s size.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['window'], properties: { window: WINDOW, out: { type: 'string' }, edge: { type: 'integer', description: 'Longest side of the image in pixels (default 1280; the helper has a ceiling).' }, crop: { description: 'Part of the window in window points from its top left: {x, y, width, height} or "x,y,w,h". Or a rectangle seen in an earlier look, in that image\'s pixels, whatever its crop and scale: {shot, x, y, width, height} or "shot:<id>:x,y,w,h". Past that image\'s edge it is cut, and the result\'s crop says cut.', anyOf: [{ type: 'object' }, { type: 'string' }] }, quality: { type: 'number' }, annotate: { type: 'boolean', description: 'Draw element refs on the image (ax, or axWithheld).' }, image: { type: 'boolean', description: 'Attach the image itself (default true over MCP).' } } },
  },
  {
    name: 'desktop_read_text',
    description: 'Read text drawn in a window that desktop_ax cannot see (canvas grid, chart, terminal, remote view), recognized on the Mac. Returns lines in reading order as [text, x, y, width, height], boxes in window points for point targets. With a crop in a look\'s pixels the boxes are in them too, for shot targets; unit says which. Reads Latin and Cyrillic. For Chinese, Japanese, Korean, Thai or Arabic pass languages; other scripts come back wrong. Look-alike characters (0 and O, 1 and l) can be misread. Read small text in a wide window from a crop.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['window'], properties: { window: { type: 'integer', minimum: 1, description: 'Native app window number from desktop_windows.' }, crop: { description: 'Part to read, as desktop_look takes it: in window points, or in an earlier look\'s pixels with its shot id.', anyOf: [{ type: 'object' }, { type: 'string' }] }, languages: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 8, description: 'Languages to expect, most likely first: "ja-JP", "zh-Hans", "ko-KR", "th-TH", "ar-SA". With any, each line is read in the script it is detected as. Slower.' } } },
  },
  {
    name: 'desktop_ax',
    description: 'Read a window as text with element refs. A line says the state the app reports: selected, checked (a menu item), expanded or collapsed, level=N (an outline row), running (a Dock item). titlebar marks the close, minimize, zoom and full screen buttons of the window itself. A line cuts a long label or value, and clipped counts those: read one by ref (element has its label and value whole, line breaks and quotes kept), or pass full to fit as much of each as maxBytes leaves (no element is dropped; a text still cut is followed by its size, valueBytes=N). Only the visible part of the window is read, and offscreen counts what lies outside it (a page below the fold, rows scrolled away): offscreen: true reads and searches there too, each such line marked offscreen, within maxBytes. in: "web" keeps a read to the page in a browser window, without its toolbar and tabs. ' + MENUBAR + ' A menubar read names in blockedBy the dialog of the app that holds its menu commands back from the window, while one is open: act in that window first. If sheetInParentWindow is present, read that window for the sheet controls. Add waitMs to poll fresh reads for a query, role or exactName match. A timeout fails the step. A page attached over DevTools is read as an outline that takes query, role, exactName and maxBytes, in waits too. Its lines have no ref (refs counts them) and say offscreen outside the viewport. When it leaves elements out, truncated is true, omitted counts them and its last line says how many. ms is the helper\'s time and visited the elements it walked; a cached read has neither.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['window'], properties: { window: WINDOW, query: { type: 'string' }, role: { type: 'string' }, exactName: { type: 'string' }, exact_name: { type: 'string' }, within: { type: 'string', description: 'Scope results to a card, row, or dialog matching this text.' }, withinRole: { type: 'string' }, within_role: { type: 'string' }, wait_ms: WAIT, max_bytes: { type: 'integer' }, ref: { type: 'string' }, menubar: { type: 'boolean', description: MENUBAR }, skeleton: { type: 'boolean' }, full: { type: 'boolean' }, offscreen: { type: 'boolean' }, in: { type: 'string', enum: ['web'] }, fresh: { type: 'boolean' }, waitMs: { type: 'integer', minimum: 0, maximum: 30000, description: 'Polling budget in ms. A read already in progress may finish later.' }, maxBytes: { type: 'integer' },
      gone: { type: 'boolean', description: 'With waitMs: wait until a fresh, complete read of what is in view has no match, or the window closes. neverSeen: no look matched. offscreen, omitted: elements and rows out of view that were not read, so what went may only have moved there.' } } },
  },
  {
    name: 'desktop_act',
    description: 'One low-level act. An auto command shortcut reports matchedMenu or refuses a disabled menu item with needs_foreground. Native drag needs method foreground. Native scroll with no target scrolls at the middle of the window. Page scroll takes a point and optional mods. For cells, one untargeted type with tabs and newlines sends real Tab and Return keys on macOS. method: auto, ax, event (background, window-targeted), foreground (real pointer; the foreground is taken for the act and given back, and a person who says no is user_denied), cdp (the attached page). Targets are objects or strings such as "point:120,40". A shot target is refused as stale_shot once its window changed, you scrolled it or its owner was seen using it. The owner is seen only while you hold the window, so no refusal does not prove the image is current. The result says how it was delivered (methodUsed) and, apart from that, what it did: effect is changed, no_effect (delivered, nothing moved) or unknown (nothing to watch, as on a canvas), and focusRestored says whether the window in front before is in front again. targetAlreadyFront flags a background action on an app already in front during user activity. A refusal names a blocker on the desktop in error.detail.blocker. A page act that had sent all its input when a JavaScript dialog opened returns it as dialog. One cut short is refused as dialog_open, with what went out in error.detail. Nothing else reaches that page until act dialog answers it with name accept or dismiss and optional text for a prompt. timing says where the time went, in ms: the helper\'s stages, their sum total, and call, the whole call. A refusal has none.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['act', 'window'],
      properties: {
        expect: EXPECT, act: { type: 'string', enum: [...ACT_KINDS] }, window: WINDOW, target: { ...POINT_TARGET, description: POINT_TARGET.description + ' Also "name:Go Back" or {exactName, role?} for a unique fresh AX match, and "text:back" or {name|text, role?} for the one element those words fit, as on desktop_intent. Either takes in:"web".' }, to: POINT_TARGET, path: { type: 'array', items: POINT_TARGET },
        method: { type: 'string', enum: ['auto', 'ax', 'event', 'foreground', 'cdp'] }, button: { type: 'string', enum: ['left', 'right'] }, count: { type: 'integer' },
        mods: { type: 'array', items: { type: 'string' } },
        borrowFocus: { type: 'boolean', description: 'For a plain click or press on a ref, method auto or ax. A control in a page that a press leaves closed can need keyboard focus and its key. Behind other apps that way is left out (tried says ax_focus_key not_in_front). true allows it as an act in front (foreground permission and lease): the app may come forward, the front is handed back, and tookFocus and focusRestored say what was taken.' },
        text: { type: 'string' }, keys: { anyOf: [{ type: 'array', items: { type: 'string' } }, { type: 'string' }], description: 'Keys in order, such as ["cmd+a","delete"]. A string is a list of one. Commas and spaces separate combinations. Write space for the space bar.' }, name: { type: 'string', description: 'For dialog: accept or dismiss. For act "action": choose with text for a dropdown option, an action the element lists, or a state verb that reaches a state and reads it back (already: true when it was so): check, uncheck, expand, collapse, clear, scroll_to, select (the element\'s own selected state: a row, a tab, a cell through its row; not a dropdown\'s option).' },
        dialog: { type: 'string', enum: [...DIALOG_KINDS], description: 'For dialog: the kind the answer is for. With another kind open nothing is answered (dialog_changed).' },
        dx: { type: 'number' }, dy: { type: 'number' }, unit: { type: 'string', enum: ['line', 'pixel'] }, confirm: { type: 'boolean' }, sensitive: { type: 'boolean' },
        generation: { type: 'integer', description: 'The generation in the desktop_ax or desktop_look reply the target came from. Refused as stale_generation if the window was resized since. Refused over DevTools (method cdp, or a headless page), where no act is held to one.' },
        settleMs: { type: 'integer', minimum: 0, maximum: 2000, description: 'Ms to wait before the effect is read (default 200). Raise it when a window that is slow to show a change, such as a browser window, reads no_effect. Over DevTools (method cdp, or a headless page) no effect is read, so a wait is refused there: use expect with waitMs.' },
        afterShot: AFTER_SHOT,
        changed: CHANGED, changedBytes: CHANGED_BYTES, changedMs: CHANGED_MS,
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
    description: 'Start an app by name and wait for its window. It opens in the background, behind whatever is in front; activate brings it forward (a foreground act). Returns the app\'s bundle id and windows, ready for the other tools; timedOut when none appeared in time. A just-started app\'s first window is given a moment, so a splash screen that closes is replaced by the window after it (settled); settling: the windows were still changing. unexpectedActivation flags a background launch that came forward. Check focusRestored for handback, even for menu-only apps. While an agent holds the foreground an app that is not running is started only with activate (busy with reason foreground_held): nothing watches a start under a hold. An app that policy hides or makes look-only is refused before it starts. With url it opens a web page in a browser window of your own instead: app is then the browser (Safari when left out; Safari Technology Preview, Chrome, Chromium, Edge and Brave also work, and another is refused with reason browser_unsupported). Without activate the browser is not asked to come forward. A new window can bring it forward all the same (by its source a Chromium-family browser does), so the call is refused user_active while the person is using that browser, or the Mac at all when the browser is of the Chromium family: send it again after five idle seconds. While an agent holds the foreground a new window is held back the same way (busy with reason foreground_held; in a Chromium-family browser in any case, in the Safari family while that browser is in front): send it again once the foreground is free, or with activate when the hold is your own. A browser that is not running is not started under a hold, nor a Chromium-family one while the person is active; error.detail.started says that a refused call had started the browser. unexpectedActivation says that the browser did come forward, and focusRestored, when it is there, whether the person\'s app has the front again. frontRestored: false: your window is in front of the browser\'s other windows; front says whether the browser is in front. The reply has window (desktop_windows marks it own), url as the browser was given it, and reused when the page went into a window you opened there before (reuse: false asks for a new one; 3 of your own at most unless the host set another number, then reason window_cap until one is closed). occluded: the window is wholly covered, and note says what that means for reading it. Only http and https addresses with no user name in them are opened (reason url_scheme_refused); this Mac, link-local addresses and the policy file\'s protectedHosts are refused (reason url_host_refused). The first page in a browser makes macOS ask a person whether Clara Screen may control it; until they allow it the call is no_grant with reason no_automation. inconclusive with reason open_url_unconfirmed: a window may have opened and is not yours. Do not open the page again: list the windows.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { app: { type: 'string', description: 'The app\'s name, such as "Numbers", its bundle id or the full path of its bundle. With url: the browser, Safari when left out.' }, url: { type: 'string', description: 'An http or https address to open in a browser window of your own, such as https://example.com/page.' }, reuse: { type: 'boolean', description: 'With url: false always opens a new window. Default: the page goes into the newest window you opened in that browser, when you have one.' }, newTab: { type: 'boolean', description: 'With url: open the page in a new tab of an existing browser window instead of spawning a new window, and verify the selected tab.' }, window: { type: 'integer', minimum: 0, description: 'With url and newTab: explicit existing browser window number to open the new tab in.' }, activate: { type: 'boolean' }, timeoutMs: { type: 'integer', description: 'How long to wait for a window (default 8000).' }, expect: EXPECT } },
  },
  {
    name: 'desktop_quit',
    description: 'Ask an app to quit, by name, and wait for it to stop and its windows to go. The app is asked, never killed: one that stops to ask about unsaved changes is still there at the deadline, and the reply has quit: false, timedOut and the windows it shows (the sheet or Save panel to answer). An app that was not running is quit: true at once. running is whether its process is still there. An app that policy hides or makes look-only is refused.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['app'], properties: { app: { type: 'string', description: 'The app\'s name, such as "TextEdit", its bundle id or the full path of its bundle.' }, timeoutMs: { type: 'integer', description: 'How long to wait for it to go (default 3000).' } } },
  },
  {
    name: 'desktop_batch',
    description: `Run planned steps in order on one connection. Use window "$new" or "$opened" in args after an act or intent for a unique new same-owner window, with optional waitMs. A step can carry expect or args.expect. Batch expect checks the last act or intent. Holds the foreground across steps that request it. For inline rename or popovers that dismiss when focus returns, use one batch with holdForeground true. tookFocus reports the initial focus change, focusHeld marks foreground steps under that hold, and focusRestored reports handback. A null means the helper did not report it. A click or press followed by untargeted keys or type in that window stops on no_effect by default, and so does a click by point, or one sent to an element as a pointer event, that only moved keyboard focus: the keys would go wherever the keyboard is. It stops too when the click says stillClosed, whatever effect stands beside it: the control still reads closed, so nothing shows where those keys would go. One that says already passes when it says focused too (the field had the keyboard), and stops when it says selected: nothing read says where the keys would go. Each of these stops names detail.reason click_unseen. An action before such keys (a state verb, a press or any other, but not scroll_to), a choose or a menu command is held to the rule as a click is: it stops with that reason when it read back the other state or changed nothing. Keys or type with a point in a window are untargeted too: the point is not clicked for them, so only an element as target says where they go. A step between the click and those keys changes nothing of this unless it places the keyboard itself: a click or a press, or a focus, type or keys on an element. A type with method ax places none unless it says confirm: its text goes in through accessibility and no keyboard focus is written. A scroll, a set_value, a set_field, an action, a drag or a menu command does not take them over. requireEffect false opts out, true rejects no_effect and incidental title or chrome changes, "changed" also rejects unknown. continueOnError runs later steps even after failures, except after a step whose input went out and is not known to have done what was asked (delivery_unknown, wrong_field, focus_changed, a count in typedChars or combosSent, or inconclusive) or that a password field stopped (secure_field), and after a failed step that untargeted keys or type after it were planned on, whatever it sent: a click or a press, a focus, type or keys on an element, a set_value or a set_field, an action other than scroll_to, a choose or a menu command. Those keys are held back with or without continueOnError, and the step's error says so (detail.keysHeld): give them an element as target, or send that step in a call of its own. ok means delivery and any requested checks succeeded. Check unverified step indexes and use desktop_ax or desktop_look to verify: steps with no observed change, clicks that said stillClosed, and choices that said verified false. A step with an unknown tool, a key or value its tool does not take, or a target it cannot read refuses the batch before step one: nothing runs. Over MCP a desktop_look step attaches its image, under a line naming its step, unless its args say image false. The newest is attached at any size, as a look alone is. Earlier ones are added newest first, up to ${MAX_BATCH_IMAGES} images in all and a ${MAX_BATCH_REPLY_BYTES / 1e6} MB reply. imagesOmitted lists the steps left out.`,
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['steps'],
      properties: {
        steps: { type: 'array', minItems: 1, items: STEP },
        holdForeground: { type: 'boolean', description: 'Focus the first native target before step one and hold through reads and input. Keys and type on that target default to foreground. Hand back once at the end unless already held.' },
        expect: EXPECT, compact: { type: 'boolean', description: 'Omit raw helper data and timing from successful acts.' }, continueOnError: { type: 'boolean', description: 'A step whose input went out and is not known to have done what was asked still ends the batch: delivery unknown (detail.reason delivery_unknown), a value that went into another field (detail.reason wrong_field), a check that could not be made (code inconclusive), or keys that stopped part-way (detail.reason focus_changed, or a count in detail.typedChars or detail.combosSent). A step that a password field stopped (detail.reason secure_field) ends it too. So does a failed step that keys or type naming no element after it in its window were planned on (a click or press, a focus, type or keys on an element, a set_value or set_field, an action other than scroll_to, a choose or a menu command), whatever it sent: those keys are not sent, and its error says so (detail.keysHeld). Read the window first.' },
        afterShot: { type: 'boolean', description: 'One picture when the batch ends or stops, of the window its last act or intent step went to: afterShot on the result, as on desktop_act. Where the last step that ran took one for itself, it is that one. A step asks for its own in args.' },
        changed: { type: 'boolean', description: 'changed on the result, as on desktop_act, once when the batch ends or stops: of the window its last act or intent step went to. A step asks for its own in args.' },
        changedBytes: CHANGED_BYTES, changedMs: CHANGED_MS,
        guard: {
          type: 'object', additionalProperties: false,
          description: 'Mid-batch decision-model guard between steps (text-only AX diff by default; set visual true for screenshots). Aborts remaining steps if plan_stale reaches threshold.',
          properties: {
            visual: { type: 'boolean' },
            goal: { type: 'string' },
            threshold: { type: 'number', minimum: 0.01, maximum: 1 },
            model: { type: 'string' },
            localOnly: { type: 'boolean' },
            timeoutMs: { type: 'integer', minimum: 100 },
          },
        },
      },
    },
  },
  {
    name: 'desktop_cdp',
    description: 'Send any Chrome DevTools Protocol method to the page attached to a window. A call that raises a JavaScript dialog returns dialog and no result: answer it with desktop_act dialog. When the browser came to the front for the call, the reply has tookFocus and focusRestored.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['window', 'method'], properties: { window: WINDOW, method: { type: 'string' }, params: { type: 'object' } } },
  },
  {
    name: 'desktop_lease',
    description: 'Window leases: list who holds what, hold a window before a run of calls, or release it when done. A release with no window gives back everything this caller holds, answers released with how many that was, and takes its cursor off the screen at once: the way to say the work is done. Input calls hold their window on their own. For inline rename or popovers that dismiss on focus loss, use a single desktop_batch with holdForeground true.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { action: { type: 'string', enum: ['list', 'hold', 'release'] }, window: { description: 'A window number, or "foreground". Left out of a release: everything this caller holds.' } } },
  },
  {
    name: 'desktop_decide',
    description: 'Ask the optional fast decision model a batch of typed noul, choice, or score questions over a window AX outline and/or screenshot. Returns calibrated answers, frameHash, unchanged, and timings.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['window', 'questions'],
      properties: {
        window: WINDOW,
        questions: { type: 'object', description: 'Map of question ids to {type:"noul"|"choice"|"score", instructions, criteria?}.' },
        includeAx: { type: 'boolean', description: 'Include window AX outline in state (default true).' },
        includeShot: { type: 'boolean', description: 'Attach a fresh window screenshot (default true when annotate or crop is set).' },
        annotate: { type: 'boolean', description: 'Draw AX ref labels on the screenshot (implies includeShot).' },
        crop: { description: 'Part to inspect, as desktop_look takes it: in window points, or in an earlier look\'s pixels with its shot id.', anyOf: [{ type: 'object' }, { type: 'string' }] },
        context: { description: 'Optional extra JSON object or string merged into state.', anyOf: [{ type: 'object' }, { type: 'string' }] },
        model: { type: 'string', description: 'Override the configured decision model or alias.' },
        localOnly: { type: 'boolean', description: 'Restrict this call to local decision endpoints.' },
        timeoutMs: { type: 'integer', minimum: 100 },
      },
    },
  },
  {
    name: 'desktop_drive',
    description: 'Bounded fast decision-model micro-loop for short navigation sub-goals (click, scroll, back). Runs one batched forward pass per step (status, action, target_ref) with sparse-AX auto-OCR fallback, escalating immediately on needs_text, blocked, low_confidence, or no_progress.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['window', 'goal'],
      properties: {
        window: WINDOW,
        goal: { type: 'string', description: 'Short navigation sub-goal to reach in this window.' },
        maxSteps: { type: 'integer', minimum: 1, maximum: 25, description: 'Max executed actions (default 8, max 25).' },
        threshold: { type: 'number', minimum: 0.01, maximum: 1, description: 'Min decision score to execute or accept done (default 0.8).' },
        includeShot: { type: 'boolean', description: 'true: always attach screenshot; false: text-only AX; omitted: auto (text-only on rich AX, screenshot on sparse AX or low confidence).' },
        settleMs: { type: 'integer', minimum: 0, maximum: 2000, description: 'Pause after each action before re-observing (default 120).' },
        model: { type: 'string', description: 'Override the configured decision model or alias.' },
        localOnly: { type: 'boolean', description: 'Restrict decision calls to local endpoints.' },
        timeoutMs: { type: 'integer', minimum: 100 },
      },
    },
  },
  {
    name: 'desktop_health',
    description: 'Which backends work right now (ax, window_event, foreground_event, cdp, vla, decision), the helper version and buildVersion in backends.ax.detail, any blocker (locked, tcc_modal, auth_sheet, verification_gate), leases, the pointer model endpoints, and afterShot: true where the session takes a picture after every act and intent.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { force: { type: 'boolean', description: 'Probe again, ignoring cached results and open circuits.' } } },
  },
  {
    name: 'desktop_policy',
    description: 'Policy: show (the caller\'s profile, app rules, the hosts no page is opened on and the systemChrome preference), profiles (every profile and its effects), check (what policy decides for an action class, nobody asked: with window, as a call on that window is decided now; without, on the class, bundle and userActive given, and leftOut names what was left out: app, window, userActivity, target).',
    inputSchema: { type: 'object', additionalProperties: false, properties: { action: { type: 'string', enum: ['show', 'profiles', 'check'] }, actionClass: { type: 'string', enum: [...ACTION_CLASSES] }, window: { type: 'integer', description: 'With check: decide for this window, as a call on it. Then give no bundle and no userActive.' }, bundle: { type: 'string' }, userActive: { type: 'boolean' }, caller: { type: 'string' }, trustTier: { type: 'string' } } },
  },
]

// Defined above the list, which is made as the module loads.
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

/**
 * The shape the list gives a property to which the table gives none, because its tool judges it. The window of a
 * lease is listed as text, which says both that a lease takes: the digits of a window (windowOf reads them as its
 * number), and the word foreground. A number could not say the word.
 */
const LISTED_AS: Readonly<Record<string, Record<string, unknown>>> = { 'desktop_lease.window': { type: 'string' } }

/**
 * A schema of the table as the tool list says it. The list is read by validators of tool parameters that know only
 * a part of JSON Schema, and one that meets a schema it cannot read may refuse the whole list. So the list keeps to
 * what they share: one `type` for every schema, and no `anyOf`. Of the shapes a value may have, in an `anyOf` or
 * a list of types, the list names the first the table names, which is the one its description leads with, and
 * the description says the others. An `anyOf` whose branches name no type says only which keys are needed, and is
 * left to the description as well. An exclusive bound is left out: it is a number in JSON Schema from draft 6 on
 * and a boolean before that and in OpenAPI 3.0, so one of its readings is always wrong. The check says the bound
 * to a call that is at it.
 *
 * The list describes a call and does not judge it. A call is held to the table (checkValues, and the parsers of
 * targets, regions and expectations), whichever shape the list names, so nothing here changes what a call may
 * send. A test holds the list to the subset and to its size in bytes, and every place where the table takes more
 * than the list names to the words that say so.
 */
function listed(schema: Record<string, unknown>, at: string): Record<string, unknown> {
  const { anyOf, ...own } = schema
  const shape: unknown = Array.isArray(anyOf) ? anyOf.find(branch => isObject(branch) && branch.type !== undefined) : undefined
  // Where the property and its shape both say a thing, as a description, the property's own stands.
  if (isObject(shape)) return listed({ ...shape, ...own }, at)
  return Object.fromEntries(Object.entries({ ...own, ...LISTED_AS[at] }).flatMap(([key, value]): [string, unknown][] => {
    if (key === 'exclusiveMinimum') return []
    if (key === 'type') return [[key, Array.isArray(value) ? value[0] : value]]
    if (key === 'properties' && isObject(value)) return [[key, Object.fromEntries(Object.entries(value).map(([name, sub]) => [name, isObject(sub) ? listed(sub, `${at}.${name}`) : sub]))]]
    if (key === 'items' && isObject(value)) return [[key, listed(value, `${at}[]`)]]
    return [[key, value]]
  }))
}

/** The tools as `tools/list` and the `tools` command give them: the table, with each schema as `listed` says it. */
export const TOOLS: readonly ToolDef[] = TOOL_TABLE.map(tool => ({ ...tool, inputSchema: listed(tool.inputSchema, tool.name) as ToolDef['inputSchema'] }))

type Args = Record<string, unknown>

/** Whether a tool's result reports a failure it did not throw: an intent that did not succeed, or a pointer model run that did not finish. */
export function toolFailed(name: string, result: unknown): boolean {
  if (name === 'desktop_intent' || name === 'desktop_act' || name === 'desktop_window' || name === 'desktop_drive') return (result as { ok?: boolean }).ok === false
  if (name === 'desktop_vla') return ((result as { results?: { ok?: boolean }[] }).results ?? []).some(r => r.ok === false)
  if (name === 'desktop_batch') return (result as { ok?: boolean }).ok === false
  return false
}

export const MAX_BATCH_STEPS = 200
export interface BatchStepResult { tool: string; window?: number; ok: boolean; ms: number; result?: unknown; error?: { code: string; message: string; retryable?: boolean; sent?: boolean; detail?: Record<string, unknown> }; bound?: { target?: string; text?: string } }
export interface BatchResult {
  ok: boolean
  /** Steps that ran and succeeded. */
  completed: number
  total: number
  /** Index of the first step that failed. */
  failedAt?: number
  /** True when the client cancelled the call with steps still to run. The batch is not ok then, also where no step of it failed. */
  cancelled?: boolean
  /** True when steps after the failure were not run. */
  stopped?: boolean
  /** Delivered acts and intents with no observed change, including unknown effects. A state verb goes by the state it read back: listed when that is the other one. A choice goes by its `verified`: listed when the control did not read the option back, whatever was seen to change. */
  unverified?: number[]
  /** The initial focus act changed focus, or null if the helper did not say. */
  tookFocus?: boolean | null
  /** The foreground lease ended and the helper checked the original app. */
  focusRestored?: boolean | null
  /** Why the front was left as it is, beside a false focusRestored, when the helper says. */
  focusNote?: string
  error?: BatchStepResult['error']
  verification?: Verification
  /** Over MCP: the look steps whose image is not attached, for the cap or because a later step wrote the same file. Each still has its path. */
  imagesOmitted?: number[]
  /** The picture asked of the batch (`afterShot: true`): taken once when it ended or stopped, of the window its last act or intent step went to. */
  afterShot?: AfterShot
  /** What changed, asked of the batch (`changed: true`) or by the host for every call: made once when it ended or stopped, of the window its last act or intent step went to. */
  changed?: Changed
  /** Mid-batch `step_done` / `plan_stale` checks recorded when `guard` was enabled. */
  guardChecks?: Omit<BatchGuardCheck, 'axText'>[]
  results: BatchStepResult[]
}

function axArgs(input: Args, at = ''): Args {
  const args = { ...input }
  for (const [alias, name] of [['exact_name', 'exactName'], ['within_role', 'withinRole'], ['wait_ms', 'waitMs'], ['max_bytes', 'maxBytes']]) {
    if (args[alias] === undefined) continue
    if (args[name] !== undefined && args[name] !== args[alias]) throw bad(`conflicting ${alias} and ${name}`)
    args[name] = args[alias]
    delete args[alias]
  }
  // A word in the place of true is not read as true by the helper: the listing would come back cut and stand for the whole one.
  if (args.full !== undefined && args.full !== null && typeof args.full !== 'boolean') {
    const given = JSON.stringify(args.full) ?? String(args.full)
    throw bad(`${at}full is true or false, not ${given.length > 40 ? `${given.slice(0, 40)}...` : given}`)
  }
  return args
}
/**
 * One change a call to desktop_window, an action or a frame. A frame beside an action would be dropped, or applied to
 * a window that is going. A window with neither is told both ways on, not only the frame's.
 */
function oneWindowChange(args: Args, at = ''): void {
  const beside = Object.keys(args).filter(key => key !== 'window' && key !== 'action' && args[key] !== undefined)
  if (args.action === undefined) {
    if (!beside.length) throw bad(`${at}give an action (${WINDOW_ACTIONS.join(', ')}), or at least one global coordinate, positive dimension or display (main, secondary or numeric id)`)
  } else if (beside.length) throw bad(`${at}action is given alone, without ${beside.join(', ')}: move or resize the window in a call of its own`)
}
const isMutation = (tool: string) => tool === 'desktop_act' || tool === 'desktop_intent'
/**
 * What a stop holds, said in one place and by tool: `true` for a tool whose every call changes something (input, a
 * window moved or closed, an app started or quit, a method sent to a page) or reaches the clipboard, which is the
 * person's to read as well, `false` for one that only reads, and for a tool that does both, which of its calls
 * change something. These are the calls the session refuses while a stop is on. A stop that has reached a batch
 * holds every later step of this kind, re-armed or not, and the steps that only read go on (runBatch). A tool that
 * is not named here is held: one added to the list changes nothing after a stop until it is classed here as a read.
 */
export const STOP_HOLDS: Readonly<Record<string, boolean | ((args: Args) => boolean)>> = {
  desktop_intent: true, desktop_act: true, desktop_vla: true, desktop_cdp: true, desktop_window: true, desktop_clipboard: true,
  desktop_open: true, desktop_quit: true, desktop_batch: true, desktop_drive: true,
  desktop_windows: false, desktop_look: false, desktop_read_text: false, desktop_ax: false, desktop_decide: false, desktop_health: false, desktop_policy: false,
  // Holding a window is where input in it begins. Listing who holds what reads, and a release only gives back.
  desktop_lease: args => !['list', 'release'].includes(String(args.action ?? 'list')),
}
export const stopHolds = (tool: string, args: Args): boolean => {
  const holds = Object.hasOwn(STOP_HOLDS, tool) ? STOP_HOLDS[tool] : true
  return typeof holds === 'function' ? holds(args) : holds !== false
}
/** Whether a step was refused as stopped: a tool throws its refusal, an intent returns it in its result. */
const refusedForStop = (entry: BatchStepResult): boolean =>
  [entry.error, isObject(entry.result) ? entry.result.error : undefined].some(e => isObject(e) && e.code === 'stopped')
/**
 * A step that failed after its input went out, so that the window may not be the one the steps after it were
 * planned for: its reply was lost (`delivery_unknown`), its value went into another field than the one named
 * (`wrong_field`), or the check that was to tell could not be made (`inconclusive`: an expect, or the look after a
 * submit). So is one that names what it sent before it was refused: the keyboard left the window while keys went
 * (`focus_changed`), or a count of the characters typed or the keys pressed (`typedChars`, `combosSent`), which is
 * part of a text, or a Select All that selected something else than the field, so that the next key would replace
 * it. A step that a password field stopped (`secure_field`) ends the batch as well: the keyboard is where the
 * steps after it were not planned to find it. These are the marks that end an intent before it tries another
 * route. A tool throws its refusal, an act or an intent returns it in its result.
 */
const READ_FIRST: ReadonlySet<unknown> = new Set(['delivery_unknown', 'wrong_field', 'focus_changed', 'secure_field'])
const inputWent = (entry: BatchStepResult): boolean =>
  [entry.error, isObject(entry.result) ? entry.result.error : undefined].some(e => isObject(e) && (e.code === 'inconclusive'
    || (isObject(e.detail) && (READ_FIRST.has(e.detail.reason) || Number(e.detail.typedChars) > 0 || Number(e.detail.combosSent) > 0))))
const isOpened = (window: unknown) => window === '$new' || window === '$opened'
/** The window a step names, as the plan of a batch keeps it: its number, or one word for a window a step before it is to open. */
const windowKey = (window: unknown): number | '$new' => isOpened(window) ? '$new' : Number(window)

function intentArgs(input: Args, prefix = ''): Args {
  if (input.intent === undefined) return input
  if (input.verb !== undefined && input.verb !== input.intent) throw bad(prefix + 'conflicting verb and intent')
  return { ...input, verb: input.intent }
}

/**
 * Tool calls in order on one runtime. The session keeps the caller's window lease from one step to the next, so the
 * helper sees one continuous holder. A step fails by throwing a refusal or by a result its own tool counts as failed.
 */
async function runBatch(runtime: Runtime, args: Args, cancelled?: AbortSignal): Promise<BatchResult> {
  const steps = args.steps
  if (!Array.isArray(steps) || !steps.length) throw bad('steps is a list of {tool, args}, at least one')
  if (steps.length > MAX_BATCH_STEPS) throw bad(`a batch takes at most ${MAX_BATCH_STEPS} steps`)
  // A stop that the helper tells of from here on has reached this batch, whatever the person does after it.
  const stopHeard = runtime.session.stopWatch(runtime.caller)
  // Validate the envelope before running. Targets and refs are resolved on the desktop left by the previous step.
  const lastAct = steps.findLastIndex(s => isMutation(s?.tool))
  if (args.expect !== undefined && lastAct < 0) throw bad('A batch expect needs an act or intent')
  if (args.afterShot === true && lastAct < 0) throw bad('A batch afterShot needs an act or intent')
  if (args.changed === true && lastAct < 0) throw bad('A batch changed needs an act or intent')
  let guard: BatchGuardOptions | undefined
  if (args.guard !== undefined) {
    if (!isObject(args.guard)) throw bad('guard must be an object')
    if (args.guard.threshold !== undefined && (typeof args.guard.threshold !== 'number' || !Number.isFinite(args.guard.threshold) || args.guard.threshold <= 0 || args.guard.threshold > 1)) {
      throw bad('guard.threshold must be a number in (0, 1]')
    }
    if (!runtime.registry.decision?.configured) {
      throw new ScreenRefusal('decision_unavailable', 'batch guard requires a configured decision model endpoint', { retryable: false, detail: { reason: 'unconfigured' } })
    }
    guard = args.guard as BatchGuardOptions
  }
  const anchors = new Set<number>()
  let anchor = -1
  const calls = steps.map((step, i): { tool: string; args: Args; requireEffect: boolean | 'changed' | undefined } => {
    const s = step as { tool?: unknown; args?: unknown; waitMs?: unknown; expect?: unknown; requireEffect?: unknown; expectChanged?: unknown } | null
    if (isObject(s)) refuseUnknownKeys(`steps[${i}]`, s, Object.keys(STEP.properties), { name: 'tool', arguments: 'args' })
    if (!s || typeof s !== 'object' || typeof s.tool !== 'string') throw bad(`steps[${i}] needs a tool name`)
    if (s.tool === 'desktop_batch' || s.tool === 'desktop_drive') throw bad(`steps[${i}]: a batch cannot hold ${s.tool}`)
    if (!TOOLS.some(t => t.name === s.tool)) throw bad(`steps[${i}]: unknown tool ${s.tool}`)
    if (s.args !== undefined && (s.args === null || typeof s.args !== 'object' || Array.isArray(s.args))) throw bad(`steps[${i}]: args is an object`)
    const wanted = s.requireEffect ?? s.expectChanged
    if (wanted !== undefined && typeof wanted !== 'boolean' && wanted !== 'changed') throw bad(`steps[${i}]: requireEffect is false, true or "changed"`)
    if (wanted && s.tool !== 'desktop_act' && s.tool !== 'desktop_intent') throw bad(`steps[${i}]: requireEffect goes on a desktop_act or desktop_intent step`)
    const input = s.tool === 'desktop_ax' ? axArgs((s.args ?? {}) as Args, `steps[${i}]: `) : { ...((s.args ?? {}) as Args) }
    // Keys are settled here and values in the rehearsal below, for every step before the first one runs: a typo in
    // step seven must not leave six done. What a ref, a shot or a generation stands for is read when its step runs,
    // on the desktop the step before it left.
    // The wait for a new window may ride in the arguments of the step that waits: it is the batch's, not the tool's.
    const { waitMs, ...own } = input
    strictArgs(s.tool, isOpened(input.window) ? own : input, `steps[${i}]: `)
    if (s.tool === 'desktop_window') oneWindowChange(own, `steps[${i}]: `)
    if (s.waitMs !== undefined && !isOpened(input.window) && !waitsForBound(steps, input.window)) throw bad(`steps[${i}]: waitMs on a step is the wait for window "$new" or "$opened", which this step does not ask for${Object.hasOwn(TOOLS.find(t => t.name === s.tool)?.inputSchema.properties ?? {}, 'waitMs') ? '. A wait for a match or a listing goes in args' : ''}`)
    const expectations = [input.expect, s.expect, i === lastAct ? args.expect : undefined].filter(v => v !== undefined)
    if (expectations.length) {
      if (!isMutation(s.tool) || expectations.length > 1) throw bad(`steps[${i}]: use one expect on an act or intent`)
      validateExpectation(expectations[0])
      input.expect = expectations[0]
    }
    if (isOpened(input.window)) {
      if (anchor < 0 || !['desktop_ax', 'desktop_look', 'desktop_read_text', 'desktop_decide', 'desktop_window', 'desktop_act', 'desktop_intent', 'desktop_vla'].includes(s.tool)) {
        throw bad(`steps[${i}]: $new needs a prior act or intent with a window number`)
      }
      if (s.waitMs !== undefined && input.waitMs !== undefined && s.waitMs !== input.waitMs) throw bad('conflicting window waits')
      input.waitMs = waitBudget(s.waitMs === undefined ? input.waitMs : s.waitMs)
      anchors.add(anchor)
    } else if (isMutation(s.tool)) anchor = i
    // Reject conflicting names before any input.
    return { tool: s.tool, args: s.tool === 'desktop_intent' ? intentArgs(input, `steps[${i}]: `) : input, requireEffect: wanted }
  })
  // What the named steps of the batch are asked for by the steps after them: checked here, before any step runs.
  const bound = boundSteps(runtime, steps, calls, args.holdForeground === true)
  if (args.holdForeground !== undefined && typeof args.holdForeground !== 'boolean') throw bad('holdForeground must be boolean')
  let focusWindow: number | undefined
  if (args.holdForeground) {
    const target = calls.find(c => ['desktop_act', 'desktop_intent', 'desktop_ax', 'desktop_look', 'desktop_read_text', 'desktop_decide', 'desktop_window', 'desktop_vla'].includes(c.tool))
    if (!target) throw bad('holdForeground needs a step targeting a native window')
    focusWindow = windowOf(target.args)
    for (const { tool, args: input } of calls) {
      // A release that names no window gives back both.
      if (tool === 'desktop_lease' && input.action === 'release' && (input.window === undefined || input.window === null || input.window === 'foreground' || Number(input.window) === focusWindow)) {
        throw bad('Cannot release the held foreground or target window during the batch')
      }
      if (tool === 'desktop_act' && Number(input.window) === focusWindow && (input.act === 'keys' || input.act === 'type')) {
        input.method ??= 'foreground'
      }
    }
  }
  for (const [i, call] of calls.entries()) {
    // What a step binds is not known yet either, and stands in by its type.
    if (bound?.binds(i)) { await rehearse(runtime, call.tool, bound.rehearsed(i, call.tool, call.args), `steps[${i}]: `); continue }
    // A window that is not there yet stands in as any window, and its wait is the batch's unless a read waits for a match.
    const { waitMs, ...own } = call.args
    const args = !isOpened(call.args.window) ? call.args : { ...(call.tool === 'desktop_ax' && (own.exactName || own.query || own.role) ? call.args : own), window: 1 }
    await rehearse(runtime, call.tool, args, `steps[${i}]: `)
  }
  // A read or a step in another window does not remove the dependency, and neither does a step in this window
  // that leaves the keyboard where it is. The next step in this window that writes keyboard focus itself decides,
  // or a click or a press before the keys that is seen to take the keyboard (takesKeysOver).
  // For each window, how the keys that come next in it and name no element are written (unaimedKeys).
  const keyboardNext = new Map<number | '$new', Unaimed>()
  // The steps that keys naming no element follow in their window and that have to be seen to do what they are
  // for, each with what it is: a click or a press, by how it is aimed (a point, or an element), or a step whose job
  // is to open or select something (opensOrSelects). Those keys go wherever the keyboard is, and they were planned
  // for what such a step was to do. A click or a press meets its requirement, this rule's or the caller's, only
  // when it was seen at its target: one that had nothing to do when what it found is the keyboard where those keys
  // go, one that changed something when that is more than keyboard focus that moved, and one that left its control
  // closed not at all, whatever else was seen to change. A step that opens or selects meets it when it did what
  // it is for: it read back the state its verb names, or it was not seen to change nothing (effectMissed).
  const beforeKeys = new Map<object, BeforeKeys>()
  // Every step that such keys were planned on (answersForKeys), the ones above among them, with how the keys are
  // written. One that fails leaves the window and the keyboard as they were, so the keys are held back for it in
  // a batch told to go on as well.
  const keysAfter = new Map<object, Unaimed>()
  // A click or a press takes such keys over from the steps before it only by what it answers (takesKeysOver), so
  // the plan counts on none to place the keyboard: every step back to one that writes keyboard focus itself is
  // held to the rule. These are the held steps that a click or a press follows before their keys. Such a step has
  // not the last word on those keys, since the click after it may take them over. So what the rule has against
  // it, or that it failed in a batch told to go on, does not end the batch at the step: it is kept (`kept`) until
  // a later click or press is seen to take the keys over, and holds them back where none is.
  const clickFollows = new Set<object>()
  const clickNext = new Set<number | '$new'>()
  // What the caller wrote on a held step itself, before the rule's own requirement is put on it.
  const asked = new Map<object, true | 'changed'>()
  for (const call of calls.toReversed()) {
    if (call.tool !== 'desktop_act' && call.tool !== 'desktop_intent') continue
    const window = windowKey(call.args.window)
    const action = call.tool === 'desktop_act' ? call.args.act : call.args.verb
    const next = keyboardNext.get(window)
    const click = action === 'click' || action === 'press'
    if (next && (click || opensOrSelects(call.tool, action, call.args))) {
      beforeKeys.set(call, !click ? 'opens' : aimsByPoint(call.tool, call.args) ? 'point' : 'element')
      if (call.requireEffect === true || call.requireEffect === 'changed') asked.set(call, call.requireEffect)
      if (!call.args.expect && call.requireEffect === undefined) call.requireEffect = true
    }
    if (next && answersForKeys(call.tool, action, call.args)) keysAfter.set(call, next)
    if (clickNext.has(window) && (beforeKeys.has(call) || keysAfter.has(call))) clickFollows.add(call)
    const unaimed = unaimedKeys(call.tool, call.args)
    if (unaimed) { keyboardNext.set(window, unaimed); clickNext.delete(window) }
    // Keys that name no element go where the last step that placed the keyboard put it. A scroll, a value written
    // or a control opened between the click and the keys is not known to place it, so the keys are still the
    // click's to answer for. A step that writes keyboard focus itself ends the walk: the keys are that step's.
    else if (placesKeyboard(call.tool, action, call.args)) { keyboardNext.delete(window); clickNext.delete(window) }
    else if (next && click) clickNext.add(window)
  }
  const unverified: number[] = []
  // What a held step that a click or a press follows did not show, by window: the first such step since a click
  // or a press was last seen to take the keyboard there. `missed` is what the rule for keys that name no element
  // has against a step that was delivered. It is absent for a step that failed in a batch told to go on.
  const kept = new Map<number | '$new', { step: number; missed?: ScreenRefusal }>()
  const results: BatchStepResult[] = []
  let failedAt: number | undefined
  let tookFocus: boolean | null = null
  let focusError: BatchResult['error']
  let guardError: BatchResult['error']
  const guardChecks: Omit<BatchGuardCheck, 'axText'>[] = []
  const guardAxByWindow = new Map<number, string>()
  const summarizeStep = (tool: string, stepArgs: Args): string => {
    const kind = tool === 'desktop_act' ? String(stepArgs.act ?? '') : tool === 'desktop_intent' ? String(stepArgs.verb ?? stepArgs.intent ?? '') : ''
    const target = typeof stepArgs.target === 'string' ? stepArgs.target : isObject(stepArgs.target) ? JSON.stringify(stepArgs.target) : undefined
    return [tool, kind, target ? `target=${target.slice(0, 80)}` : undefined].filter(Boolean).join(' ')
  }
  let focusRestored: boolean | undefined
  let focusNote: string | undefined
  let verification: Verification | undefined
  // For the picture asked of the batch: the window its last act or intent step went to, and the picture the last
  // step that ran took for itself, when that step was an act or intent that has one. A batch that asks for none
  // keeps neither.
  const pictured = args.afterShot === true
  // What changed, asked of the batch, or by the host for every call that does not say: one block when the batch has
  // ended, of the same window. The windows are listed now, to tell then which ones the batch opened. With no act or
  // intent step there is no window to say it of, and the host's wish asks for nothing.
  const asksBlock = args.changed ?? runtime.changed === true
  const block = await runtime.session.watchChanged(runtime.caller, { changed: lastAct < 0 && asksBlock === true ? false : asksBlock, changedBytes: args.changedBytes, changedMs: args.changedMs })
  const batchShot: { window?: number } | undefined = pictured || block ? {} : undefined
  let own: AfterShot | undefined
  let afterShot: AfterShot | undefined
  let ownBlock: Changed | undefined
  let resolveOpened: Awaited<ReturnType<DesktopSession['watchOpened']>> | undefined
  // One foreground hold for the whole batch: a step that needs the foreground takes it and the next step keeps it, so
  // focus does not go back to the previous app (and close a context menu) between steps. Given back once at the end.
  await runtime.session.withForegroundHold(runtime.caller, async (beforeStep, taken) => {
    tookFocus = taken
    for (const [i, call] of calls.entries()) {
      // A step whose expect a stop kept from being checked ends the batch, also one that was told to go on: its
      // input went, and the steps after it were planned for what it was to do, as after a check that could not be
      // made. The step says so itself (`expect: "not_checked"`).
      const before = results.at(-1)?.result
      if (isObject(before) && isObject(before.error) && isObject(before.error.detail) && before.error.detail.expect === 'not_checked') break
      // The client cancelled this call: the steps it had left are not run, reads and waits included.
      if (cancelled?.aborted) break
      const t0 = Date.now()
      let entry: BatchStepResult
      // Whether the step's tool was called. An act or an intent says what it sent itself. One that is refused here
      // before that (the window it was to act in never opened, the hold on the foreground was lost) sent nothing.
      let called = false
      // This step's keys, where the rule for keys that name no element refused them for a step before them.
      let refused: Unaimed | undefined
      try {
        // A stop that has reached this batch (the helper told of it, or a step was refused for it) holds every step
        // after it that would change something, re-armed or not and in a batch told to go on as well: the person
        // stopped what was under way, and a step that takes its lease anew would go on with it. The step is refused
        // as that stop before anything of it is asked or sent, and the ones that only read go on. A batch that
        // holds the foreground asks its own leases before every step (beforeStep), which a stop ended for good.
        const stop = focusWindow === undefined && stopHolds(call.tool, call.args) ? stopHeard(results.some(refusedForStop)) : undefined
        if (stop) throw stop
        await beforeStep()
        // Keys that name no element, in a window where a step before them is kept: no click or press since was seen
        // to take the keyboard, so they are not sent and the batch ends, told to go on or not. Every step before
        // them has run and says in its own entry what it did. This is asked after whatever else holds a step back
        // before anything of it is sent, so a batch that lost its hold on the foreground says that first.
        const blind = unaimedKeys(call.tool, call.args)
        const waiting = blind ? kept.get(windowKey(call.args.window)) : undefined
        if (blind && waiting?.missed) {
          // The step was delivered and not seen to do what it was for: the refusal is the keys' own.
          refused = blind
          throw keysKept(i, blind, waiting.step, waiting.missed)
        }
        if (blind && waiting) {
          // The step failed, and its own error is where a caller reads that the keys were held, as where the batch
          // ends at the step itself.
          const failed = results[waiting.step]!
          const said = failed.error ?? (isObject(failed.result) && isObject(failed.result.error) ? failed.result.error as NonNullable<BatchStepResult['error']> : undefined)
          if (said) failed.error = { ...said, message: `${said.message.replace(/\.\s*$/, '')}. ${keysHeld(waiting.step, blind, i)}`, detail: { ...said.detail, keysHeld: true } }
          break
        }
        const input = { ...call.args }
        // The host's wish for what changed is met by the batch, once, at its end: a step makes a block of its own
        // only where its args ask for one.
        if (runtime.changed === true && isMutation(call.tool) && input.changed === undefined) input.changed = false
        let resolved: number | undefined
        // A bound window is a number from here on, as one that was written is: for the watch below and for the step.
        if (bound) await bound.window(i, call.tool, input, focusWindow)
        if (anchors.has(i)) {
          resolveOpened = undefined
          resolveOpened = await runtime.session.watchOpened(runtime.caller, windowOf(input), {
            foreground: input.method === 'foreground' || input.strategy === 'foreground', sensitive: input.sensitive === true,
          })
        }
        if (isOpened(input.window)) {
          if (!resolveOpened) throw bad('The opening step failed')
          const took: { bindingMs?: number } = {}
          const child = await resolveOpened(waitBudget(input.waitMs), took)
          input.window = resolved = child.window
          if (call.tool === 'desktop_act') {
            if (input.generation !== undefined && input.generation !== child.generation) throw new ScreenRefusal('stale_generation', 'Unexpected window generation')
            // An act on a page takes none: it is the helper's act that is held to the window as it was bound.
            if (!(toPage(input) || input.act === 'dialog')) input.generation = child.generation
          }
          if (call.tool !== 'desktop_ax' || !(input.exactName || input.query || input.role || input.gone)) delete input.waitMs
          else input.waitMs = Math.max(0, waitBudget(input.waitMs) - (Date.now() - t0))
          // A wait that goes on in the window is counted from when the window showed. Binding it (watching that it
          // stays, then taking it) is the batch's time, not the match's, so what the line above took off for it is
          // given back.
          if (input.waitMs !== undefined) input.waitMs = Math.max(0, waitBudget(call.args.waitMs) - Math.max(0, Date.now() - t0 - (took.bindingMs ?? 0)))
        }
        // A bound target and text, read in the window the step has by now. Then the watch for what a named act opens.
        if (bound) await bound.rest(i, input, anchors.has(i) ? resolveOpened : undefined)
        if (guard && isMutation(call.tool) && i < calls.length - 1 && typeof input.window === 'number' && !guardAxByWindow.has(input.window)) {
          try {
            const baseline = await runtime.session.ax(runtime.caller, { window: input.window, fresh: true, maxBytes: 16 * 1024 })
            guardAxByWindow.set(input.window, baseline.text)
          } catch { /* baseline AX diff is best-effort; checkBatchGuard still reads fresh AX after the step */ }
        }
        called = true
        // Only the session knows whether a step got far enough for a picture.
        const result = await callTool(runtime, call.tool, input, cancelled, batchShot)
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
          const state = stateRead(call.tool, call.args, result)
          const rule = beforeKeys.get(call), wrote = asked.get(call)
          let missed = intercepted
            ? new ScreenRefusal('no_effect', `steps[${i}] went to another window. Check blockedBy before continuing.`, { detail: { step: i, blockedBy: intercepted } })
            : call.requireEffect ? effectMissed(i, result, call.requireEffect, state, rule, keysAfter.get(call), call.args.button === 'right', contextClick(call.args)) : undefined
          // The keyboard in the element acted on answers for the keys after the step. What the caller wrote on the
          // step itself is still held against it, as on a step with no keys after it.
          if (!missed && wrote && keyboardOf(result) === 'target') missed = effectMissed(i, result, wrote, state)
          // A held step that a click or a press follows before its keys: what the rule has against it is kept
          // for those keys and the batch goes on, since that click may take them over. What the caller wrote on
          // the step itself ends the batch here, in the words of a step with no keys after it.
          let waits = false
          if (missed && !intercepted && rule && clickFollows.has(call)) {
            const plain = wrote ? effectMissed(i, result, wrote, state) : undefined
            if (plain) missed = plain
            else {
              if (!kept.has(windowKey(call.args.window))) kept.set(windowKey(call.args.window), { step: i, missed })
              missed = undefined
              waits = true
            }
          }
          // A click or a press that was seen to take the keyboard answers for the keys after it from here on:
          // nothing kept from the steps before it holds them back.
          if (!missed && !waits && rule && rule !== 'opens' && takesKeysOver(result, call.args.button === 'right')) kept.delete(windowKey(call.args.window))
          if (missed) entry = { ...entry, ok: false, error: missed.toJSON() }
          // A click that left its control closed is listed whatever else was seen to change: that does not show
          // that the click did what it was sent for. So is a choice that its control did not read back.
          else if (!verified && (state ? !state.reached : leftClosed(result) || choiceUnread(result) || (effectOf(result) !== 'changed' && !saidAlready(result)))) unverified.push(i)
          if (entry.ok && args.compact === true && call.tool === 'desktop_act' && isObject(result)) {
            // Where the time went goes with the raw data: the step says how long it took (ms) either way.
            const { raw, timing, ...receipt } = result
            entry.result = saidOnce(receipt)
          }
        }
        // A gone wait that never saw what it waited for answers all the same, and the steps after it run. The step
        // is listed: that the thing came and went is not something this wait saw.
        if (entry.ok && isObject(result) && result.neverSeen === true) unverified.push(i)
      } catch (error) {
        if (!called && isMutation(call.tool) && error instanceof ScreenRefusal) error.sent ??= false
        entry = { tool: call.tool, ok: false, ms: Date.now() - t0, error: error instanceof ScreenRefusal ? error.toJSON() : { code: 'failed', message: error instanceof Error ? error.message : String(error) } }
      }
      // The entry says what the step's bindings stood for, and a named step that succeeded is kept for those after it.
      if (bound) entry = bound.done(i, entry)
      if (!entry.ok) entry = await blockerOnFailedStep(runtime, entry, call.args.window)
      if (!entry.ok && anchors.has(i)) resolveOpened = undefined
      // The hold has a limit. The step it ended is named, so the caller knows where to pick the work up.
      const failure = entry.ok ? undefined : entry.error ?? (isObject(entry.result) && isObject(entry.result.error) ? entry.result.error as NonNullable<BatchStepResult['error']> : undefined)
      if (failure?.detail?.reason === 'foreground_limit') {
        entry.error = { ...failure, message: `This batch held the foreground for its limit of ${Math.round(Number(failure.detail.heldMs) / 1000)} s, which ended it at steps[${i}], and the foreground has been given back. Split the batch: look at what steps[${i}] left, then run it and the steps after it in another`, detail: { ...failure.detail, step: i } }
      }
      // continueOnError is for a step that did nothing. One whose reply was lost may have run, and one whose check
      // could not be made, whose value went into another field, or that names keys it sent before it was refused,
      // did run: the steps after it were planned for a window it may have changed, so the batch ends there, and the
      // step's error says what to read. It ends as well at a failed step that keys naming no element were planned
      // on (one that was to put the keyboard somewhere, or to open or select something), whatever that step sent:
      // with nothing sent the window is as it was, which is not what those keys were written for. They are held
      // back in this mode as in the other, and here the step's error says so, with the ways to write the batch so
      // that they go.
      const went = !entry.ok && inputWent(entry)
      const planned = entry.ok ? undefined : keysAfter.get(call)
      // A failed step that a click or a press follows before those keys does not end a batch told to go on: that
      // click may take the keys over. The failure is kept for them, and they are held back where no click does.
      const follows = !!planned && !went && args.continueOnError === true && clickFollows.has(call)
      if (follows && !kept.has(windowKey(call.args.window))) kept.set(windowKey(call.args.window), { step: i })
      // The keys that are held back where the batch ends at this step: those planned on it, unless the batch goes
      // on to such a click, and the step's own where the rule refused them.
      const held = follows ? undefined : planned ?? refused
      const told = entry.error ?? failure
      if (held && told && !went && args.continueOnError === true && told.detail?.reason !== 'click_unseen') {
        entry.error = { ...told, message: `${told.message.replace(/\.\s*$/, '')}. ${keysHeld(i, held)}`, detail: { ...told.detail, keysHeld: true } }
      }
      results.push(entry)
      if (pictured) own = isMutation(call.tool) ? ownAfterShot(entry) : undefined
      if (block) ownBlock = isMutation(call.tool) ? ownChanged(entry) : undefined
      if (!entry.ok) { failedAt ??= i; if (args.continueOnError !== true || went || held) break }
      if (guard && entry.ok && isMutation(call.tool) && i < calls.length - 1 && !cancelled?.aborted) {
        const guardWin = typeof entry.window === 'number' ? entry.window : (typeof call.args.window === 'number' ? call.args.window : undefined)
        if (guardWin !== undefined) {
          try {
            const nextCall = calls[i + 1]!
            const checked = await runtime.session.checkBatchGuard(runtime.caller, {
              window: guardWin,
              ...(guard.goal ? { goal: guard.goal } : {}),
              completedStep: {
                index: i,
                tool: call.tool,
                summary: summarizeStep(call.tool, call.args),
                ...(isObject(entry.result) && typeof entry.result.effect === 'string' ? { effect: entry.result.effect } : {}),
              },
              nextStep: { index: i + 1, tool: nextCall.tool, summary: summarizeStep(nextCall.tool, nextCall.args) },
              ...(guardAxByWindow.has(guardWin) ? { previousAx: guardAxByWindow.get(guardWin) } : {}),
              ...(guard.visual !== undefined ? { visual: guard.visual } : {}),
              ...(guard.threshold !== undefined ? { threshold: guard.threshold } : {}),
              ...(guard.model ? { model: guard.model } : {}),
              ...(guard.localOnly !== undefined ? { localOnly: guard.localOnly } : {}),
              ...(guard.timeoutMs !== undefined ? { timeoutMs: guard.timeoutMs } : {}),
              ...(cancelled ? { signal: cancelled } : {}),
            })
            if (checked.axText !== undefined) guardAxByWindow.set(guardWin, checked.axText)
            const { axText: _axText, ...record } = checked
            guardChecks.push(record)
            if (checked.stale) {
              guardError = {
                code: checked.fenceStale ? 'inconclusive' : 'failed',
                message: checked.fenceStale
                  ? `Batch guard aborted before steps[${i + 1}]: window changed or stopped while guard check was in flight`
                  : `Batch guard aborted before steps[${i + 1}]: plan_stale=${checked.planStale?.toFixed(2) ?? 'unknown'} reached threshold ${checked.threshold}`,
                detail: {
                  reason: checked.fenceStale ? 'stale_decision' : 'plan_stale',
                  afterStep: i,
                  nextStep: i + 1,
                  ...(checked.stepDone !== undefined ? { stepDone: checked.stepDone } : {}),
                  ...(checked.planStale !== undefined ? { planStale: checked.planStale } : {}),
                  threshold: checked.threshold,
                },
              }
              break
            }
          } catch (error) {
            guardError = error instanceof ScreenRefusal
              ? error.toJSON()
              : { code: 'decision_unavailable', message: error instanceof Error ? error.message : String(error), detail: { reason: 'guard_failed', afterStep: i, nextStep: i + 1 } }
            break
          }
        }
      }
    }
    // The one picture asked of the batch, of the window its last act or intent went to, taken before a foreground
    // the batch holds is given back. Where the last step that ran took one for itself, that is this picture already
    // and none is added: so a session that takes one after every act adds none for a batch that ends with an act.
    if (pictured && batchShot?.window !== undefined && !cancelled?.aborted) afterShot = own ?? await runtime.session.lookAfter(runtime.caller, batchShot.window)
  }, restored => { ({ focusRestored, focusNote } = runtime.session.handback(runtime.caller, restored)) }, focusWindow).catch(error => {
    if (!(error instanceof InitialFocusRefusal)) throw error
    tookFocus = error.tookFocus
    focusError = error.toJSON()
  })
  // What changed is read last, once a foreground the batch held has been given back, so that it keeps no app in
  // front. Where the last step that ran made a block of its own, that is this one already: a second read would
  // be compared with the first and find nothing more.
  const changed = block && batchShot?.window !== undefined && !cancelled?.aborted ? ownBlock ?? await block(batchShot.window) : undefined
  // A batch that could not take the focus it was to hold ran no step: its own error says what is in the way.
  if (focusError && !namesBlocker(focusError)) focusError = naming(focusError, await lookForBlocker(runtime, focusWindow))
  // The client cancelled the call with steps still to run: the batch did not do what it was asked, though it may be
  // that no step of it failed. It is not ok then, and says why.
  const cut = cancelled?.aborted === true && results.length < calls.length
  return {
    ...(focusWindow !== undefined ? { tookFocus, focusRestored: focusRestored ?? null } : focusRestored !== undefined ? { focusRestored } : {}),
    ...(focusNote !== undefined ? { focusNote } : {}),
    ...(focusError || guardError ? { error: focusError ?? guardError } : {}),
    ...(verification ? { verification } : {}),
    ...(afterShot ? { afterShot } : {}),
    ...(changed ? { changed } : {}),
    ...(guardChecks.length ? { guardChecks } : {}),
    ok: !focusError && !guardError && failedAt === undefined, completed: results.filter(r => r.ok).length, total: calls.length,
    ...(cut ? { ok: false, cancelled: true } : {}),
    ...(unverified.length ? { unverified } : {}),
    ...(failedAt !== undefined ? { failedAt } : {}), ...(results.length < calls.length ? { stopped: true } : {}), results,
  }
}
const bad = (message: string): ScreenRefusal => new ScreenRefusal('bad_request', message)
/** The picture a step took for itself (`afterShot`): on its result, or in the detail of the refusal an act threw. */
function ownAfterShot(entry: BatchStepResult): AfterShot | undefined {
  const from = isObject(entry.result) ? entry.result.afterShot : entry.error?.detail?.afterShot
  return isObject(from) ? from as AfterShot : undefined
}
/** The block a step made for itself (`changed`): on its result, or in the detail of the refusal an act threw. */
function ownChanged(entry: BatchStepResult): Changed | undefined {
  const from = isObject(entry.result) ? entry.result.changed : entry.error?.detail?.changed
  return isObject(from) ? from as Changed : undefined
}

/** A window written as the one a named step opened, in a batch that names steps: a step may say how long to wait for it, as for "$new". */
const waitsForBound = (steps: readonly unknown[], window: unknown): boolean =>
  bindingForm(window)?.field === 'opened' && steps.some(step => isObject(step) && step.as !== undefined)

type OpenedWatch = Awaited<ReturnType<DesktopSession['watchOpened']>>
/** The bindings of a batch while it runs. Each method is for one place in runBatch, and is given the step's index. */
interface BoundSteps {
  /** Whether the step binds anything. */
  binds(i: number): boolean
  /** The step's arguments as they are checked before step one. */
  rehearsed(i: number, tool: string, args: Args): Args
  /** Puts the number of a bound window into the step's arguments, and keeps it for the step's entry. */
  window(i: number, tool: string, input: Args, focusWindow: number | undefined): Promise<void>
  /** Puts a bound target and text into the step's arguments, then watches for the window a named act opens. */
  rest(i: number, input: Args, watching: OpenedWatch | undefined): Promise<void>
  /** The step's entry with what was bound, once the step is over. */
  done(i: number, entry: BatchStepResult): BatchStepResult
}

/**
 * What a batch that names steps keeps of them, and gives the steps after them (bindings.ts has the four fields and
 * all that is refused before step one, which is refused here). Nothing for a batch that names no step.
 *
 * A bound value is put into the step's own arguments just before the step is called, and the call is the one a
 * caller would make with that value written out: the tool checks it, policy is asked for it and it is recorded
 * like any other. A binding that names nothing is refused before the call, so nothing was sent. Only a step that
 * succeeded is kept: one that failed gives the steps after it nothing.
 *
 * `value` is read then too: the match of the named search is read by its ref, a desktop_ax call like one a caller
 * makes, since a search says the element's own text only where its line was cut. A refused read refuses the step.
 *
 * `opened` is `$new` for a step by name. The watch for the new window is set just before the named act goes out,
 * with the act's own window, lease and policy class, and only where a later step asks for it. A step that the
 * batch watches for `$new` already shares that watch, so the two are one window.
 */
function boundSteps(runtime: Runtime, steps: readonly unknown[], calls: readonly { tool: string; args: Args }[], holdForeground: boolean): BoundSteps | undefined {
  const plan = planBindings(calls.map((call, i) => ({ tool: call.tool, args: call.args, as: (steps[i] as { as?: unknown }).as })), holdForeground)
  if (!plan) return undefined
  // How long each step that asks for an opened window waits for it: the step's own waitMs, as for "$new".
  const waits = new Map<number, number>()
  for (const [i, uses] of plan.uses) {
    if (uses.window?.field !== 'opened') continue
    try { waits.set(i, waitBudget((steps[i] as { waitMs?: unknown }).waitMs)) } catch (error) {
      throw error instanceof ScreenRefusal ? bad(`steps[${i}]: ${error.message}`) : error
    }
  }
  const named = new Set(plan.names.values())
  const kept = new Map<number, { window?: number; result: unknown }>()
  const watches = new Map<number, OpenedWatch>()
  const told = new Map<number, { window?: number; bound?: { target?: string; text?: string } }>()
  const numbered = (window: unknown): number | undefined => { try { return windowOf({ window }) } catch { return undefined } }
  /** The named step ran and did not succeed, which only a batch told to go on gets past. */
  const failed = (use: BindingUse): ScreenRefusal =>
    unbound(use, use.field === 'window' || use.field === 'opened' ? 'no_window' : 'stale_ref', 'failed', `names nothing: steps[${use.from}], which is named ${use.name}, did not succeed`)
  return {
    binds: i => plan.uses.has(i),
    rehearsed(i, tool, args) {
      const stood = standIn(args, plan.uses.get(i)!)
      if (!isOpened(stood.window)) return stood
      // A step in "$new" that binds its target or text: its window stands in as it does for any step there.
      const { waitMs, ...own } = stood
      return { ...(tool === 'desktop_ax' && (own.exactName || own.query || own.role) ? stood : own), window: 1 }
    },
    async window(i, tool, input, focusWindow) {
      const use = plan.uses.get(i)?.window
      if (!use) return
      if (use.field === 'opened') {
        const watch = watches.get(use.from)
        if (!watch) throw failed(use)
        const child = await watch(waits.get(i))
        input.window = child.window
        // As for "$new": the helper's act is held to the window as it was bound, and an act on a page takes no generation.
        if (tool === 'desktop_act') {
          if (input.generation !== undefined && input.generation !== child.generation) throw new ScreenRefusal('stale_generation', 'Unexpected window generation')
          if (!(toPage(input) || input.act === 'dialog')) input.generation = child.generation
        }
      } else {
        const source = kept.get(use.from), from = calls[use.from]!.tool
        if (!source) throw failed(use)
        const window = from === 'desktop_windows' ? windowOfListing(use, source.result) : from === 'desktop_open' ? windowOfOpen(use, source.result) : source.window
        if (window === undefined) throw failed(use)
        input.window = window
      }
      const window = input.window as number
      told.set(i, { window })
      // Under a held foreground, keys and text in the held window go there in front, as they do when its number is written.
      if (focusWindow !== undefined && window === focusWindow && tool === 'desktop_act' && (input.act === 'keys' || input.act === 'type')) input.method ??= 'foreground'
    },
    async rest(i, input, watching) {
      const uses = plan.uses.get(i), said: { target?: string; text?: string } = {}
      if (uses?.target) {
        const source = kept.get(uses.target.from)
        if (!source) throw failed(uses.target)
        const ref = refOfRead(uses.target, source.result)
        // A ref means something in the window it was read in, and in no other.
        if (source.window !== numbered(input.window)) {
          throw unbound(uses.target, 'stale_ref', 'other_window', `was read in window ${source.window} (steps[${uses.target.from}]) and this step is in window ${String(input.window)}: a ref belongs to the window it was read in`)
        }
        said.target = input.target = `ref:${ref}`
      }
      if (uses?.text) {
        const source = kept.get(uses.text.from)
        if (!source) throw failed(uses.text)
        const use = uses.text, ref = refOfRead(use, source.result)
        // A search says of its match a line, and the element's own text only where that line was cut. So the value
        // is read from the match by its ref, as a caller reads it: a read like any other for policy and the audit.
        // A fresh one: the helper keeps a read for a few seconds, and a value is written as it is now.
        const read = await callTool(runtime, 'desktop_ax', { window: source.window, ref, maxBytes: MAX_BOUND_TEXT_BYTES, fresh: true }).catch(error => {
          throw error instanceof ScreenRefusal ? unreadValue(use, ref, error) : error
        })
        said.text = input.text = valueOfRead(use, ref, read)
      }
      if (said.target !== undefined || said.text !== undefined) told.set(i, { ...told.get(i), bound: said })
      if (plan.openers.has(i)) {
        watches.set(i, watching ?? await runtime.session.watchOpened(runtime.caller, windowOf(input), {
          foreground: input.method === 'foreground' || input.strategy === 'foreground', sensitive: input.sensitive === true,
        }))
      }
    },
    done(i, entry) {
      const said = told.get(i)
      let out = entry
      if (said) {
        const { tool, window, ok, ms, ...rest } = entry
        const at = window ?? said.window
        out = { tool, ...(at !== undefined ? { window: at } : {}), ok, ms, ...(said.bound ? { bound: said.bound } : {}), ...rest }
      }
      if (named.has(i)) {
        if (out.ok) kept.set(i, { window: out.window ?? numbered(calls[i]!.args.window), result: out.result })
        else watches.delete(i)
      }
      return out
    },
  }
}

/**
 * The image blocks for a batch's look steps, as a desktop_look on its own attaches its image: a model that cannot
 * open a file has no use for a path. A look step that succeeded and did not say `image: false` has one, and so has
 * a desktop_windows step that oriented with `look`: its picture is the look of its block. From the
 * newest back, a picture is attached while the batch has fewer than MAX_BATCH_IMAGES and the reply with it stays
 * within MAX_BATCH_REPLY_BYTES; the newest is attached whatever its size, as a look alone would send it. The blocks
 * are in step order, each after a line naming its step and shot. `omitted` has the steps whose picture was left out
 * for the cap, because its file could not be read, or because a later look wrote over its file: what the file holds
 * then is the later step's picture, whether or not that step attaches it, and it never goes out under the earlier
 * step's line.
 */
async function batchImages(args: Args, batch: BatchResult, structured: boolean): Promise<{ content: unknown[]; omitted: number[] }> {
  const steps: unknown[] = Array.isArray(args.steps) ? args.steps : []
  const attached: { step: number; shot: unknown; data: Buffer }[] = [], omitted: number[] = []
  // The files later looks wrote, by what they are and not by how they were spelled.
  const written = new Set<string>()
  // Count the escaped text and any structured copy. The rest is for imagesOmitted and the envelope.
  const text = JSON.stringify(batch)
  let room = MAX_BATCH_REPLY_BYTES - Buffer.byteLength(JSON.stringify(text)) - (structured ? Buffer.byteLength(text) : 0) - 2048
  // A picture in base64, its block and the line naming it.
  const cost = (bytes: number): number => Math.ceil(bytes / 3) * 4 + 128
  for (let i = batch.results.length - 1; i >= 0; i--) {
    const entry = batch.results[i]!, step = steps[i]
    const look = entry.tool === 'desktop_windows' ? (isObject(entry.result) && isObject(entry.result.orient) ? entry.result.orient.look : undefined) : entry.result
    if ((entry.tool !== 'desktop_look' && entry.tool !== 'desktop_windows') || !entry.ok || !isObject(look) || typeof look.path !== 'string') continue
    const wanted = !(isObject(step) && isObject(step.args) && step.args.image === false)
    let data: Buffer | undefined
    try {
      const file = await stat(look.path), id = `${file.dev}:${file.ino}`
      const overwritten = written.has(id)
      written.add(id)
      const fits = !attached.length || (attached.length < MAX_BATCH_IMAGES && cost(file.size) <= room)
      if (wanted && fits && !overwritten) data = await readFile(look.path)
    } catch { /* A file that cannot be read is left out like the others. Its path is still in the text. */ }
    if (!wanted) continue
    if (!data) { omitted.unshift(i); continue }
    room -= cost(data.length)
    attached.unshift({ step: i, shot: look.shot, data })
  }
  return { content: attached.flatMap(a => [{ type: 'text', text: `steps[${a.step}] ${String(a.shot)}` }, { type: 'image', data: a.data.toString('base64'), mimeType: 'image/jpeg' }]), omitted }
}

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
/** What such a step read was a text field that has the keyboard: `focused` beside `already`. Keys that name no target go there. */
const hasKeyboard = (result: unknown): boolean => isObject(result) && (result.focused === true || (isObject(result.detail) && result.detail.focused === true))
/**
 * The click was delivered and its control still reads closed: `stillClosed` on an act result, `detail.stillClosed`
 * on an intent's. The helper says it beside any effect: `changed` when something else in the window was seen to
 * change during its watch, which can be anything that painted there, and `unknown` when nothing was.
 */
const leftClosed = (result: unknown): boolean => isObject(result) && (result.stillClosed === true || (isObject(result.detail) && result.detail.stillClosed === true))
/**
 * The step chose an option and its control did not read the option back as chosen: `choice.verified` false on an
 * act result, `detail.verified` false on an intent's. `changed` can stand beside it for a list that went away on
 * the press, and that is one look: it does not show that the choice was taken.
 */
const choiceUnread = (result: unknown): boolean => isObject(result) && ((isObject(result.choice) && result.choice.verified === false) ||
  (isObject(result.detail) && result.detail.verified === false))
/** The state each state verb is for, under the name its reply reads it back by. `clear` reads none back. */
const VERB_STATE: Record<string, readonly [field: string, want: boolean]> = {
  check: ['checked', true], uncheck: ['checked', false], expand: ['expanded', true], collapse: ['expanded', false],
  select: ['selected', true], scroll_to: ['visible', true],
}
interface StateRead { verb: string; field: string; got: boolean; reached: boolean }
/** The name of an action as the helper reads it: any case, with a hyphen or a space for the underscore. */
const verbOf = (name: unknown): string | undefined => typeof name === 'string' ? name.toLowerCase().replace(/[- ]/g, '_') : undefined
/** What a state verb step read back, beside what its verb is for. Nothing for any other step, or a reply with no such state. */
function stateRead(tool: string, args: Args, result: unknown): StateRead | undefined {
  const verb = tool === 'desktop_act' && args.act === 'action' ? verbOf(args.name) : undefined
  if (verb === undefined || !Object.hasOwn(VERB_STATE, verb) || !isObject(result)) return undefined
  const [field, want] = VERB_STATE[verb]!
  const got = result[field]
  return typeof got === 'boolean' ? { verb, field, got, reached: got === want } : undefined
}
/** What an act's verdict rests on: `basis` on an act result, `detail.basis` on an intent's. Nothing where the reply names none. */
function basisOf(result: unknown): string[] | undefined {
  const r = result as { basis?: unknown; detail?: { basis?: unknown } } | null
  const basis = r?.basis ?? r?.detail?.basis
  return Array.isArray(basis) ? basis.filter((kind): kind is string => typeof kind === 'string') : undefined
}
/** Whether a window above the app came up during the step: `chromeOpened` on an act result, `detail.chromeOpened` on an intent's. */
function cameUp(result: unknown): boolean {
  const r = result as { chromeOpened?: unknown; detail?: { chromeOpened?: unknown } } | null
  const opened = r?.chromeOpened ?? r?.detail?.chromeOpened
  return Array.isArray(opened) && opened.length > 0
}
/** The ways of a click that the app answers itself: a press through accessibility, and the key of a control in a page. */
const PRESSED: ReadonlySet<string> = new Set(['ax', 'ax_focus_key'])
/**
 * Where the app said its keyboard was once a click, a press or a focus act had settled, set against the element
 * acted on: `keyboard` on an act result, `detail.keyboard` on an intent's. `target` is that element, a place to
 * type, with the keyboard in it. `elsewhere` and `none` are another element and no element. Nothing where the
 * helper had no word on it.
 */
function keyboardOf(result: unknown): string | undefined {
  const r = result as { keyboard?: unknown; detail?: { keyboard?: unknown } } | null
  const word = r?.keyboard ?? r?.detail?.keyboard
  return typeof word === 'string' ? word : undefined
}
/**
 * Whether the app named a menu of the window as open after a click with the right button or with Control held:
 * `contextMenu` on an act result, `detail.contextMenu` on an intent's. Nothing where the helper did not ask.
 */
function contextMenuOf(result: unknown): boolean | undefined {
  const r = result as { contextMenu?: unknown; detail?: { contextMenu?: unknown } } | null
  const menu = r?.contextMenu ?? r?.detail?.contextMenu
  return typeof menu === 'boolean' ? menu : undefined
}
/**
 * Whether the reply says that the app answered where its keyboard focus is on one side of a pointer click and not
 * on the other, where the picture read the same: `focusUnread` on an act result, `detail.focusUnread` on an
 * intent's. The helper calls such a click `unknown` with `focus` as what that rests on, as it does a click whose
 * watch ended with the keyboard on its control, and this is what tells the two apart.
 */
const focusUnread = (result: unknown): boolean => isObject(result) && (result.focusUnread === true || (isObject(result.detail) && result.detail.focusUnread === true))
/** Whether a click or a press asks for a context menu: the right button, or the left one with Control held. */
const contextClick = (args: Args): boolean => args.button === 'right' || (Array.isArray(args.mods) && args.mods.some(mod => mod === 'ctrl' || mod === 'control'))
/**
 * The ways of a click or a press that put the keyboard where it lands, as far as the way alone says: a pointer
 * click (as window events, with the real pointer, in a page over DevTools, by a pointer model, and an intent's
 * routes for those) and keyboard focus written to the control before its key. A press through accessibility
 * (`ax`) is none: the app answers it, and neither a pointer click nor a focus write goes with it. A way that no
 * helper says (`auto`, `unknown`) is none either.
 */
const PLACES: ReadonlySet<string> = new Set(['event', 'foreground', 'cdp', 'ax_focus_key', 'window_event', 'vla', 'vla+cdp', 'vla+foreground'])
/**
 * Whether a click or a press that was sent takes keys naming no element over from the steps before it, so that
 * nothing those steps failed to show holds the keys back. That is read from what the step answered, never from
 * its kind. Where the reply says where the app's keyboard is (keyboardOf), that decides, however the click went:
 * in the element acted on it does, and on another element or on none it does not, since a button pressed by a
 * pointer event leaves the keyboard where it was in most apps. Where the reply has no word on it (an older
 * helper, an app that did not answer, an element that is no place to type), a step that found its field with the
 * keyboard (`already` and `focused`) does, and any other goes by its way (PLACES): the helper's own word for an
 * intent too (`detail.methodUsed`), and its route (`backendUsed`) where the helper said none.
 *
 * A context click whose menu is up is asked before any of that: the menu has the keys, and the app goes on naming
 * the element it had focused while its menu is up, so the word on the keyboard says nothing of where they go. The
 * menu is up where the app names it (contextMenuOf) and, where the reply does not say so, after a click with the
 * right button (`right`) once a window came up above the app, which is how the click itself is read (effectMissed).
 */
function takesKeysOver(result: unknown, right = false): boolean {
  if (contextMenuOf(result) === true || (right && cameUp(result))) return true
  const word = keyboardOf(result)
  if (word !== undefined) return word === 'target'
  if (saidAlready(result) && hasKeyboard(result)) return true
  const r = result as { methodUsed?: unknown; backendUsed?: unknown; detail?: { methodUsed?: unknown } } | null
  const way = r?.methodUsed ?? r?.detail?.methodUsed ?? r?.backendUsed
  return typeof way === 'string' && PLACES.has(way)
}
/** How keys or text that name no element are written: with no target at all, or with a point in a window. */
type Unaimed = 'bare' | 'point'
/**
 * What a step is that such keys follow and that has to be seen to do what it is for: a click or a press, by how it
 * is aimed (a point, or an element), or a step whose job is to open or select something (opensOrSelects).
 */
type BeforeKeys = 'point' | 'element' | 'opens'
/**
 * Whether a step is keys or text that name no element, and how: a `type` or `keys` act with no target, or with a
 * point in a window (or a pixel of a picture of it). The helper sends both to whatever has the keyboard, and
 * clicks no point for them, so a point says nothing of where they go. A target of null is none, as everywhere
 * else. On a page (toPage) a point is clicked first, which is part of the act: those keys go where they were
 * aimed, and only the ones with no target go to whatever the page has in focus.
 */
function unaimedKeys(tool: string, args: Args): Unaimed | undefined {
  if (tool !== 'desktop_act' || (args.act !== 'type' && args.act !== 'keys')) return undefined
  if (!given(args, 'target')) return 'bare'
  return aimsByPoint(tool, args) && !toPage(args) ? 'point' : undefined
}
/** Such keys in the words of a refusal. */
const unaimedSaid = (keys: Unaimed): string => keys === 'point' ? 'name a point and no element' : 'name no target'
/**
 * Whether a step of a batch puts the keyboard somewhere itself, so that keys naming no element after it go where
 * it put them and a click before it no longer answers for them. That is read from what the helper does for the
 * step, not from whether the step names a target: a step places the keyboard only if the helper writes keyboard
 * focus for it. So it is a focus on an element; text or keys for an element under method auto, event or
 * foreground, where the element is focused before the first key; text for an element under `method: "ax"` only
 * with `confirm`, for which the field is focused (without it the text is inserted through accessibility and no
 * focus is written); and on a page text or keys with a point, which is clicked first. A click or a press is none
 * by its kind: a press through accessibility writes no focus and sends no pointer click, and a pointer click on a
 * button leaves the keyboard where it was. It takes the keys over only by what it answers once it was sent
 * (takesKeysOver). Every other act and intent is not known to place it: a scroll, a drag, an action, a value written to a field
 * (`set_value`, and `set_field`, whose first route is that write), a menu command, a choice in a dropdown, the
 * answer to a page's dialog, a focus that names no element, which brings the window forward and moves nothing in
 * it, and text or keys with a point in a window, which are such keys themselves. `action` is the act's kind or the
 * intent's verb.
 */
function placesKeyboard(tool: string, action: unknown, args: Args): boolean {
  if (tool !== 'desktop_act' || !given(args, 'target')) return false
  const point = aimsByPoint(tool, args), page = toPage(args)
  // A page has no focus act, and the helper refuses one at a point.
  if (action === 'focus') return !point && !page
  if (action !== 'type' && action !== 'keys') return false
  // A page clicks the point first. An element is none of a page's: refs belong to the accessibility tree.
  if (page) return point
  if (point) return false
  return args.method !== 'ax' || (action === 'type' && args.confirm === true)
}
/**
 * Whether a step's job is to open or select something, or to put a control in a state: an `action` act, whatever
 * its name (a state verb, a dropdown brought to an option, an action of the element's own such as a press or a
 * menu shown), and the intents `choose` and `menu`. Keys naming no element after such a step were planned for what
 * it would leave, as they are after a click: arrow keys and a Return for a list that an `expand` was to open. So
 * it is held to the rule for a click or a press before such keys, read from what the step was to do and not from
 * its kind: it has to be seen to do it, and where it fails the keys are held back. It is not known to move the
 * keyboard, so it takes the keys over from no step before it. One action is none of this: `scroll_to` brings an
 * element into view and opens, selects and places nothing, so it is a scroll to this rule. `action` is the act's
 * kind or the intent's verb.
 */
const opensOrSelects = (tool: string, action: unknown, args: Args): boolean =>
  tool === 'desktop_intent' ? action === 'choose' || action === 'menu' : action === 'action' && verbOf(args.name) !== 'scroll_to'
/**
 * Whether keys naming no element after a step were planned on it, so that they are held back where it fails: a
 * click or a press; a step that places the keyboard (placesKeyboard); any other focus, text or keys with a target of their own that
 * are not such keys themselves (a focus at a point, which the helper refuses, and text for an element under
 * `method: "ax"`, which goes into the field with no focus written); a value written to a field (`set_value`,
 * `set_field`), which leaves the keyboard in its field where it goes by keys, and in a page, where the field is
 * pressed first; and a step that was to open or select something (opensOrSelects). Only a step that places the
 * keyboard takes the keys over from a click before it by its kind, and a click or a press by what it answers.
 * Where any of them fails the keys are held back for it all the same: a Return
 * after a field that took nothing is not pressed, and neither are arrow keys after a list that did not open.
 */
const answersForKeys = (tool: string, action: unknown, args: Args): boolean =>
  action === 'click' || action === 'press' || placesKeyboard(tool, action, args) || action === 'set_value' || action === 'set_field' || opensOrSelects(tool, action, args)
  || (tool === 'desktop_act' && (action === 'focus' || action === 'type' || action === 'keys') && given(args, 'target') && !unaimedKeys(tool, args))
/**
 * What a failed step says in a batch told to go on, when keys that name no element were planned on it: that they
 * were not sent, and the two ways to write the batch so that they are.
 */
const keysHeld = (step: number, keys: Unaimed, at?: number): string =>
  `The keys after steps[${step}] ${unaimedSaid(keys)}, so they go wherever the keyboard is. They were planned for what this step was to do, and it failed: they were not sent, and the batch ended ${at === undefined ? 'here' : `before them, at steps[${at}], since no click or press after this step was seen to take the keyboard`}, with continueOnError too. Give those keys the element they belong to as their target. Where they belong to none (a shortcut for the whole window, a view with nothing to name), send this step in a call of its own.`
/**
 * What keys that name no element answer where a step before them was delivered and not seen to do what it was
 * for, and no click or press after that step was seen to take the keyboard (`kept` in runBatch). The keys are not
 * sent, and the refusal is theirs: every step before them has run, and each says in its own entry what it did.
 * `plannedOn` is the detail of the stop that step would have answered with those keys straight after it.
 */
const keysKept = (step: number, keys: Unaimed, on: number, missed: ScreenRefusal): ScreenRefusal =>
  new ScreenRefusal('no_effect', `steps[${step}] was not sent: its keys ${unaimedSaid(keys)} and would go wherever the keyboard is. They were planned on steps[${on}], which was not seen to do what it was sent for, and no click or press after it was seen to take the keyboard. Every step before these keys has run, and each says in its own entry what it did. Look at the window, then send the keys in a call of their own, with the element they belong to as their target.`,
    { retryable: false, detail: { step, reason: 'click_unseen', keysHeld: true, plannedOn: { ...missed.detail } } })
/** Whether a click or press step is aimed by a point (a window point, or a pixel of a picture) and not by an element. */
function aimsByPoint(tool: string, args: Args): boolean {
  try {
    const aim = tool === 'desktop_intent' ? intentTargetOf(args.target) : actTargetOf(args.target)
    return isObject(aim) && (aim.point !== undefined || aim.shot !== undefined || aim.shotPoint !== undefined)
  } catch { return false }
}
/**
 * Why a step that was delivered does not meet its requirement, or nothing when it does. `keysNext`: keys that name
 * no element follow the step in its window, and it has to be seen to do what it is for. It says what the step is
 * (BeforeKeys), and `keys` how those keys are written. Every miss of such a step names `reason: "click_unseen"`,
 * since those keys are held back for it. For a click or a press three things are a miss there that are none
 * elsewhere, since it was to put the keyboard where the keys go: a step that only found its target selected, a
 * click that left its control closed, and a click of which nothing was seen to change at its target but keyboard
 * focus, if that, unless it named an element and was pressed through accessibility. A step that opens or selects
 * is not held to those: it moves no keyboard, and one that found its control already as it was to leave it has
 * done what it is for. `right`: the step is a click with the right button, whose menu is a window above the app.
 * `context`: it is that, or a click with Control held, so the keys after it were written for its menu.
 */
function effectMissed(step: number, result: unknown, required: true | 'changed', state?: StateRead, keysNext?: BeforeKeys, keys: Unaimed = 'bare', right = false, context = right): ScreenRefusal | undefined {
  const effect = effectOf(result) ?? 'unknown'
  const unseen = keysNext ? { reason: 'click_unseen' } : {}
  const click = keysNext === 'point' || keysNext === 'element'
  // The app names the element this click or press acted on, a place to type, as the one with its keyboard: the
  // keys after it go into that element, whatever else was or was not seen to change. That is what the rule asks
  // of the step, so nothing below is held against it, but for a control that still reads closed, which is no
  // place to type and says so of itself. A context click is not passed by it: the keys after it were written for
  // its menu, and with none up they would be typed into the field. It is held to what shows of its menu, below.
  if (click && !context && keyboardOf(result) === 'target' && !leftClosed(result)) return undefined
  const incidental = isObject(result) && (result.incidentalChange || (isObject(result.detail) && result.detail.incidentalChange))
  if (incidental) return new ScreenRefusal('no_effect', `steps[${step}] changed the title or chrome. Verify the target before continuing.`,
    { retryable: false, detail: { step, effect, ...unseen, incidentalChange: true } })
  // A state verb goes by the state it read back. The one it is for passes under either form, moved or not: a
  // scroll_to always asks the app, so an element that was in view answers no_effect and visible. The other one did
  // not do what the step was for, whatever moved: that is a miss under either form.
  if (state?.reached) return undefined
  const other = state?.reached === false
  const r = (result ?? {}) as { methodUsed?: unknown; backendUsed?: unknown; blockedBy?: unknown }
  const how = typeof r.methodUsed === 'string' ? r.methodUsed : typeof r.backendUsed === 'string' ? r.backendUsed : undefined
  // The app answered where its keyboard is on one side of this click and not on the other (focusUnread). The helper
  // calls the click unknown, and a click of unknown effect lets such keys follow. Not this one: nothing shows what
  // it did, its reply does not say that the keyboard is on what was clicked (that passed above), and the app may
  // still be at work on the click. The keys are held, as they were when such a click was read as focus that came
  // or went, or as nothing seen. The stop says what the reply has on the keyboard now, and no more than that. The
  // word is for a click the helper left unsettled: beside a change the reply names, the click is read by that.
  if (click && effect === 'unknown' && focusUnread(result)) {
    const word = keyboardOf(result)
    const now = word === 'elsewhere' ? ', and the app names another element as its keyboard focus now'
      : word === 'none' ? ', and the app says that nothing has its keyboard now' : ', or where the keyboard is now'
    return new ScreenRefusal('no_effect', `steps[${step}] was delivered${how ? ` by ${how}` : ''}, and the app answered where its keyboard is on one side of the click and not on the other: nothing shows what the click did${now}. The keys after it ${keys === 'point' ? unaimedSaid(keys) : 'have no target'} and were not sent: they would go wherever the keyboard is. Look at the window, then send them in a call of their own, with the element they belong to as their target.`,
      { retryable: false, detail: { step, effect, ...unseen, ...(basisOf(result) ? { basis: basisOf(result) } : {}), focusUnread: true, ...(how ? { methodUsed: how } : {}) } })
  }
  // The click was delivered and its control still reads closed. Whatever else was seen to change meanwhile does not
  // show that it opened, and keys that name no target are sent for what it was to open: a list that did not come
  // up leaves them to whatever has the keyboard. So before such keys the effect beside it does not count.
  const closed = !other && !!keysNext && leftClosed(result)
  if (!other) {
    // Nothing needed doing, and the helper read the state to know it: that is not a miss. For a click or a press
    // before keys that name no target it is one all the same, unless what was read is that the field has the
    // keyboard: a tab that was selected already says nothing of where the keys will go.
    if (saidAlready(result) && (!click || hasKeyboard(result))) return undefined
    // Those keys go wherever the keyboard is. A click at a point can be dropped by the app and still move the
    // keyboard: a grid can take it and keep the cell it had selected. So focus that moved, with nothing else
    // changed where the click landed, does not show that the keys would go where it was aimed, and what changed
    // elsewhere in the window does not either, beside that focus or alone: a caret that appears away from the
    // point, a panel that repaints. A reply that names nothing its verdict rests on is not held to this. That holds
    // for a click aimed by a point however it was sent, and for one that named an element and went to it as a
    // pointer event. An element pressed through accessibility is answered by the app, and the helper names focus
    // for it only when focus went somewhere else than that element.
    //
    // A window above the app that came or went is elsewhere too, unless it is what the click was for. The session
    // has marked every click whose verdict rests on such a window alone as incidental (clickEvidence), which ended
    // the step above, but for two: a right click, whose menu is such a window, and a click in system chrome, whose
    // panel is one. So a verdict that reaches this line resting on such a window and on nothing nearer than the
    // window's picture is one of those two, and the window is the click's own: the keys after it were written for
    // it. A right click is known by its button too. Its menu counts beside keyboard focus that moved as well, and
    // for it only a window that came up counts: one that went is no menu.
    //
    // A helper that asks the app for its open menu after a click with the right button or with Control held says
    // what it found (contextMenuOf). Where the app names a menu, that is taken before the button: the window is
    // the click's own. Where the read found none, nothing is taken from it: the read is one look at a bounded part
    // of what the app lists, so a menu can be up beside it, and a stop on its word would end a batch whose menu is
    // open. Such a reply is read by the button, as one with no word on the menu is, and as before.
    const basis = basisOf(result)
    const named = contextMenuOf(result) === true
    const own = basis !== undefined && basis.includes('chrome') && (named || (right ? cameUp(result) : basis.every(kind => ELSEWHERE.has(kind))))
    const at = basis?.filter(kind => kind === 'chrome' ? own : !ELSEWHERE.has(kind))
    if (click && !closed && effect === 'changed' && (keysNext === 'point' || !PRESSED.has(how ?? '')) && at !== undefined && at.every(kind => kind === 'focus')) {
      const seen = at.length ? 'keyboard focus moved'
        : basis?.includes('chrome') ? 'no window came up for it and what changed is elsewhere' : 'what changed is elsewhere in the window'
      return new ScreenRefusal('no_effect', `steps[${step}] was delivered${how ? ` by ${how}` : ''} and changed nothing where it clicked: ${seen}, which does not show that the click arrived. The keys after it ${keys === 'point' ? unaimedSaid(keys) : 'have no target'} and were not sent: they would go wherever the keyboard is. Look at the window, then send them in a call of their own, with the element they belong to as their target.`,
        { retryable: false, detail: { step, effect, ...unseen, basis: basisOf(result), ...(how ? { methodUsed: how } : {}) } })
    }
    if (!closed && (effect === 'changed' || (effect !== 'no_effect' && required !== 'changed'))) return undefined
  }
  const blind = !other && click && saidAlready(result)
  const message = other
    ? `steps[${step}] ran ${state.verb} and read back ${state.field}: ${state.got}. It did not reach the state it is for: look before sending it again.${keysNext ? ` The keys after it ${unaimedSaid(keys)} and were not sent: they would go wherever the keyboard is. Set requireEffect false on this step to let them follow.` : ''}`
    : blind
    ? `steps[${step}] changed nothing because its target was already selected, and the keys after it ${unaimedSaid(keys)}: nothing that was read says where the keyboard is, so they were not sent. Give those keys ${keys === 'point' ? 'an element as their target' : 'a target'}, or set requireEffect false on this step to send them as they are.`
    : closed
    ? `steps[${step}] was delivered${how ? ` by ${how}` : ''} and its control still reads closed${effect === 'changed' ? ': what else was seen to change does not show that it opened' : ''}. The keys after it ${unaimedSaid(keys)} and would go wherever the keyboard is. Look at the window first, or set requireEffect false on this step to let them follow.`
    : effect === 'no_effect'
    ? `steps[${step}] was delivered${how ? ` by ${how}` : ''} and changed nothing visible. Check the target before retrying with ${typeof r.backendUsed === 'string' ? 'strategy' : 'method'} foreground. Set requireEffect false for an already selected target.`
    : `steps[${step}] was delivered${how ? ` by ${how}` : ''} and nothing shows whether it changed anything, which requireEffect "changed" does not accept; look to check, or use requireEffect true to let it pass`
  // The step was delivered: nothing was seen to change, nothing shows what changed, its control still reads closed,
  // or a state verb read back the other state. The same call again would send its input a second time, so it is
  // never retryable. Nor is a press that found its target selected before keys with no target: the same batch would
  // stop at the same step.
  return new ScreenRefusal('no_effect', message, { retryable: false, detail: { step, effect, ...unseen, required: required === true ? 'not_no_effect' : 'changed', ...(other ? { [state.field]: state.got } : {}), ...(blind ? { already: true } : {}), ...(closed ? { stillClosed: true } : {}), ...(how ? { methodUsed: how } : {}), ...(r.blockedBy ? { blockedBy: r.blockedBy } : {}) } })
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
 * A page is read for this caller, and only where policy lets it read the page (DesktopSession.blocker). Where it is
 * not, none is named, which says nothing of that page: the last blocker told is forgotten all the same, so the
 * next one is said in full.
 */
async function lookForBlocker(runtime: Runtime, window: unknown): Promise<BlockerInfo | undefined> {
  let blocker: BlockerInfo | undefined
  let where: number | undefined
  try { where = windowOf({ window }) } catch { /* no window, or none that can be read: the desktop */ }
  try { blocker = await runtime.session.blocker(where, runtime.caller) } catch { /* nothing to add */ }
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
  // A step that its client's cancel ended says so, and is not looked at: the look asks the helper, and a call that
  // was cancelled asks it nothing more.
  if (entry.error?.detail?.reason === 'cancelled') return entry
  const blocker = await lookForBlocker(runtime, entry.window ?? window)
  if (!blocker) return entry
  return entry.error ? { ...entry, error: naming(entry.error, blocker) } : result ? { ...entry, result: { ...result, blocker } } : entry
}

const windowOf = (args: Args): number => {
  const w = typeof args.window === 'string' && /^-?\d+$/.test(args.window) ? Number(args.window) : args.window
  if (typeof w !== 'number' || !Number.isInteger(w)) throw bad('window must be a window number')
  return w
}
/** How long an act waits before its effect is read. The helper holds any wait to two seconds, so more is refused here, not cut short without a word. */
const settleOf = (value: unknown): number => {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 2000) throw bad('settleMs must be an integer from 0 to 2000')
  return value
}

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
const ACT_TARGET = [...POINT_AIM, 'exactName', 'name', 'text', 'role', 'in', 'within']
/**
 * The keys of each way to aim an act, in the order actTargetOf reads them: the first a target has is its aim. A
 * role alone is an aim only where nothing else is, so it comes last.
 */
const ACT_AIMS = [['exactName', 'role', 'in', 'within'], ['name', 'role', 'in', 'within'], ['text', 'role', 'in', 'within'], ['ref'], ['point'], ['shotPoint'], ['shot', 'x', 'y'], ['x', 'y'], ['role', 'in', 'within']]
const INTENT_TARGET = ['ref', 'role', 'name', 'exactName', 'text', 'within', 'selector', 'point', 'shotPoint', 'description', 'shot', 'x', 'y']
const REGION = ['x', 'y', 'width', 'height', 'w', 'h']
const CROP = [...REGION, 'shot']
const NO_PROGRESS = Object.keys(VLA_CONTROLS.noProgress.properties)

/**
 * Refuses a key a target does not take, in it and in the point or shot point it holds. A suggestion is made only
 * where taking it gives a target: beside an aim, only that aim's own keys. An act and an intent take a name in the
 * same two ways, and they differ: exactName is the whole label, and name also fits a label that only holds the words.
 */
function targetKeys(value: unknown, what: string, accepted: readonly string[]): void {
  if (!isObject(value)) return
  const aim = accepted === INTENT_TARGET ? undefined : ACT_AIMS.find(keys => accepted.includes(keys[0]!) && value[keys[0]!] !== undefined)
  refuseUnknownKeys(what, value, accepted, {}, aim ?? accepted)
  if (isObject(value.point)) refuseUnknownKeys(`${what}.point`, value.point, ['x', 'y'])
  if (isObject(value.shotPoint)) refuseUnknownKeys(`${what}.shotPoint`, value.shotPoint, ['shot', 'x', 'y'])
}

/**
 * A desktop_act target in either spelling, as the session takes it: `{ref}`, `{point: {x, y}}` or `{shot, x, y}`.
 * Strings are `ref:e12` (or a bare ref), `point:120,40` (or a bare `120,40`) and `shot:<id>:x,y`.
 *
 * A target (never `to` or a point of a path) is also an element by its name. `{exactName, role?}` or the string
 * `name:Go Back` is the whole label in the same case, as it always was here. `{name, role?}`, `{text, role?}`,
 * `{role}` or the string `text:back` are the words of a desktop_intent target, which fit a label or a value that
 * holds them. Either takes `in: "web"`. So the string `name:` is the exact name on an act and the words on an
 * intent: that spelling is older than the object, and what it presses is left as it was.
 */
function checkWithin(value: unknown, what: string): void {
  if (value === undefined) return
  if (typeof value === 'string') {
    if (!value.trim()) throw bad(`${what}.within must be a nonempty string or {ref?, role?, name?, text?}`)
    return
  }
  if (!isObject(value)) throw bad(`${what}.within must be a nonempty string or {ref?, role?, name?, text?}`)
  refuseUnknownKeys(`${what}.within`, value, ['ref', 'role', 'name', 'text'])
  const nonEmpty = (v: unknown) => typeof v === 'string' && v.trim() !== ''
  for (const k of ['ref', 'role', 'name', 'text'] as const) {
    if (value[k] !== undefined && !nonEmpty(value[k])) throw bad(`${what}.within.${k} must be a nonempty string`)
  }
  if (!nonEmpty(value.ref) && !nonEmpty(value.role) && !nonEmpty(value.name) && !nonEmpty(value.text)) {
    throw bad(`${what}.within needs at least one of ref, role, name or text`)
  }
}

export function actTargetOf(value: unknown, what = 'target'): Record<string, unknown> {
  const wrong = (): ScreenRefusal => bad(`${what} is {ref}, {point: {x, y}} or {shot, x, y}, or a string: "ref:e12", "point:120,40", "shot:<id>:x,y"`)
  targetKeys(value, what, what === 'target' ? ACT_TARGET : POINT_AIM)
  if (what === 'target' && (typeof value === 'string' && value.startsWith('name:') || isObject(value) && 'exactName' in value)) {
    const named = typeof value === 'string' ? { exactName: value.slice(5).trim() } : value
    if (typeof named.exactName !== 'string' || !named.exactName.trim() || Object.keys(named).some(k => k !== 'exactName' && k !== 'role' && k !== 'in' && k !== 'within')) throw wrong()
    if (isObject(value) && value.in !== undefined && value.in !== 'web') throw bad(`${what}.in takes "web": only what is inside the window's web page`)
    if (isObject(value)) checkWithin(value.within, what)
    return named
  }
  // The first aim a target has is its aim (ACT_AIMS): a role beside a ref or a point is not a name, as it never was.
  const aim = what === 'target' && isObject(value) ? ACT_AIMS.find(keys => value[keys[0]!] !== undefined) : undefined
  if (isObject(value) && aim && ['name', 'text', 'role'].includes(aim[0]!)) {
    const beside = Object.keys(value).filter(key => !aim.includes(key))
    if (beside.length) throw bad(`${what}: ${aim[0]} goes with ${aim.slice(1).join(' and ')} and nothing else, and ${beside.join(', ')} was given beside it`)
    const { name, text, role } = value
    if ([name, text, role].some(v => v !== undefined && (typeof v !== 'string' || !v.trim()))) throw bad(`${what}: name, text and role are each a nonempty string`)
    if (value.in !== undefined && value.in !== 'web') throw bad(`${what}.in takes "web": only what is inside the window's web page`)
    checkWithin(value.within, what)
    return Object.fromEntries(Object.entries({ name, text, role, in: value.in, within: value.within }).filter(([, v]) => v !== undefined))
  }
  if (isObject(value) && value.in !== undefined) throw bad(`${what}.in narrows where a name is looked for: it goes with exactName, name, text or role`)
  if (isObject(value) && value.within !== undefined) throw bad(`${what}.within narrows where a name is looked for: it goes with exactName, name, text or role`)
  if (typeof value === 'string') {
    const text = value.trim()
    // An intent's spelling, in any case. Any other string here is a ref, and this one would be sent to the helper as one.
    if (/^exactname:/i.test(text)) {
      const name = text.slice(10).trim()
      if (what !== 'target' || !name) throw wrong()
      // The name is said back in the spelling that works, unless that takes the refusal past 200 bytes.
      const say = (shown: string): string => `${what}: "exactName:" is how desktop_intent spells an exact name. Here it is ${JSON.stringify(`name:${shown}`)} or ${JSON.stringify({ exactName: shown })}`
      throw bad(Buffer.byteLength(say(name)) > 200 ? say('...') : say(name))
    }
    // The words of an intent's target. Only an act's target is an element by its name.
    if (text.startsWith('text:')) {
      const words = text.slice(5).trim()
      if (what !== 'target' || !words) throw wrong()
      return { text: words }
    }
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
 * `selector:`, `text:`, `name:`, `exactName:`, `role:` or `description:`. An object is a target spec; `{shot, x, y}`
 * and `{x, y}` are taken as the shot point and the point they plainly are. An exact name is the whole aim, with a
 * role at most: refused beside another, in the router's words (IntentRouter.invalid) and before the session is asked.
 */
export function intentTargetOf(value: unknown, what = 'target'): unknown {
  const alone = (): ScreenRefusal => bad(`${what}: exactName goes with role and nothing else. It is the whole label of one element in the accessibility tree`)
  const words = (v: unknown): boolean => typeof v === 'string' && v.trim() !== ''
  if (typeof value === 'string') {
    const m = /^(ref|point|shot|selector|text|name|exactName|role|description):(.*)$/s.exec(value)
    if (!m) return value
    if (m[1] === 'point') return { point: pointOf(m[2], what) }
    if (m[1] === 'shot') { const s = shotXy(m[2]!); if (!s) throw bad(`${what}: a shot point is "shot:<id>:x,y"`); return { shotPoint: s } }
    if (m[1] === 'exactName') { if (!words(m[2])) throw alone(); return { exactName: m[2]!.trim() } }
    return { [m[1]!]: m[2] }
  }
  if (!isObject(value)) throw bad(`${what} is a name, or an object with any of ref, role, name, exactName, text, within, selector, point, shotPoint, description`)
  targetKeys(value, what, INTENT_TARGET)
  checkWithin(value.within, what)
  if (value.exactName !== undefined && (!words(value.exactName) || (value.role !== undefined && !words(value.role)) || Object.keys(value).some(k => k !== 'exactName' && k !== 'role' && k !== 'within' && value[k] !== undefined))) throw alone()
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

type Region = { x: number; y: number; width: number; height: number }
/**
 * A crop in either spelling. In window points: `{x, y, width, height}` (or `w`, `h`) or `"x,y,w,h"`. In the pixels of
 * an earlier look, whatever its own crop and scale: the same with the shot's id, `{shot, x, y, width, height}` or
 * `"shot:<id>:x,y,w,h"`, as a point target has `{shot, x, y}` and `"shot:<id>:x,y"`. A roi is in window points only.
 */
export function cropOf(value: unknown, name?: 'crop'): Region | (Region & { shot: string })
export function cropOf(value: unknown, name: 'roi'): Region
export function cropOf(value: unknown, name: 'crop' | 'roi' = 'crop'): Region | (Region & { shot: string }) {
  const byShot = name === 'crop'
  const wrong = (): ScreenRefusal => bad(`${name} is {x, y, width, height} or "x,y,w,h" in window points${byShot ? ', or {shot, x, y, width, height} or "shot:<id>:x,y,w,h" in the pixels of an earlier look' : ''}, with a width and height above zero`)
  let n: unknown[], shot: unknown
  if (typeof value === 'string') {
    let numbers = value
    if (byShot && value.trim().startsWith('shot:')) {
      const rest = value.trim().slice(5), at = rest.lastIndexOf(':')
      shot = rest.slice(0, Math.max(0, at))
      numbers = rest.slice(at + 1)
    }
    n = numbers.split(','); if (n.length !== 4 || n.some(v => !String(v).trim())) throw wrong(); n = n.map(Number)
  }
  else if (isObject(value)) { refuseUnknownKeys(name, value, byShot ? CROP : REGION); n = [value.x, value.y, value.width ?? value.w, value.height ?? value.h]; shot = value.shot }
  else throw wrong()
  const [x, y, width, height] = n
  if (!finite(x) || !finite(y) || !finite(width) || !finite(height) || x < 0 || y < 0 || width <= 0 || height <= 0) throw wrong()
  if (shot === undefined) return { x, y, width, height }
  if (typeof shot !== 'string' || !shot) throw wrong()
  return { shot, x, y, width, height }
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
/** A window action given as a key, or a command line option, of its own: it is a value of action. */
export const ACTION_AS_KEY: Readonly<Record<string, string>> = Object.fromEntries(WINDOW_ACTIONS.map(action => [action, 'action']))
/** What spelling cannot tell about a key a tool does not take: the other tool's word for what to do, an aim given beside target instead of in it, or a window action given as a key of its own. */
const MEANT: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  // A wait is waitMs on the two tools that wait for a match, whatever the others call theirs, and a title is asked for by a part of it.
  desktop_windows: { title: 'titleContains', timeoutMs: 'waitMs' },
  desktop_ax: { timeoutMs: 'waitMs' },
  desktop_act: { ...aims(ACT_TARGET), verb: 'act', from: 'target' },
  desktop_intent: { ...aims(INTENT_TARGET), act: 'verb' },
  desktop_window: ACTION_AS_KEY,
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
    if ('waitMs' in args && !accepted.includes('waitMs')) throw new ScreenRefusal('bad_request', `${at}waitMs is the wait for window "$new", a desktop_ax match or a desktop_windows listing: this step is none of them. ${tool} takes ${accepted.join(', ')}`, { detail: { unknown: ['waitMs'], suggestions: {} } })
  }
  refuseUnknownKeys(at + tool, args, accepted, MEANT[tool])
}

type Schema = { type?: unknown; enum?: readonly unknown[]; anyOf?: readonly Schema[]; items?: Schema; minimum?: number; maximum?: number; exclusiveMinimum?: number }

/** A value as a refusal shows it: its JSON, cut short. */
const shown = (value: unknown): string => { const text = JSON.stringify(value) ?? String(value); return text.length > 40 ? `${text.slice(0, 40)}...` : text }

/** Whether a value is what its schema asks for: the type, the listed values, the range. Its keys are strictArgs's. */
function fits(schema: Schema, value: unknown): boolean {
  if (schema.anyOf) return schema.anyOf.some(option => fits(option, value))
  if (schema.enum && !schema.enum.includes(value)) return false
  switch (schema.type) {
    case 'string': return typeof value === 'string'
    case 'boolean': return typeof value === 'boolean'
    case 'integer': case 'number':
      return finite(value) && (schema.type === 'number' || Number.isInteger(value))
        && value >= (schema.minimum ?? -Infinity) && value <= (schema.maximum ?? Infinity) && value > (schema.exclusiveMinimum ?? -Infinity)
    case 'array': return Array.isArray(value) && value.every(item => !schema.items || fits(schema.items, item))
    case 'object': return isObject(value)
    default: return true
  }
}

/** What a schema asks for, in the words of a refusal. */
function asked(schema: Schema): string {
  if (schema.anyOf) return schema.anyOf.map(asked).join(' or ')
  if (schema.enum) return `one of ${schema.enum.join(', ')}`
  const range = schema.maximum !== undefined ? ` from ${schema.minimum ?? 0} to ${schema.maximum}` : schema.minimum !== undefined ? ` of at least ${schema.minimum}` : schema.exclusiveMinimum !== undefined ? ` above ${schema.exclusiveMinimum}` : ''
  switch (schema.type) {
    case 'string': return 'a string'
    case 'boolean': return 'true or false'
    case 'integer': return `a whole number${range}`
    case 'number': return `a number${range}`
    case 'array': return schema.items?.type === 'string' ? 'a list of strings' : 'a list'
    case 'object': return 'an object'
    default: return 'another value'
  }
}

/**
 * What each kind of act, verb of an intent and action of the clipboard reads, beside what every one of them takes.
 * The tool knows the other keys and this kind of call would drop them. `meant` is the other tool's word for a key.
 * `page` has what a kind of act reads on a page alone (toPage), beside its row in `takes`: there the key passes,
 * and for a window, where the helper would drop it, it is refused like any other the kind does not read.
 */
export const KINDS: Readonly<Record<string, { by: string; takes: Readonly<Record<string, readonly string[]>>; page?: Readonly<Record<string, readonly string[]>>; meant?: Readonly<Record<string, Readonly<Record<string, string>>>> }>> = {
  desktop_act: {
    by: 'act',
    takes: {
      press: ['target', 'button', 'count', 'mods', 'borrowFocus'], action: ['target', 'name'], dialog: ['name', 'text', 'dialog'], click: ['target', 'button', 'count', 'mods', 'borrowFocus'],
      drag: ['target', 'to', 'path', 'button', 'mods'], scroll: ['target', 'dx', 'dy', 'unit'], type: ['target', 'text', 'confirm'],
      keys: ['target', 'keys', 'text', 'mods'], set_value: ['target', 'text', 'confirm'], focus: ['target'],
    } satisfies Record<ActKind, readonly string[]>,
    page: { scroll: ['mods'] } satisfies Partial<Record<ActKind, readonly string[]>>,
  },
  desktop_intent: {
    by: 'verb',
    takes: {
      click: ['target', 'button', 'count'], drag: ['from', 'to'], set_field: ['target', 'text', 'submit'], choose: ['target', 'text'], menu: ['path'],
      scroll_until: ['container', 'targetText', 'visual', 'direction', 'maxSteps', 'step'],
    } satisfies Record<IntentVerb, readonly string[]>,
    meant: { drag: { target: 'from' }, scroll_until: { text: 'targetText' } },
  },
  desktop_clipboard: { by: 'action', takes: { read: ['includeTypes'], write: ['text'], copy: ['window', 'includeTypes'] } },
}

const given = (args: Args, key: string): boolean => args[key] !== undefined && args[key] !== null
/** Whether an act is for a page and not a window: method cdp, or a window below zero, as the session routes it. */
const toPage = (args: Args): boolean => args.method === 'cdp' || Number(args.window) < 0

/** What the helper and the router use for a key that is left out. */
const DEFAULTS: Readonly<Record<string, unknown>> = { button: 'left', count: 1, unit: 'line', dx: 0, dy: 0, direction: 'down' }
/**
 * Whether a key is at a value that asks for nothing: false, a string or a list with nothing in it, or the default.
 * A client that writes out every key of a tool sends these for the ones a call does not use.
 */
const idle = (args: Args, key: string): boolean => {
  const value = args[key]
  return value === false || value === '' || (Array.isArray(value) && !value.length) || value === DEFAULTS[key]
}

/**
 * Refuses a key the tool takes and this kind of call does not read, and says which kinds do. Dropped, it does
 * something else than was asked: `name` beside `act: "type"` aims at nothing, and the text goes to whatever has
 * the focus. One that asks for nothing is let through as it always was: nothing was lost by dropping it.
 */
function kindKeys(tool: string, kind: string, args: Args): void {
  const { by, takes, page = {}, meant } = KINDS[tool]!
  const reads = [...takes[kind]!, ...(chooses(args) ? ['text'] : []), ...(toPage(args) ? page[kind] ?? [] : [])], some = [...Object.values(takes), ...Object.values(page)].flat()
  const stray = Object.keys(args).filter(key => given(args, key) && !idle(args, key) && some.includes(key) && !reads.includes(key))
  if (!stray.length) return
  const suggestions: Record<string, string> = {}
  for (const key of stray) { const near = meant?.[kind]?.[key]; if (near) suggestions[key] = near }
  // What this kind takes, beside the key that names the kind: the call has that one, or it would not be here.
  // settleMs and generation are every kind's for a window and none's for a page, where a dialog always is.
  // afterShot is every kind's too and says nothing of what the act does. This sentence is held to 200 bytes, and
  // the longest would pass them with it, so it is not listed here. The refusal of a key that the tool does not
  // take at all names every key of the tool, this one among them.
  // borrowFocus is a click's and a press's, and is not listed for the same bound: with it a press that says a name
  // back would pass the 200 bytes and lose the name. A kind that does not take it is told which kinds do.
  // changed and its two limits are every kind's, as afterShot is, and are left out as it is.
  const accepted = Object.keys(TOOLS.find(t => t.name === tool)!.inputSchema.properties).filter(key => key !== by && key !== 'afterShot' && key !== 'borrowFocus' && key !== 'decisionThreshold' && key !== 'visual' && !AFTERWARDS.includes(key) && !(by === 'verb' && key === 'intent') && (!some.includes(key) || reads.includes(key))
    && !(tool === 'desktop_act' && (key === 'settleMs' || key === 'generation') && (toPage(args) || kind === 'dialog')))
  // The name is said back where it fits, as the target to give. Where it would take the refusal past 200 bytes it is not.
  const say = (echo: boolean): string => `${by} ${kind} does not take ${stray.map(key => {
    if (suggestions[key]) return `${key} (did you mean ${suggestions[key]}?)`
    // The kinds that read it for a window and a page alike, or failing those the ones that read it for a page.
    const [both, paged] = [takes, page].map(rows => Object.keys(rows).filter(k => rows[k]!.includes(key))) as [string[], string[]]
    const readers = both.length ? both : paged
    const aim = tool === 'desktop_act' && key === 'name' && typeof args.name === 'string' ? `, to aim by name give target ${echo ? JSON.stringify(`name:${args.name}`) : '"name:..."'}` : ''
    return `${key} (${readers.join(', ')} ${readers.length > 1 ? 'take' : 'takes'} it${both.length ? '' : ' for a page'}${aim})`
  }).join(', ')}. It takes ${accepted.join(', ')}`
  throw new ScreenRefusal('bad_request', Buffer.byteLength(say(true)) > 200 ? say(false) : say(true), { detail: { unknown: stray, suggestions } })
}

/**
 * The keys the helper asks of each kind of act, asked before the session is, in the helper's words: no lease is
 * taken for an act that cannot run, and a batch knows before its first step. What a target must be for its act is
 * still the helper's to say, and an act sent to a page (method cdp, a window below zero) is the page's to judge,
 * except that combinations and modifiers use the page parser here too, before earlier steps can run.
 */
function actNeeds(args: Args): void {
  const kind = args.act as ActKind, has = (key: string): boolean => given(args, key)
  if (kind === 'keys' && has('keys')) {
    // Beside keys the helper reads neither, so a modifier given apart was dropped and the bare key sent.
    if (has('text') && !idle(args, 'text')) throw bad('keys takes keys, or one key as text, not both')
    if (has('mods') && !idle(args, 'mods')) throw bad('mods go with one key given as text. Beside keys, write them in each combination, as "cmd+s"')
    // Nothing in keys, or in one of them, is no key, to the helper or to a page: the helper passed over an empty
    // one and a page was sent a key with no name.
    const keys = [args.keys].flat() as string[], empty = keys.indexOf('')
    if (!keys.length || empty >= 0) throw bad(keys.length < 2 ? 'keys needs keys' : `keys[${empty}] is empty. Each is a key or a combination, as "return" or "cmd+s"`)
  }
  // No key at all, left out or as a text with nothing in it, is none on either route: a page pressed nothing and
  // answered done, and the helper was asked, lease and all, for what it refuses.
  if (kind === 'keys' && !has('keys') && !args.text) throw bad('keys needs keys')
  if (kind === 'dialog') {
    if (args.name !== 'accept' && args.name !== 'dismiss') throw bad('a dialog act needs name accept or dismiss, and takes text for a prompt')
    if (args.method && args.method !== 'cdp') throw bad(`a dialog act goes to the page over DevTools: it takes no method but cdp, and ${args.method} was given`)
    return
  }
  if (chooses(args)) optionText(args.text)
  if (toPage(args)) {
    const mods = (args.mods ?? []) as string[]
    modifierFlags(mods)
    if (kind === 'keys') parseKeys((args.keys as string | string[] | undefined) ?? [...mods, args.text === '+' ? 'plus' : args.text].join('+'))
    return
  }
  const needs = (met: boolean, message: string): void => { if (!met) throw bad(message) }
  switch (kind) {
    case 'press': case 'click': needs(has('target'), `${kind} needs target`); break
    case 'scroll': needs(!!args.dx || !!args.dy, 'scroll needs dx or dy'); break
    case 'focus': needs(has('target') || args.method === 'foreground', 'focus needs target, or method foreground to bring the window forward'); break
    case 'action': needs(has('target') && has('name'), 'action needs target {ref} and name'); break
    case 'set_value': needs(has('target') && has('text'), 'set_value needs target and text'); break
    // A path that is not a list is the tool's to refuse, in its own words.
    case 'drag': needs(has('target') && (has('to') || (has('path') && !(Array.isArray(args.path) && !args.path.length))), 'drag needs target and to'); break
    case 'type': needs(has('text'), 'type needs text'); break
    case 'keys': needs([args.keys ?? args.text].flat().some(key => typeof key === 'string' && !!key.trim()), 'keys needs keys'); break
  }
}

/**
 * What the router asks of each verb (IntentRouter.invalid), asked of the intent as it will be sent, before the
 * session is, for the same reasons and in the same words.
 */
function intentNeeds({ verb, hint, text, path, targetText, visual, ...intent }: Args): void {
  const aims = (key: string): boolean => {
    const t = intent[key]
    return typeof t === 'string' ? !!t : isObject(t) && ['ref', 'exactName', 'name', 'text', 'role', 'selector', 'point', 'shotPoint', 'description'].some(part => t[part])
  }
  for (const key of ['target', 'from', 'to', 'container']) {
    const t = intent[key]
    if (hint && HINTED_VERBS.has(verb as Intent['verb']) && isObject(t) && t.exactName !== undefined) throw bad(`${key}: exactName does not go with hint. A pointer model aims by the hint and never reads the name: leave one of them out`)
  }
  if (verb === 'click' && !aims('target') && !hint) throw bad('click needs a target: a ref, a name, text, a selector, a point, or a hint for a pointer model')
  if (verb === 'drag' && !(aims('from') && aims('to')) && !hint) throw bad('drag needs from and to, or a hint for a pointer model')
  if (verb === 'set_field' && !(aims('target') && typeof text === 'string')) throw bad('set_field needs a target and text')
  if (verb === 'choose') {
    if (!(aims('target') && typeof text === 'string' && text.trim())) throw bad('choose needs a target and text: the option to choose')
    optionText(text)
  }
  if (verb === 'menu' && !(Array.isArray(path) && path.length && path.every(item => typeof item === 'string' && item.trim()))) throw bad('menu needs a path of item names')
  if (verb === 'scroll_until' && !(typeof targetText === 'string' && targetText.trim()) && !(typeof visual === 'string' && visual.trim())) throw bad('scroll_until needs targetText or visual')
}

/** The keys whose values a parser of their own reads, and says more about than a type can. */
const PARSED = ['expect', 'steps', 'target', 'from', 'to', 'container', 'crop', 'roi']

/**
 * Refuses a value that is not what its key takes, and a key that this kind of call does not read, before anything
 * is asked of the desktop. Coerced or dropped, either does something else than was asked: "false" submits a form,
 * a list for an app name lists every window. Null is not given, as everywhere else. What a kind needs is asked
 * once its targets are read (actNeeds, intentNeeds), so a target that cannot be read is named first.
 */
function checkValues(tool: string, args: Args): void {
  // The table, not the list a client is given: a value may have more shapes than the list names.
  const properties = TOOL_TABLE.find(t => t.name === tool)?.inputSchema.properties as Record<string, Schema> | undefined
  if (!properties) return
  for (const [key, value] of Object.entries(args)) {
    if (value === undefined || value === null) continue
    if (key === 'window') {
      // A window is a number or its digits, as windowOf reads it. The clipboard takes the number only.
      const digits = typeof value === 'string' && /^-?\d+$/.test(value) && tool !== 'desktop_clipboard'
      if (!fits(properties.window!, digits ? Number(value) : value)) throw bad('window must be a window number')
    } else if (!PARSED.includes(key) && !(key === 'settleMs' && tool === 'desktop_act') && !(key === 'path' && tool === 'desktop_act') && !fits(properties[key]!, value)) {
      throw bad(`${key} is ${asked(properties[key]!)}, not ${shown(value)}`)
    }
  }
  const kinds = KINDS[tool]
  if (!kinds) return
  const kind = tool === 'desktop_intent' ? intentArgs(args).verb : args[kinds.by]
  if (typeof kind !== 'string' || !Object.hasOwn(kinds.takes, kind)) throw bad(`${kinds.by} is ${asked(properties[kinds.by]!)}`)
  kindKeys(tool, kind, args)
  if (tool === 'desktop_clipboard' && kind !== 'read' && !given(args, kind === 'write' ? 'text' : 'window')) throw bad(`action ${kind} needs ${kind === 'write' ? 'text' : 'window'}`)
}

/** Thrown by `dry`: the call got as far as the desktop. */
const REHEARSED = Symbol('rehearsed')
/** Stands in for the session and the registry, and stops whatever is called on it. */
const dry: any = new Proxy(function () {}, { get: () => dry, apply: () => { throw REHEARSED } })

/**
 * Makes a call as far as the desktop and no further. Whatever the tool refuses about its arguments before it asks
 * anything of the session, it refuses here in the same words, with where it was found in front. A batch does this
 * for every step before it runs the first.
 */
async function rehearse(runtime: Runtime, tool: string, args: Args, at: string): Promise<void> {
  try { await callTool({ ...runtime, session: dry, registry: dry }, tool, args) } catch (error) {
    if (error === REHEARSED) return
    if (!(error instanceof ScreenRefusal)) throw error
    throw new ScreenRefusal(error.code, at + error.message, { ...(error.retryable !== undefined ? { retryable: error.retryable } : {}), ...(error.detail ? { detail: error.detail } : {}) })
  }
}

/**
 * A minimized window refuses every read and act, and the helper can only say to restore it: this names the call that
 * does, to a caller policy would let make it. One that may only look gets the refusal as it came. The number is the
 * one the call gave, or the one the helper names.
 */
async function restoreFirst(runtime: Runtime, message: string, window: unknown): Promise<string> {
  const id = Number(typeof window === 'number' || (typeof window === 'string' && /^\d+$/.test(window)) ? window : /\bwindow (\d+) is minimized\b/.exec(message)?.[1])
  if (!Number.isInteger(id) || !await runtime.session.mayAct(runtime.caller, id)) return message
  return `${message.replace(/\.\s*$/, '')}. Call desktop_window with action "restore" (CLI: window ${id} --action restore), then retry.`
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
    ...(w.own ? ['own'] : []),
    ...(displays.size > 1 && w.display ? [`display ${w.display}`] : []),
    ...(w.panelFor ? [`panel for ${JSON.stringify(w.panelFor)}`] : []), ...(w.heldBy ? [`held by ${JSON.stringify(w.heldBy)}`] : []),
  ].join(' '))
}

const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value))
/** A part of an orient block that could not be read: the refusal its call met, in the part's place. */
const unread = (error: unknown): { error: Failure } =>
  ({ error: error instanceof ScreenRefusal ? error.toJSON() : { code: 'failed', message: error instanceof Error ? error.message : String(error) } })
/** The fields of a read beside its text (window, refs, truncated, generation, the counts), and the key they go under. */
const READ_FIELDS_BYTES = 256
/** The file of the picture an orient call took (`look: true`), when it took one. */
const orientPicture = (result: unknown): string | undefined =>
  isObject(result) && isObject(result.orient) && isObject(result.orient.look) && typeof result.orient.look.path === 'string' ? result.orient.look.path : undefined

/** What an orient call asks of its arguments, asked before the listing is so that a batch knows before its first step. */
function orientNeeds(args: Args): void {
  const named = (key: string): boolean => typeof args[key] === 'string' && args[key].trim() !== ''
  if (!named('app') && !named('titleContains')) throw bad('orient needs app or titleContains: say which window to start in')
  if (args.gone === true) throw bad('orient reads a window that is there, and gone waits until none is: leave one of them out')
}

/**
 * What policy decides for each action class on a window, with nobody asked: allow, prompt or deny. It is the
 * decision `desktop_policy` with `action: "check"` previews, made with the window's own facts as an act on it
 * gives them (its app, whether it is the system's own, a page whose browser is not known) and with the person idle,
 * as the checks that come before any act are made. The clipboard is the person's and no app's, so its class is
 * decided with no app, as a clipboard call is. A profile that gives the foreground only while the person is idle
 * says so beside it.
 */
function mayIn({ session, caller }: Runtime, window: Listed): { profile: string; may: Record<string, string>; idleOnlyForeground?: true } {
  const { profile } = session.policy.profileFor(caller)
  const facts = {
    ...(window.bundle ? { bundle: window.bundle } : {}), ...(window.systemChrome ? { systemChrome: true } : {}),
    ...(window.detail ? { unidentified: window.detail.unidentified, ...(window.detail.undecided ? { undecided: true as const } : {}), ...(window.detail.unasked ? { unasked: true as const } : {}) } : {}),
  }
  const may = Object.fromEntries(ACTION_CLASSES.map(actionClass =>
    [actionClass, session.policy.evaluate({ caller, actionClass: session.actionClassFor(actionClass, window.bundle), ...(actionClass === 'clipboard' ? {} : facts), userActive: false }).effect]))
  return { profile: profile.name, may, ...(profile.idleOnlyForeground && may['act.foreground'] !== 'deny' ? { idleOnlyForeground: true } : {}) }
}

/**
 * A desktop_windows call with `orient`: the listing as lines, and `orient`, one block for the best window with what
 * a caller otherwise makes three more calls for before its first act.
 *
 * The best window is one the caller opened itself (`own` in the list) when one is among those listed and on screen,
 * the one in front among several. Else it is the one in front on the desktop when it is among those listed, else the
 * first listed that is on screen and not minimized (the list runs front to back), an app's own window before a
 * status item or other system chrome. `rule` says which (`own`, `front`, `first`), and with `front` or `first` the
 * block says `own: false`: the window is the person's or another caller's, and so is what is open in it. `others`
 * names the rest of those on screen, the caller's own first, each by number with `own` when the caller opened it.
 * The best window and each of the others say `held` when the caller holds its lease and `heldBy` with the holder
 * when another caller does.
 *
 * The block is built from calls that exist, each made as a caller makes it: desktop_health for the backends that are
 * down and any blocker, desktop_ax for the first read, desktop_look for the picture. So each passes policy, is
 * recorded and may ask a person exactly as when it is called alone, and an app policy hides is in no listing to be
 * chosen from. A part whose call was refused has the refusal in its place, and the listing and the other parts
 * stand. With no window on screen nothing is read, and `reason` says which it is: `no_window`, `none_on_screen`, or
 * `not_listed` where the helper could not list its windows and none of the attached pages fits (`nativeError` beside
 * the lines says why), so that a caller does not start an app for a desktop that only could not be asked.
 *
 * A JavaScript dialog the page in the best window waits on is `dialog`, as a listing of objects has it on the
 * window: the lines have no word for it. A page that waits on one answers nothing else, and a page that cannot be
 * reached answers nothing. The look for a wall says neither, so `wall` has an `error` in it where the page of the
 * best window was not asked whether it shows one.
 *
 * A call its client cancelled starts no part it has left, as a batch runs no step it has left: once the part under
 * way has ended, neither the helper nor a page is asked anything more for it, and it is refused as `stopped` with
 * reason `cancelled`. Its caller is told of a blocker by the answer and by nothing before it: a call that ends
 * without one, for that or for its bytes, leaves what the caller had been told as it was, so the next result says
 * a blocker in full.
 *
 * The result stays within MAX_ORIENT_REPLY_BYTES. The lines other than the best window's get half of it at most
 * (`linesOmitted` counts those left out, from the back of the list), and the read is asked for what is left, between
 * the least a read takes and its default. A read that still does not fit is left out and says so. A reply with no
 * room for the least it would hold beside the listing (the part of a picture that was asked for, and the line that
 * says a read is left out) is refused before the picture is taken and the window is read.
 */
async function orientIn(runtime: Runtime, windows: readonly Listed[], metadata: Record<string, unknown>, look: boolean, cancelled?: AbortSignal): Promise<unknown> {
  const { session, registry, caller } = runtime
  // The calls this one is built from tell their caller of a blocker as they find it, and a caller is told by an
  // answer: what it had been told before this call is put back after each of them, and the answer tells.
  const toldBefore = BLOCKER_TOLD.get(session)?.get(caller.id)
  const untold = (): void => {
    const told = BLOCKER_TOLD.get(session)
    if (toldBefore) told?.set(caller.id, toldBefore)
    else told?.delete(caller.id)
  }
  // Asked before each part and before the answer.
  const live = (): void => {
    if (cancelled?.aborted) throw new ScreenRefusal('stopped', 'The client cancelled this call. Nothing more was read for it', { retryable: true, detail: { reason: 'cancelled' } })
  }
  const shown = windows.filter(w => w.onScreen !== false && !w.minimized)
  // A window the caller opened itself comes before every other, the one in front among them or else the first. The
  // window in front on the desktop is the person's, and so is the first of a list that runs front to back: either
  // is read only where the caller has none of its own on screen, and the block then says that it is not the caller's.
  const mine = shown.filter(w => w.own)
  const best = mine.find(w => w.front) ?? mine[0] ?? shown.find(w => w.front) ?? shown.find(w => !w.systemChrome) ?? shown[0]
  let head: Record<string, unknown>
  if (best) {
    // Whose lease a window is under. The session knows the leases of its own callers by id, and the helper's list
    // names the holder of every other as it shows one.
    const me = listedAs(caller)
    const hold = (w: Listed): { held?: true; heldBy?: string } => {
      const lease = session.leases.get(w.window)
      if (lease ? lease.caller.id === caller.id : w.heldBy === me) return { held: true }
      const other = lease ? listedAs(lease.caller) : w.heldBy
      return other ? { heldBy: other } : {}
    }
    // The rest say which are the caller's own, which it holds and which another caller holds. Its own come first,
    // so that the count that cuts the list takes them last.
    const rest = shown.filter(w => w !== best)
    const others = [...rest.filter(w => w.own), ...rest.filter(w => !w.own)].map(w => ({ window: w.window, ...(w.own ? { own: true } : {}), ...hold(w) }))
    head = {
      window: best.window, rule: best.own ? 'own' : best.front ? 'front' : 'first', ...(best.own ? {} : { own: false }), ...hold(best),
      ...(others.length ? { others: others.slice(0, MAX_ORIENT_OTHERS) } : {}), ...(others.length > MAX_ORIENT_OTHERS ? { othersMore: others.length - MAX_ORIENT_OTHERS } : {}),
    }
  } else if (!windows.length) {
    // Where the helper could not list, whether a window fits is not known, and an app that may be running is not one to start.
    head = metadata.nativeError !== undefined
      ? { reason: 'not_listed', message: 'the windows of this desktop could not be listed, so none was read. nativeError says why' }
      : { reason: 'no_window', message: 'no window fits, so none was read. desktop_open starts an app that is not running' }
  } else {
    // The call that brings one back is named to a caller policy would let make it, as a refused read names it.
    const minimized = windows.find(w => w.minimized)
    const restore = minimized && await session.mayAct(caller, minimized.window) ? '. desktop_window with action "restore" brings a minimized one back' : ''
    head = { reason: 'none_on_screen', message: `every window that fits is minimized or off screen, so none was read${restore}` }
  }

  let health: { backends: Record<string, { available: boolean; reason?: string; detail?: Record<string, unknown> }>; blocker?: BlockerInfo } | undefined
  let down: unknown
  live()
  try {
    health = await callTool(runtime, 'desktop_health', {}) as NonNullable<typeof health>
    down = Object.fromEntries(Object.entries(health.backends).filter(([, state]) => !state.available).map(([id, state]) => [id, state.reason ?? 'unavailable']))
  } catch (error) { down = unread(error) }
  untold()
  // A page's wall is found only through its window, so a best window that shows a page is asked itself.
  const paged = best !== undefined && registry.cdpFor(best.window) !== undefined
  live()
  const blocker = paged || !health ? await lookForBlocker(runtime, best?.window) : health.blocker
  untold()
  // The page that was not asked for a wall, where the look for one did not say: it waits on a dialog, or the health
  // look found that it cannot be reached. One that answered with a wall was asked.
  const dialog = best?.dialog
  let wall: { error: Failure } | undefined
  if (best && blocker?.window !== best.window) {
    const targets = health?.backends.cdp?.detail?.targets
    const reached = !Array.isArray(targets) || !targets.some(target => isObject(target) && target.window === best.window && target.available === false)
    if (dialog) wall = { error: { code: 'dialog_open', message: `the page in window ${best.window} waits on a JavaScript dialog (dialog has it) and answers nothing else until that is answered, so it was not asked whether it shows a wall`, retryable: false } }
    else if (!reached) wall = { error: { code: 'unavailable', message: `the page in window ${best.window} could not be reached, so it was not asked whether it shows a wall`, retryable: true } }
  }
  const policy = best ? mayIn(runtime, best) : undefined

  const lines = windowLines(windows), at = best ? windows.indexOf(best) : -1
  let room = MAX_ORIENT_REPLY_BYTES / 2
  const kept = lines.filter((line, i) => i === at || (room -= jsonBytes(line) + 1) >= 0)
  let picture: unknown, ax: unknown
  const reply = (): Record<string, unknown> => ({
    ...metadata, lines: kept, ...(kept.length < lines.length ? { linesOmitted: lines.length - kept.length } : {}),
    orient: {
      ...head, ...(dialog ? { dialog } : {}), ...(blocker ? { blocker } : {}), ...(wall ? { wall } : {}), down, ...(policy ? { policy } : {}), ...(ax !== undefined ? { ax } : {}),
      ...(picture !== undefined ? { look: picture } : {}), ...(runtime.warnings.length ? { warnings: runtime.warnings } : {}),
    },
  })
  const over = (): ScreenRefusal => new ScreenRefusal('unavailable', `an orient reply for these windows is over its ${MAX_ORIENT_REPLY_BYTES} bytes with no read in it. Narrow app or titleContains, or call desktop_windows, desktop_health and desktop_ax one by one`, { retryable: false, detail: { reason: 'over_budget' } })
  // What stands in for a read that did not fit, with the bytes the reply would have had.
  const leftOut = (window: number, bytes: number): { error: Failure } =>
    ({ error: { code: 'unavailable', message: `what the first read of window ${window} answered is left out: with it this reply is ${bytes} bytes, over its ${MAX_ORIENT_REPLY_BYTES}. Read the window with desktop_ax`, retryable: false, detail: { reason: 'over_budget', bytes } } })
  // Said before a picture is taken or the window is read for a reply that could not carry them: beside the listing
  // it has the part of the picture and, at the least, the line that says the read is left out.
  const least = best ? (look ? ORIENT_LOOK_BYTES : 0) + jsonBytes({ ax: leftOut(best.window, Number.MAX_SAFE_INTEGER) }) : 0
  if (jsonBytes(reply()) + least > MAX_ORIENT_REPLY_BYTES) throw over()

  if (best && look) {
    live()
    // The tree an annotated look carries is the read below, so it is not said twice.
    try { const { ax: _tree, window: _same, ...shot } = await callTool(runtime, 'desktop_look', { window: best.window, annotate: true }, cancelled) as Record<string, unknown>; picture = shot } catch (error) { picture = unread(error) }
  }
  if (best) {
    live()
    // What is left for the text of the read, with a quarter held back for how JSON writes it. The default read is
    // asked for as a caller asks for it, with no size, and a smaller one only when the rest of the reply needs the room.
    const maxBytes = Math.max(LEAST_READ_BYTES, Math.floor((MAX_ORIENT_REPLY_BYTES - jsonBytes(reply()) - READ_FIELDS_BYTES) / 1.25))
    try { ax = await callTool(runtime, 'desktop_ax', { window: best.window, ...(maxBytes < DEFAULT_READ_BYTES ? { maxBytes } : {}) }, cancelled) } catch (error) { ax = unread(error) }
    const bytes = jsonBytes(reply())
    if (bytes > MAX_ORIENT_REPLY_BYTES) ax = leftOut(best.window, bytes)
  }
  live()
  // A picture's part that took more than was held for it can still put the reply over.
  if (jsonBytes(reply()) > MAX_ORIENT_REPLY_BYTES) throw over()
  // The answer goes out: with it the caller is told of the blocker it names, or that there is none.
  tellBlocker(runtime, blocker)
  return reply()
}

/**
 * Runs one tool. Throws a ScreenRefusal for anything refused; desktop_intent reports refusals in its result.
 *
 * An act and an intent say `sent`, whether input went out, on the result and on a refusal alike. The session says it
 * for what it ran. A refusal made here, before the session was asked (an argument the tool does not take), sent
 * nothing, and it says that: a caller reads one field whatever refused the call.
 */
export async function callTool(runtime: Runtime, name: string, args: Args = {}, cancelled?: AbortSignal, batchShot?: { window?: number }): Promise<unknown> {
  // This call is served under the id its caller has now, and what it leaves behind is kept by that id: a lease, a
  // person's stop. So from here on the caller is renamed no more: MADE_UP_ID.
  MADE_UP_ID.delete(runtime.session)
  if (name !== 'desktop_act' && name !== 'desktop_intent') return answerOf(runtime, name, args, cancelled, batchShot)
  return countingSent(async said => {
    try { return await answerOf(runtime, name, args, cancelled, batchShot) } catch (error) {
      if (error instanceof ScreenRefusal && error.sent === undefined) error.sent = said()
      throw error
    }
  })
}

/** One tool's answer, with the call that restores a minimized window named on its refusal. */
async function answerOf(runtime: Runtime, name: string, args: Args, cancelled?: AbortSignal, batchShot?: { window?: number }): Promise<unknown> {
  try {
    const result = await runTool(runtime, name, args, cancelled, batchShot)
    if (name === 'desktop_intent' && isObject(result) && isObject(result.error) && result.error.code === 'minimized' && typeof result.error.message === 'string') {
      result.error = { ...result.error, message: await restoreFirst(runtime, result.error.message, args.window) }
    }
    return result
  } catch (error) {
    if (!(error instanceof ScreenRefusal) || error.code !== 'minimized') throw error
    throw new ScreenRefusal('minimized', await restoreFirst(runtime, error.message, args.window), { retryable: error.retryable, ...(error.sent !== undefined ? { sent: error.sent } : {}), detail: error.detail })
  }
}

async function runTool(runtime: Runtime, name: string, args: Args, cancelled?: AbortSignal, batchShot?: { window?: number }): Promise<unknown> {
  const { session, registry } = runtime
  const caller = runtime.caller
  strictArgs(name, args)
  checkValues(name, args)
  if (isMutation(name) && args.expect !== undefined) validateExpectation(args.expect)
  switch (name) {
    case 'desktop_intent': {
      args = intentArgs(args)
      if (!INTENT_VERBS.includes(args.verb as Intent['verb'])) throw bad(`verb is one of ${INTENT_VERBS.join(', ')}`)
      if (args.strategy !== undefined && !STRATEGIES.includes(args.strategy as never)) throw bad(`strategy is one of ${STRATEGIES.join(', ')}`)
      const picked = pick(args, ['expect', 'verb', 'target', 'from', 'to', 'text', 'path', 'targetText', 'container', 'strategy', 'hint', 'button', 'count', 'submit', 'direction', 'maxSteps', 'step', 'timeoutMs', 'decisionThreshold', 'afterShot', ...AFTERWARDS])
      if (picked.changed === undefined && runtime.changed === true) picked.changed = true
      for (const key of ['target', 'from', 'to', 'container']) if (picked[key] !== undefined) picked[key] = intentTargetOf(picked[key], key)
      if (picked.verb === 'menu' && typeof picked.path === 'string') picked.path = menuPathOf(picked.path)
      intentNeeds(picked)
      const intent = { ...picked, window: windowOf(args), ...vlaControls(args) } as unknown as Intent
      return blockerOnce(runtime, await session.intent(caller, intent, batchShot))
    }
    case 'desktop_clipboard': return session.clipboard(caller, args as ClipboardRequest)
    case 'desktop_window': {
      const window = windowOf(args)
      oneWindowChange(args)
      if (args.action === undefined) return session.windowFrame(caller, { ...args, window })
      return session.windowAction(caller, { window, action: args.action as WindowAction })
    }
    case 'desktop_windows': {
      const orient = args.orient === true
      if (orient) orientNeeds(args)
      else if (args.look === true) throw bad('look is the picture of the window an orient call reads: give orient: true beside it. desktop_look takes a picture of any window')
      const filter = { ...(typeof args.app === 'string' ? { app: args.app } : {}), ...pick(args, ['titleContains', 'systemChrome']), onScreenOnly: args.onScreenOnly === true }
      // waitMs makes the listing a wait. gone alone goes there too, to be refused: listed, it would read as "none left".
      const wait = pick(args, ['waitMs', 'gone'])
      const { windows, ...metadata } = (wait.waitMs === undefined && (wait.gone === undefined || wait.gone === false)) ? await session.listing(caller, filter)
        : await session.waitWindows(caller, { ...filter, ...wait, ...(cancelled ? { signal: cancelled } : {}) } as WindowsWait)
      if (orient) return orientIn(runtime, windows, metadata, args.look === true, cancelled)
      return args.lines === true ? { ...metadata, lines: windowLines(windows) } : { ...metadata, windows }
    }
    case 'desktop_look': {
      if (args.edge !== undefined && args.edge !== null && (!finite(args.edge) || args.edge < 1)) throw bad('edge is the longest side of the image in pixels')
      const crop = args.crop !== undefined && args.crop !== null ? cropOf(args.crop) : undefined
      return session.look(caller, { window: windowOf(args), ...pick(args, ['out', 'edge', 'quality', 'annotate']), ...(crop ? { crop } : {}) })
    }
    case 'desktop_read_text': {
      const crop = args.crop !== undefined && args.crop !== null ? cropOf(args.crop) : undefined
      const languages = args.languages
      if (languages !== undefined && languages !== null && !(Array.isArray(languages) && languages.length >= 1 && languages.length <= 8 && languages.every(l => typeof l === 'string' && l.trim() !== ''))) {
        throw bad('languages is a list of one to eight language names such as "ja-JP"')
      }
      return session.readText(caller, { window: windowOf(args), ...(crop ? { crop } : {}), ...(Array.isArray(languages) ? { languages: languages.map(l => String(l).trim()) } : {}) })
    }
    case 'desktop_ax': {
      args = axArgs(args)
      // The caller reads these lines itself, so a search shows the part of a cut text that matched. Lookups inside the session never ask.
      const excerpt = typeof args.query === 'string' && args.query.trim() !== ''
      return session.ax(caller, { window: windowOf(args), ...pick(args, ['query', 'role', 'exactName', 'within', 'withinRole', 'ref', 'menubar', 'skeleton', 'full', 'offscreen', 'in', 'fresh', 'waitMs', 'gone', 'maxBytes']), ...(cancelled ? { signal: cancelled } : {}), ...(excerpt ? { excerpt } : {}) })
    }
    case 'desktop_act': {
      if (!ACT_KINDS.includes(args.act as never)) throw bad(`act is one of ${ACT_KINDS.join(', ')}`)
      const picked = pick(args, ['expect', 'generation', 'act', 'target', 'to', 'path', 'method', 'button', 'count', 'mods', 'text', 'keys', 'name', 'dialog', 'dx', 'dy', 'unit', 'confirm', 'sensitive', 'afterShot', 'borrowFocus', ...AFTERWARDS])
      // What changed is asked for by the call, or by the host for every call that does not say (Runtime.changed).
      if (picked.changed === undefined && runtime.changed === true) picked.changed = true
      // One string is a list of one, for the helper and a page alike. The helper reads a string itself and a page
      // pressed it letter by letter. It is not split here: how a written sequence divides is the helper's to say.
      if (args.act === 'keys' && typeof picked.keys === 'string') picked.keys = [picked.keys]
      // Keys with nothing in them beside another act, and a path with nothing in it, ask for nothing and were let
      // through (kindKeys). The helper refuses both wherever they are, once the lease is taken, so they go as if
      // they had been left out: the call that was let through is the call that arrives.
      if (args.act !== 'keys' && (picked.keys === '' || (Array.isArray(picked.keys) && !picked.keys.length))) delete picked.keys
      if (Array.isArray(picked.path) && !picked.path.length) delete picked.path
      if (args.settleMs !== undefined && args.settleMs !== null) {
        const settleMs = settleOf(args.settleMs)
        picked.settleMs = settleMs
        // The session refuses a wait for a page, which is where a dialog is answered whatever window it names. Said
        // here in the same words, so that a batch knows before its first step.
        if (waitsOnPage(settleMs) && (toPage(args) || args.act === 'dialog')) throw bad(PAGE_SETTLE_ERROR)
      }
      for (const key of ['target', 'to']) if (picked[key] !== undefined) picked[key] = actTargetOf(picked[key], key)
      if (picked.path !== undefined) {
        if (!Array.isArray(picked.path)) throw bad('path is a list of targets')
        picked.path = picked.path.map((p, i) => actTargetOf(p, `path[${i}]`))
      }
      actNeeds(args)
      // The session refuses it for a page. Said here in the same words, so that a batch knows before its first step.
      if (picked.generation !== undefined && (toPage(args) || args.act === 'dialog')) throw bad(PAGE_GENERATION_ERROR)
      if (picked.borrowFocus === true) {
        const why = borrowRefused({ act: String(args.act), window: Number(args.window), method: typeof picked.method === 'string' ? picked.method : undefined, target: picked.target, button: picked.button, count: picked.count, mods: picked.mods })
        if (why) throw bad(why)
      }
      const request = { ...picked, window: windowOf(args) } as unknown as SessionActRequest
      return actReceipt(await session.act(caller, request, batchShot))
    }
    case 'desktop_vla': {
      const results = await session.vla(caller, { window: windowOf(args), ...vlaControls(args), ...pick(args, ['instruction', 'instructions', 'endRule', 'timeoutMs', 'foreground', 'warmup']) })
      // A run that did not finish is a failed result, and like any other it says what a person must clear.
      const blocker = results.some(run => run.ok === false) ? await lookForBlocker(runtime, args.window) : undefined
      return { results, ...vlaFocus(results), ...(blocker ? { blocker } : {}) }
    }
    case 'desktop_open': {
      // Null is not given, as everywhere else.
      const page = given(args, 'url')
      if (page && typeof args.url !== 'string') throw bad('url is the address of a page, such as https://example.com/page')
      // A page opens in Safari when no browser is named; an app has to be named.
      if (page ? given(args, 'app') && (typeof args.app !== 'string' || !args.app.trim()) : typeof args.app !== 'string' || !args.app.trim()) {
        throw bad(page ? 'app is the browser to open the page in, such as "Safari"' : 'app is an app name such as "Numbers"')
      }
      if (given(args, 'reuse') && typeof args.reuse !== 'boolean') throw bad('reuse is true or false')
      if (given(args, 'newTab') && typeof args.newTab !== 'boolean') throw bad('newTab is true or false')
      if (given(args, 'window') && (!Number.isInteger(args.window) || (args.window as number) < 0)) throw bad('window must be a non-negative window number')
      if (args.expect !== undefined) validateExpectation(args.expect)
      return session.open(caller, {
        ...(typeof args.app === 'string' ? { app: args.app } : {}), ...(typeof args.url === 'string' ? { url: args.url } : {}),
        ...(typeof args.reuse === 'boolean' ? { reuse: args.reuse } : {}),
        ...(typeof args.newTab === 'boolean' ? { newTab: args.newTab } : {}),
        ...(typeof args.window === 'number' ? { window: args.window } : {}),
        ...(args.activate === true ? { activate: true } : {}), ...(typeof args.timeoutMs === 'number' ? { timeoutMs: args.timeoutMs } : {}),
        ...(args.expect !== undefined ? { expect: args.expect as never } : {}),
      })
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
      // The browser may come forward for what the call did (a dialog, a window): the helper hands the front back and says so.
      let front: { tookFocus: true; focusRestored: boolean; focusNote?: string } | undefined
      const result = await session.cdp(caller, { window, method: args.method, ...(args.params && typeof args.params === 'object' ? { params: args.params as Args } : {}) }, taken => { front = taken })
      // A call whose reply a JavaScript dialog took has none to give: the dialog is what there is to say, as this
      // caller is told of it (its words only where the caller is given the page's text).
      const dialog = await session.dialogOn(caller, window)
      return { ...(result !== undefined ? { result } : {}), ...(dialog ? { dialog } : {}), ...front }
    }
    case 'desktop_lease': {
      const action = args.action ?? 'list'
      // A host can put several callers in one session, so a holder is listed as another caller may read it.
      if (action === 'list') return { leases: session.leases.all().map(l => ({ key: l.key, caller: listedAs(l.caller), since: l.since, lastInput: l.lastInput })) }
      // A release that names no window gives back everything the caller holds: it answers how many that was, and
      // the caller's cursor comes down at once, where a release of one window leaves it for a while.
      if (action === 'release' && (args.window === undefined || args.window === null)) {
        const { released, focusRestored } = await session.end(caller, 'released')
        return { released, ...(focusRestored !== undefined ? session.handback(caller, focusRestored) : {}) }
      }
      const key = args.window === 'foreground' ? 'foreground' as const : windowOf(args)
      if (action === 'hold') { const lease = await session.hold(caller, key); return { held: true, key: lease.key, lease: lease.id } }
      if (action === 'release') {
        const focusRestored = await session.release(caller, key)
        return { released: true, key, ...(focusRestored !== undefined ? session.handback(caller, focusRestored) : {}) }
      }
      throw bad('action is list, hold or release')
    }
    case 'desktop_decide': {
      const crop = given(args, 'crop') ? cropOf(args.crop) : undefined
      return session.decide(caller, {
        window: windowOf(args),
        questions: args.questions as Record<string, DecisionQuestion>,
        ...(typeof args.includeAx === 'boolean' ? { includeAx: args.includeAx } : {}),
        ...(typeof args.includeShot === 'boolean' ? { includeShot: args.includeShot } : {}),
        ...(args.annotate === true ? { annotate: true } : {}),
        ...(crop ? { crop } : {}),
        ...(args.context !== undefined ? { context: args.context } : {}),
        ...(typeof args.model === 'string' ? { model: args.model } : {}),
        ...(args.localOnly === true ? { localOnly: true } : {}),
        ...(typeof args.timeoutMs === 'number' ? { timeoutMs: args.timeoutMs } : {}),
      })
    }
    case 'desktop_drive': {
      return session.during(() => session.drive(caller, {
        window: windowOf(args),
        goal: String(args.goal ?? ''),
        ...(typeof args.maxSteps === 'number' ? { maxSteps: args.maxSteps } : {}),
        ...(typeof args.threshold === 'number' ? { threshold: args.threshold } : {}),
        ...(typeof args.includeShot === 'boolean' ? { includeShot: args.includeShot } : {}),
        ...(typeof args.settleMs === 'number' ? { settleMs: args.settleMs } : {}),
        ...(typeof args.model === 'string' ? { model: args.model } : {}),
        ...(args.localOnly === true ? { localOnly: true } : {}),
        ...(typeof args.timeoutMs === 'number' ? { timeoutMs: args.timeoutMs } : {}),
        ...(cancelled ? { signal: cancelled } : {}),
      }), cancelled)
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
        // For a window it is decided as a call on it would be. Without one the reply says what it left out. Either
        // way the session makes any act on one of the system's own prompts act.sensitive (previewPolicy).
        return session.previewPolicy(who, args.actionClass as ActionClass, {
          ...(args.window !== undefined ? { window: windowOf(args) } : {}),
          ...(typeof args.bundle === 'string' ? { bundle: args.bundle } : {}), ...(typeof args.userActive === 'boolean' ? { userActive: args.userActive } : {}),
        })
      }
      if (action !== 'show') throw bad('action is show, profiles or check')
      const binding = session.policy.profileFor(who)
      // The user's rules in full, and the built-in hidden list by its keys alone: no rule replaces an entry on it.
      const rules = session.policy.bundleRules()
      const bundles = rules.filter(r => r.source === 'set'), builtinHidden = rules.filter(r => r.source === 'default').map(r => r.bundle)
      // The hosts no page is opened on for an agent, as the file has them. This Mac and link-local addresses are refused whatever it says.
      const protectedHosts = session.policy.protectedHostEntries()
      return { caller: who.id, profile: binding.profile, source: binding.source, systemChrome: session.systemChrome, bundles, builtinHidden, ...(protectedHosts.length ? { protectedHosts } : {}), ...(runtime.policyPath ? { file: runtime.policyPath } : {}), ...(runtime.warnings.length ? { warnings: runtime.warnings } : {}) }
    }
    default: throw bad(`unknown tool ${name}`)
  }
}

// Results

const camel = (key: string): string => key.replace(/_([a-z0-9])/g, (_, letter: string) => letter.toUpperCase())

/**
 * An act result as a caller reads it. `raw` is the helper's reply as it came, and nearly all of it is said again by
 * a field beside it. A key stays in `raw` unless the field of its name in camelCase says all of it: it holds the
 * same value, or it is an object that holds each of the key's entries (`timing`, to which the session adds the
 * whole call). So a key a newer helper adds, or one a field says differently or in part, still arrives. The
 * request id and `ok: true` are the socket's and say nothing of the act. With nothing left there is no `raw`.
 */
function actReceipt<T extends { raw: Record<string, unknown> }>(result: T): Omit<T, 'raw'> & { raw?: Record<string, unknown> } {
  const { raw, ...named } = result
  const said: Record<string, unknown> = named
  // `sent` is `input_sent` on the wire, where a refused key sequence has a count called `sent` already.
  const field = (key: string): string => key === 'input_sent' ? 'sent' : camel(key)
  const left = Object.entries(raw).filter(([key, value]) => key !== 'id' && !(key === 'ok' && value === true) && !saysAll(said[field(key)], value))
  return left.length ? { ...named, raw: Object.fromEntries(left) } : named
}

/** Whether a field says all that the helper's value does: the same value, or an object holding each of its entries as they are. */
function saysAll(field: unknown, value: unknown): boolean {
  if (isDeepStrictEqual(field, value)) return true
  return isObject(field) && isObject(value) && Object.entries(value).every(([key, entry]) => isDeepStrictEqual(field[key], entry))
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
        // A client that names itself is the caller where nobody named the caller and it still has the id that was
        // made up for it: MADE_UP_ID. A name that the host gave, by an option, the variable or by hand, stays
        // whatever it is, `cli-` in front included, since that is the name a policy file binds. And no caller is
        // renamed once a tool call was served under its id: the mark went with that call.
        const client = params?.clientInfo?.name
        if (typeof client === 'string' && client && !process.env.CLARA_SCREEN_CALLER && MADE_UP_ID.get(this.runtime.session) === this.runtime.caller.id) {
          // Once. The mark goes with the rename, so whatever caller is on the runtime after it is renamed no more.
          MADE_UP_ID.delete(this.runtime.session)
          const id = `mcp-${client}-${process.pid}`
          this.runtime.caller = { id, name: client, colour: this.runtime.colour ?? callerColour(id) }
        }
        return reply({
          protocolVersion: MCP_PROTOCOL_VERSIONS.includes(asked) ? asked : MCP_PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'clara-screen', version: VERSION },
          instructions: 'See and drive desktop windows. Start with desktop_windows: with orient: true and an app or part of a title, that one call lists the windows and reads the best one, with any blocker and what policy lets you do there (desktop_open starts an app that is not running, desktop_quit stops one). Read more with desktop_ax or desktop_look. ' + MENUBAR + ' Prefer desktop_intent, which picks a backend and falls back on its own; use desktop_act, desktop_vla and desktop_cdp when you need a specific route. Then send the steps you have planned as one desktop_batch that ends with its check: an expect, a read or a look. Read again when it stopped or lists a step as unverified. A result with a blocker needs a person: stop and say so.',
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
        // The result goes twice, as the text block the protocol asks for beside structuredContent. Most clients hand
        // their model one of the two. One that hands it both can be served the text alone, which every client reads.
        const structured = (body: unknown): { structuredContent?: unknown } => this.runtime.structuredContent === false ? {} : { structuredContent: body }
        try {
          let result = await this.cancellable(id, cancelled => callTool(this.runtime, name, args, cancelled))
          // Per MCP a cancelled request gets no reply.
          if (result === CANCELLED) return undefined
          const pictures = name === 'desktop_batch' ? await batchImages(args, result as BatchResult, this.runtime.structuredContent !== false) : undefined
          if (pictures?.omitted.length) result = { ...(result as BatchResult), imagesOmitted: pictures.omitted }
          const content: unknown[] = [{ type: 'text', text: JSON.stringify(result) }]
          if (name === 'desktop_look' && args.image !== false) {
            try { content.push({ type: 'image', data: (await readFile((result as { path: string }).path)).toString('base64'), mimeType: 'image/jpeg' }) } catch { /* the path is still in the text */ }
          }
          // The picture an orient call asked for is attached as a look attaches its own.
          const pictured = name === 'desktop_windows' ? orientPicture(result) : undefined
          if (pictured) {
            try { content.push({ type: 'image', data: (await readFile(pictured)).toString('base64'), mimeType: 'image/jpeg' }) } catch { /* the path is still in the text */ }
          }
          if (pictures) content.push(...pictures.content)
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

/**
 * What a runtime that is ending does about the JavaScript dialogs its pages are showing, as a command prints it. The
 * connections end with the runtime and only they could have answered, so a dialog the caller may answer is dismissed
 * (`dismissedOnExit`: a later command will not find it), and any other is left as it is (`leftOpenOnExit`, each with
 * why in a word): DesktopSession.leaveDialogs decides. A command says this beside its result, and beside its refusal
 * when it ends in one. Empty when no page was showing a dialog, and the second time it is asked.
 */
export async function exitDialogs({ session, caller }: Runtime): Promise<{ dismissedOnExit?: ExitDialog[]; leftOpenOnExit?: (ExitDialog & { reason: string })[] }> {
  const { dismissed, left } = await session.leaveDialogs(caller).catch((): ExitDialogs => ({ dismissed: [], left: [] }))
  return { ...(dismissed.length ? { dismissedOnExit: dismissed } : {}), ...(left.length ? { leftOpenOnExit: left } : {}) }
}

export async function closeRuntime(runtime: Runtime): Promise<void> {
  const { session, registry } = runtime
  try {
    // Before the connections go. A command has asked already and printed the answer; a server that ends has not.
    await exitDialogs(runtime)
    await session.close()
  } finally {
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
  // What the policy file was read with, said once where a person or a client's log reads it. A warning is in the
  // answers an agent gets (desktop_policy, desktop_health, an orient), and the person who wrote the file sees none
  // of those. Each names keys of the file alone, and the reader keeps twenty at most.
  for (const warning of runtime.warnings) if (warning.startsWith('policy: ')) process.stderr.write(`clara-screen-mcp: ${warning}\n`)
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

/** A command line that cannot be read. The exit status is 2. */
export class OptionError extends Error {}

/** The runtime's options, each with a value: what the server takes, and every command of the CLI. */
export const RUNTIME_OPTIONS: readonly string[] = [
  'socket', 'vla-url', 'decision-url', 'decision-model', 'decision-dialect', 'decision-locality', 'decision-key-env', 'decision-local-url', 'decision-local-model', 'decision-local-key-env', 'decision-local-bundles',
  'cdp-url', 'cdp-window', 'policy', 'profile', 'caller', 'colour', 'color', 'surface', 'audit', 'shots-file', 'after-shot', 'changed',
]
/** All the server takes: those and, after them, one that the server alone reads. The mcp command lists such a one as its own. */
export const SERVER_OPTIONS: readonly string[] = [...RUNTIME_OPTIONS, 'structured-content']

/**
 * What an option is told when its value was left out and the next option stood where the value goes: read as the
 * value, `--query --offscreen` searched for the words "--offscreen". The bare name of an option that is taken there
 * is not a value unless it is joined with `=`. Any other word is the value as written, `--colour=red` too.
 */
export const optionAsValue = (name: string, value: string, of: string): string => `--${name} needs a value: ${value} is an option ${of} takes. To give it as the value, write --${name}=${value}`

/** `--name value` and `--name=value` runtime options, wherever they are on a command line. A value its option does not take is an OptionError. */
export function runtimeOptionsFromArgv(argv: readonly string[]): RuntimeOptions {
  const options: RuntimeOptions = {}
  const vla: string[] = []
  let decisionUrl: string | undefined, decisionModel: string | undefined, decisionDialect: DecisionDialect | undefined, decisionLocality: DecisionLocality | undefined, decisionKeyEnv: string | undefined
  let decisionLocalUrl: string | undefined, decisionLocalModel: string | undefined, decisionLocalKeyEnv: string | undefined
  const decisionLocalBundles: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (!arg.startsWith('--')) continue
    const eq = arg.indexOf('=')
    const name = eq > 0 ? arg.slice(2, eq) : arg.slice(2)
    const value = eq > 0 ? arg.slice(eq + 1) : argv[i + 1]
    // An option with no value after it is left out, except the two whose absence would go unsaid.
    if (value === undefined) { if (name === 'structured-content' || name === 'after-shot' || name === 'changed') throw new OptionError(`--${name} needs a value`); continue }
    // Nothing where a value goes, as a shell variable that is not set leaves it, is no value: read as one it was
    // the default profile or helper, and for --policy no policy file at all.
    if (value === '' && SERVER_OPTIONS.includes(name)) throw new OptionError(`--${name} needs a value`)
    const used = (): void => { if (eq < 0) i++ }
    switch (name) {
      case 'text': used(); break // A literal value may itself look like a runtime option.
      case 'socket': options.socket = value; used(); break
      case 'vla-url': vla.push(...list(value)); used(); break
      case 'decision-url': decisionUrl = value; used(); break
      case 'decision-model': decisionModel = value; used(); break
      case 'decision-dialect':
        if (value !== 'systemone' && value !== 'google') throw new OptionError('--decision-dialect expects systemone or google')
        decisionDialect = value; used(); break
      case 'decision-locality':
        if (value !== 'local' && value !== 'hosted') throw new OptionError('--decision-locality expects local or hosted')
        decisionLocality = value; used(); break
      case 'decision-key-env': decisionKeyEnv = value; used(); break
      case 'decision-local-url': decisionLocalUrl = value; used(); break
      case 'decision-local-model': decisionLocalModel = value; used(); break
      case 'decision-local-key-env': decisionLocalKeyEnv = value; used(); break
      case 'decision-local-bundles': decisionLocalBundles.push(...list(value)); used(); break
      case 'cdp-url': options.cdpUrl = value; used(); break
      case 'cdp-window':
        if (!/^-?\d+$/.test(value)) throw new OptionError('--cdp-window is a window number')
        options.cdpWindow = Number(value); used(); break
      case 'policy': options.policyPath = value; used(); break
      case 'profile': options.profile = value; used(); break
      case 'caller': options.caller = value; used(); break
      case 'colour': case 'color':
        // Written here it is a mistake to refuse, not to warn about: the server would start in a colour nobody chose.
        if (!hexColour(value)) throw new OptionError('--colour takes a hex colour such as #2f6fd0')
        options.colour = value; used(); break
      case 'surface':
        // A surface that is none of these was taken, and on it the user counts as never active.
        if (!SURFACE_TARGETS.includes(value as SurfaceTarget)) throw new OptionError(`--surface is one of ${SURFACE_TARGETS.join(', ')}`)
        options.surface = value as SurfaceTarget; used(); break
      case 'audit': options.auditPath = value; used(); break
      case 'shots-file': options.shotsPath = value; used(); break
      case 'after-shot':
        // Any other word would be read as off, and a host that keeps a picture of every act would have none, unsaid.
        if (value !== 'on' && value !== 'off') throw new OptionError('--after-shot expects on or off')
        options.afterShot = value === 'on'; used(); break
      case 'changed':
        // Any other word would be read as off, and a host that asked for what changed after every call would get none, unsaid.
        if (value !== 'on' && value !== 'off') throw new OptionError('--changed expects on or off')
        options.changed = value === 'on'; used(); break
      case 'structured-content':
        // Any other word would be read as on, and a mistyped off would go on sending both copies unsaid.
        if (value !== 'on' && value !== 'off') throw new OptionError('--structured-content expects on or off')
        options.structuredContent = value === 'on'; used(); break
      default: break
    }
  }
  if (vla.length) options.vlaUrls = vla
  if (decisionUrl || decisionModel || decisionDialect || decisionLocality || decisionKeyEnv) {
    options.decision = {
      ...(decisionUrl ? { url: decisionUrl } : {}),
      ...(decisionModel ? { model: decisionModel } : {}),
      ...(decisionDialect ? { dialect: decisionDialect } : {}),
      ...(decisionLocality ? { locality: decisionLocality } : {}),
      ...(decisionKeyEnv ? { apiKeyEnv: decisionKeyEnv } : {}),
    }
  }
  if (decisionLocalUrl || decisionLocalModel || decisionLocalKeyEnv) {
    options.decisionLocal = {
      ...(decisionLocalUrl ? { url: decisionLocalUrl } : {}),
      locality: 'local',
      ...(decisionLocalModel ? { model: decisionLocalModel } : {}),
      ...(decisionLocalKeyEnv ? { apiKeyEnv: decisionLocalKeyEnv } : {}),
    }
  }
  if (decisionLocalBundles.length) options.decisionLocalBundles = decisionLocalBundles
  return options
}

/**
 * The server's own command line: its options and nothing else. One it does not take would be left out, and the
 * server would start under the default profile, policy file or helper instead of the one that was meant.
 */
export function serverOptionsFromArgv(argv: readonly string[]): RuntimeOptions {
  const names: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (!arg.startsWith('--') || arg === '--') throw new OptionError(`the server takes options only, not ${arg.length > 40 ? `${arg.slice(0, 40)}...` : arg}`)
    const eq = arg.indexOf('=')
    const name = eq > 0 ? arg.slice(2, eq) : arg.slice(2)
    names.push(name)
    if (eq > 0) continue
    const next = argv[i + 1]
    if (next === undefined && SERVER_OPTIONS.includes(name)) throw new OptionError(`--${name} needs a value`)
    // Read as the value, `--audit --socket` wrote the audit trail to a file named --socket.
    if (next?.startsWith('--') && SERVER_OPTIONS.includes(name) && SERVER_OPTIONS.includes(next.slice(2))) throw new OptionError(optionAsValue(name, next, 'the server'))
    i++
  }
  const { stray, more } = strayKeys(names, SERVER_OPTIONS)
  if (stray.length) throw new OptionError(`the server does not take ${stray.map(([name, near]) => near ? `--${name} (did you mean --${near}?)` : `--${name}`).join(', ')}${more ? ` and ${more} more` : ''}. It takes ${SERVER_OPTIONS.map(name => `--${name}`).join(', ')}`)
  return runtimeOptionsFromArgv(argv)
}

/** What `clara-screen-mcp --help` prints. */
export const SERVER_USAGE = `Usage: clara-screen-mcp [options]

Serves the Clara Screen tools to an MCP client on stdio. Each option takes a value:
${SERVER_OPTIONS.map(name => `--${name}`).join(', ')}
Run clara-screen help for what each one is.`

if (import.meta.main) {
  process.title = 'clara-screen-mcp'
  if (process.argv.includes('--help')) process.stdout.write(SERVER_USAGE + '\n')
  else Promise.resolve().then(() => createRuntime(serverOptionsFromArgv(process.argv.slice(2)))).then(runtime => serveStdio(runtime)).catch(error => {
    process.stderr.write(`clara-screen-mcp: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = error instanceof OptionError ? 2 : 1
  })
}
