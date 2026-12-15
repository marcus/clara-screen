/**
 * What an act says of a window to a caller that is not given the text of that window's accessibility tree.
 *
 * An act names what it acted on. The helper's reply has the element's role and label, the option a choice took and
 * the menu item a key went through, and a refusal says in a sentence which field is disabled, what a ref's name was
 * and is now, what covers a target. All of that is the text of the tree, which `observe.ax` decides, and an act is
 * decided by another class. A caller that may act and may not read would be told the tree one element at a time.
 * So for such a caller the session passes what the helper or a page answered, and what either refused with,
 * through here as it comes in, and writes the trail line from what remains. What the session says after that is
 * its own: its sentence for an act that was delivered and did nothing, a stop, a word of advice.
 *
 * The rule goes by what a value is. No list of keys can know what a helper, a page or a later change will add, so
 * what is not known to be safe goes:
 *
 * - A yes or a no, and a number, stay under any key: they name nothing. Everything that says how far an act got is
 *   one of the two (`sent`, `focusClick`, `typedChars`, `delivered`), so whatever reads a result or a refusal to
 *   decide what happens next has all it had.
 * - Text stays under a key that holds this tool's own words (OWN_WORD), where it is such a word: a code, a method,
 *   a reason, a ref. And under a key of the answer or of the refusal's detail itself that is kept as it is
 *   (AS_IT_IS). The helper's reply (`raw`) has fewer of those (AS_IT_IS_IN_REPLY): its keys are the helper's to name.
 * - Any other text goes, and a list or an object is gone through by the same rule. So of `acted` there remains
 *   `secure`, of what covers a target its `ref`, and of the ways a click was tried their words.
 *
 * Where something went, `axWithheld` says why, in the word an annotated look says it with (DesktopSession.legend).
 */
import { ScreenRefusal } from '../types.ts'
import { codeAndReason, codeWord, ownWords } from './act-audit.ts'

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
/** A key as a field names it. The helper's `method_used` is `methodUsed` beside it, and one list holds both. */
const fieldName = (key: string): string => key.replace(/_+([a-z0-9])/g, (_, next: string) => next.toUpperCase())

/** Keys whose text is one of this tool's own words. It stays where it is a word of that kind, and not a sentence or a name. */
const OWN_WORD: ReadonlySet<string> = new Set([
  'code', 'reason', 'helperCode', 'methodUsed', 'method', 'result', 'effect', 'basis', 'restoration', 'clipboardCode', 'fallback',
  'confirmed', 'delivery', 'opened', 'sortDirection', 'unlooked', 'grant', 'ref',
])
/**
 * Keys kept as they are, where they are a key of the answer or of a refusal's detail, and not of something inside
 * one: an element has no such key to be kept by. What the window list says to the same
 * caller: the app and the title of a window, the window that took the input, the dialog a page shows. What core
 * wrote, or took from a read or a look that asked for itself: a hint, the check after the act, the picture after
 * it, the wall in the way. Who holds a window. And the helper's fixed sentences on where the front went and on
 * how keys are written.
 */
const AS_IT_IS: ReadonlySet<string> = new Set([
  'app', 'title', 'windowTitle', 'titleAtConfirm', 'blockedBy', 'dialog', 'answered', 'holder', 'holderId',
  'hint', 'verification', 'afterShot', 'lateFocus', 'blocker', 'focusNote', 'grammar',
])
/**
 * The same for the helper's reply (`raw`), by the names its fields have. Core names the keys of an answer and of a
 * refusal's detail, so a key above is what it says there. The keys of the reply are the helper's, and of those only
 * what it is known to say of the window and of the front is kept as it is: a later helper that sent a `hint` or a
 * `title` of its own would not have it passed on by its name.
 */
const AS_IT_IS_IN_REPLY: ReadonlySet<string> = new Set(['windowTitle', 'titleAtConfirm', 'blockedBy', 'focusNote'])
/** Keys that go whole: what a choice took and what its control read after it, and a count of the bytes of a label that is not given. */
const NOT_KEPT: ReadonlySet<string> = new Set(['choice', 'labelLeft'])

/** Whether anything was left out on the way. */
interface Left { any: boolean }

/** A value as it stays under `key`, or undefined where it goes. `asItIs`: the keys kept as they are, for a key of the answer, the reply or the detail itself. */
function kept(key: string, value: unknown, left: Left, asItIs?: ReadonlySet<string>): unknown {
  if (value === undefined) return undefined
  const name = fieldName(key)
  if (NOT_KEPT.has(name)) { left.any = true; return undefined }
  if (value === null || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) return value
  if (asItIs?.has(name)) return value
  if (typeof value === 'string' && OWN_WORD.has(name) && codeWord(value) !== undefined) return value
  if (Array.isArray(value)) {
    const items = value.map(item => kept(key, item, left))
    // A list with an entry gone would not say which entry is which any more. It goes whole.
    if (!items.includes(undefined)) return items
  } else if (isObject(value)) {
    const within = entries(value, left)
    if (Object.keys(within).length || !Object.keys(value).length) return within
  }
  left.any = true
  return undefined
}

/** The entries of an answer, a reply or a refusal's detail that stay (`asItIs` given), or of something inside one. */
function entries(from: Record<string, unknown>, left: Left, asItIs?: ReadonlySet<string>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(from)) {
    const stays = kept(key, value, left, asItIs)
    if (stays !== undefined) out[key] = stays
  }
  return out
}

/** A refusal as a result carries one, and as one that was thrown is read. */
type Refused = { code: string; message: string; detail?: Record<string, unknown> | undefined }
/** What this rule reads of an act's answer by name: the method, the helper's reply and, where the act answered `ok: false`, its refusal. */
type Answer = { methodUsed: string; raw: Record<string, unknown>; error?: Refused }

/**
 * A refusal's sentence and detail for a caller that is not given the tree's text. A sentence that core wrote from
 * what the caller sent, what the policy says and who holds a lease stays whole with its detail, by the rule that
 * keeps it on the trail (act-audit.ts, OWN_WORDS). Any other can name what is on the screen: it is said as its code
 * and its reason, the detail keeps what the rule above keeps, and `axWithheld` is in it.
 */
function refusedWithout(refusal: Refused, word: string, left: Left): Refused {
  if (ownWords(refusal)) return refusal
  left.any = true
  const message = `${codeAndReason(refusal)}. What else this refusal says is withheld, since it can name what is in the window: this caller is not given the text of the window's accessibility tree (${word}).`
  return { ...refusal, message, detail: { ...entries(refusal.detail ?? {}, { any: false }, AS_IT_IS), axWithheld: word } }
}

/**
 * An act's answer for a caller that is not given the text of the window's tree. `word` says why not, as
 * `axWithheld` on a look does. What the helper said of the element is gone from the named fields and from `raw`
 * alike, and an error the answer carries (the refusal of a reply that was lost) is held to the rule for a refusal.
 * The word is on the answer where something went, and only there: an act that named nothing has nothing withheld.
 */
export function withoutTreeText<T extends Answer>(result: T, word: string): T {
  const left: Left = { any: false }
  const { error, raw, ...named } = result
  const said = entries(named, left, AS_IT_IS)
  const held: Answer & Record<string, unknown> = {
    ...said,
    // The method is one of this tool's words. Text that is no such word is not passed on as one.
    methodUsed: typeof said.methodUsed === 'string' ? said.methodUsed : 'unknown',
    ...(error ? { error: refusedWithout(error, word, left) } : {}),
    raw: entries(raw, left, AS_IT_IS_IN_REPLY),
  }
  // The answer that came, less what went: every field that stays is one it had, so it is still an answer of its kind.
  return (left.any ? { ...held, axWithheld: word } : held) as unknown as T
}

/**
 * What an act threw, for its caller: as it came where the caller is given the tree's text (no `word`), where it is
 * no refusal, and where its sentence is core's own. Else the refusal with its sentence and detail held to the rule.
 * Its code, whether it can be sent again and whether input went out are what they were.
 */
export function refusalWithoutTreeText(error: unknown, word: string | undefined): unknown {
  if (!word || !(error instanceof ScreenRefusal) || ownWords(error)) return error
  const held = refusedWithout(error, word, { any: false })
  return new ScreenRefusal(error.code, held.message, {
    ...(error.retryable !== undefined ? { retryable: error.retryable } : {}),
    ...(error.sent !== undefined ? { sent: error.sent } : {}),
    ...(held.detail ? { detail: held.detail } : {}),
  })
}
