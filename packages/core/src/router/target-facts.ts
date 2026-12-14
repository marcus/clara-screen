import { HelperClient } from '../capabilities/helper-port.ts'
import type { HelperReply } from '../capabilities/helper-port.ts'
import type { ActRequest, ActTarget } from '../capabilities/types.ts'
import type { ElementFacts, TargetFacts } from '../policy/types.ts'
import { ScreenRefusal } from '../types.ts'
import type { WindowInfo } from '../types.ts'

function unavailable(): never {
  throw new ScreenRefusal('policy_denied', 'Live target facts are unavailable')
}

/**
 * Text that reads like a URL or a path. Target facts refuse it. An audit line leaves it out as well, along with
 * more that this test lets through (act-audit.ts): widening it here would refuse acts a guarded session takes today.
 *
 * A host with a path is a word with a dot inside it and a slash after. The word is read as its first character,
 * what follows up to the next dot, that dot, and the rest, which is one way to split it. "Anything, a dot,
 * anything" says the same and has a way for every dot, so a long dotted word took the square of its length.
 */
export const URL_LIKE = /:\/\/|(?:^|\s)(?:[^\s/][^\s/.]*\.[^\s/]+)?\/\S/

function field(value: unknown): string {
  if (typeof value !== 'string' || value.length > 512 || URL_LIKE.test(value)) unavailable()
  return value
}

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

/**
 * The option of a choose, as the host is shown it: the caller's own words. They are not read from the screen, so
 * nothing in them is taken for a URL or a path, and nothing is split: "a.m./p.m." is an option like any other. One
 * line, no longer than the helper takes.
 */
export function optionText(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new ScreenRefusal('bad_request', 'choose needs text: the option to choose, as the list writes it')
  const long = new TextEncoder().encode(value).length > 800 || [...graphemes.segment(value)].length > 200
  if (long || /[\n\r\t\v\f\x85\p{Zl}\p{Zp}]/u.test(value)) {
    throw new ScreenRefusal('bad_request', "choose takes one option's text: one line, at most 200 characters and 800 bytes")
  }
  return value
}

/** The helper's own spelling of an action name, so `Choose` and `choose` are one verb here as they are there. */
export const chooses = (request: { act?: unknown; name?: unknown }): boolean => request.act === 'action' && typeof request.name === 'string' && request.name.toLowerCase().replace(/[- ]/g, '_') === 'choose'

function names(value: unknown): readonly string[] {
  if (!Array.isArray(value) || !value.length || value.length > 16) unavailable()
  return Object.freeze(value.map(field))
}

/**
 * An element as the helper described it. `offscreen` is kept as the helper said it, yes or no, because the helper
 * holds the act to it (see `unchanged`); a host is told the yes alone (`told`).
 */
type Described = Omit<ElementFacts, 'offscreen'> & { offscreen?: boolean }

// Rebuild from an allowlist. Helper envelopes, AX values and raw URLs never cross this boundary.
function element(raw: HelperReply, target?: ActTarget): Described {
  if (!raw || typeof raw !== 'object') unavailable()
  if (target && 'ref' in target && raw.ref !== target.ref) unavailable()
  if (target || raw.role !== undefined) {
    if (!field(raw.role) || typeof raw.secure !== 'boolean') unavailable()
    field(raw.label)
    if (raw.secure && (raw.label || raw.pointLabels !== undefined)) unavailable()
  }
  if (['AXMenuItem', 'AXMenuBarItem'].includes(raw.role) && !raw.menuPath) unavailable()
  return Object.freeze({
    ...(raw.role ? { role: raw.role, label: raw.label, secure: raw.secure } : {}),
    ...(raw.ref !== undefined ? { ref: field(raw.ref) } : {}),
    ...(raw.pointLabels !== undefined ? { pointLabels: names(raw.pointLabels) } : {}),
    ...(raw.menuPath !== undefined ? { menuPath: names(raw.menuPath) } : {}),
    ...(typeof raw.offscreen === 'boolean' ? { offscreen: raw.offscreen } : {}),
  })
}

/** What a host is told of an element: out of view is said, and in view is what saying nothing means. */
function told<T extends Described>(facts: T): Omit<T, 'offscreen'> & { offscreen?: true } {
  const { offscreen, ...rest } = facts
  return { ...rest, ...(offscreen === true ? { offscreen: true as const } : {}) }
}

/**
 * Whether the target is still the one that was approved: the facts read now against the facts the host was shown,
 * equal but for `offscreen`, which is held one way. Approved in view, the act is not sent to an element that has
 * since left the view, since nobody was told. Approved out of view, it goes wherever the element is now: a person
 * who scrolled to look at it before answering has not undone the answer. The helper holds the act the same way
 * (Runner.unchanged).
 */
function unchanged(now: Described & { destination?: Described }, then: Described & { destination?: Described }): boolean {
  const left = (a: Described | undefined, b: Described | undefined): boolean => a?.offscreen === true && b?.offscreen === false
  if (left(now, then) || left(now.destination, then.destination)) return false
  const bare = ({ offscreen, ...rest }: Described & { destination?: Described }): unknown => {
    if (!rest.destination) return rest
    const { offscreen: _, ...end } = rest.destination
    return { ...rest, destination: end }
  }
  return JSON.stringify(bare(now)) === JSON.stringify(bare(then))
}

async function read(helper: HelperClient, info: WindowInfo, request: ActRequest) {
  const { window, act, target, to, path, generation, method, mods, keys, text, name } = request
  if (window !== info.window || !info.pid || window < 0) unavailable()
  const destination = path?.at(-1) ?? to
  let raw: HelperReply
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const timeout = new Promise<never>((_, reject) => { timer = setTimeout(reject, 2500) })
    raw = await Promise.race([timeout, helper.request('describe', {
      window, act, target, to: destination, generation, method, mods, name,
      expected_pid: info.pid, expected_bundle: info.bundle ?? '',
      ...(act === 'keys' ? { keys, ...(keys === undefined ? { text } : {}) } : {}),
      // The option is part of what is approved, so the helper checks it with the target. Typed text never goes.
      ...(chooses(request) ? { text } : {}),
    }, 2500)])
  } catch (error) {
    if (error instanceof ScreenRefusal && ['stale_ref', 'stale_generation', 'hidden_app'].includes(error.code)) {
      throw new ScreenRefusal(error.code, 'The target is no longer available')
    }
    unavailable()
  } finally { clearTimeout(timer) }
  if (!raw || raw.ok === false || raw.cached || raw.timed_out || raw.truncated || raw.window !== window ||
      raw.pid !== info.pid || raw.bundle !== (info.bundle ?? '') || !Number.isSafeInteger(raw.generation) || raw.generation < 1) unavailable()
  if (generation !== undefined && generation !== raw.generation) throw new ScreenRefusal('stale_generation', 'Window generation changed')
  if (act === 'type' && !raw.role) unavailable()
  if (raw.browserHost !== undefined && !/^(?:[a-z0-9.-]+|\[[a-f0-9:]+\])$/i.test(field(raw.browserHost))) unavailable()
  return {
    window, pid: info.pid, bundle: raw.bundle as string, generation: raw.generation as number, title: field(raw.title),
    ...element(raw, target),
    ...(raw.browserHost !== undefined ? { browserHost: field(raw.browserHost) } : {}),
    ...(destination ? { destination: element(raw.destination, destination) } : {}),
    ...(act === 'keys' ? { keys: names(raw.keys) } : {}),
  }
}

export async function pinAction(helper: HelperClient, info: WindowInfo, request: ActRequest, authorize: (facts: TargetFacts) => Promise<void>) {
  const { act, text, name, method } = request
  // What a dropdown is brought to is the act, the way a menu path is: the host sees it, and nothing is read for a request without one.
  const option = chooses(request) ? optionText(text) : undefined
  const before = await read(helper, info, request)
  const { pid, destination, ...target } = before
  await authorize(Object.freeze({
    ...told(target), ...(destination ? { destination: Object.freeze(told(destination)) } : {}), act, method: method ?? 'auto',
    ...(act === 'action' ? { action: field(name) } : {}),
    ...(option !== undefined ? { option } : {}),
    ...(act === 'type' || act === 'set_value' ? {
      textLength: text?.length ?? 0, hasNewline: /[\r\n\u2028\u2029]/.test(text ?? ''), confirm: !!request.confirm,
    } : {}),
  }))
  const after = await read(helper, info, request)
  if (before.generation !== after.generation) throw new ScreenRefusal('stale_generation', 'Window changed during approval')
  if (!unchanged(after, before)) throw new ScreenRefusal('stale_ref', 'Target changed during approval')
  return { generation: before.generation, expected_facts: before }
}

/** Per intent, so simultaneous callers cannot share an approval or replace each other's guard. */
export function guardedHelper(helper: HelperClient, info: WindowInfo, authorize: (facts: TargetFacts) => Promise<void>): HelperClient {
  class GuardedHelper extends HelperClient {
    protected override async prepareAct(input: ActRequest): Promise<ActRequest> {
      // Resolve the method an older helper can use before describing it to the approver.
      const request = await super.prepareAct(structuredClone(input))
      const pin = await pinAction(helper, info, request, authorize)
      return { ...request, ...pin }
    }
  }
  const scoped = new GuardedHelper(helper.port, { systemChrome: helper.systemChrome })
  scoped.hiddenBundles = helper.hiddenBundles
  scoped.visibleBundles = helper.visibleBundles
  scoped.keepLease = helper.keepLease
  return scoped
}
