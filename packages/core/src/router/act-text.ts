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
 *
 * A JavaScript dialog on a page has a part of the rule to itself, for an act and for every other call that tells
 * of one (the window list, an intent, a call to the page, a caller that leaves). What the dialog says, and what a
 * prompt came filled with, are the page's words. Its kind is one of this tool's four, and that it is open is what a
 * caller needs to answer it or to leave it. So a caller that is not given the page's text is told the kind and
 * `axWithheld` (dialogWithout), and a refusal that a dialog gave rise to is said in a sentence written here from
 * its code, its reason and the kind (dialogSaid). Nothing is made by cutting the page's words out of a sentence
 * that had them: no cut can be known to have left none.
 */
import { ScreenRefusal } from '../types.ts'
import type { DialogTold, PageDialog } from '../types.ts'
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
 * caller: the app and the title of a window, the window that took the input. What core
 * wrote, or took from a read or a look that asked for itself: a hint, the check after the act, the picture after
 * it, the wall in the way. Who holds a window. And the helper's fixed sentences on where the front went and on
 * how keys are written. A dialog a page shows, and one an act answered, are not kept as they are: they are told by
 * their kind (DIALOG_KEYS).
 */
const AS_IT_IS: ReadonlySet<string> = new Set([
  'app', 'title', 'windowTitle', 'titleAtConfirm', 'blockedBy', 'holder', 'holderId',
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

/** The kinds of JavaScript dialog. A kind is this tool's own word, and nothing else of a dialog is. */
const DIALOG_KINDS: readonly string[] = ['alert', 'confirm', 'prompt', 'beforeunload'] satisfies readonly PageDialog['type'][]
/** The keys of an answer and of a refusal's detail that hold a dialog: the one the page shows, and the one an act answered. */
const DIALOG_KEYS = ['dialog', 'answered'] as const
const isDialog = (value: unknown): value is Pick<PageDialog, 'type'> => isObject(value) && typeof value.type === 'string' && DIALOG_KINDS.includes(value.type)

/**
 * A page's JavaScript dialog for a caller that is not given the text of the page: that it is open, its kind, and
 * in `axWithheld` why its words are not there (the word an act's answer says it with). Made from the kind and from
 * nothing else the dialog has, so a field that a dialog is given later is not passed on by it.
 */
export function dialogWithout(dialog: Pick<PageDialog, 'type'>, word: string): DialogTold {
  return { type: dialog.type, axWithheld: word }
}

/** A dialog under one of DIALOG_KEYS for such a caller, with the caller's own answer to it (`accepted`) where it has one. Nothing for what is no dialog. */
function dialogKept(value: unknown, word: string): (DialogTold & { accepted?: boolean }) | undefined {
  const accepted = isObject(value) ? value.accepted : undefined
  return isDialog(value) ? { ...dialogWithout(value, word), ...(typeof accepted === 'boolean' ? { accepted } : {}) } : undefined
}

/** Whether a refusal is one that a JavaScript dialog gave rise to: the page's own `dialog_open`, or any that has a dialog in its detail. */
const ofDialog = (refusal: Refused): boolean => refusal.code === 'dialog_open' || (isObject(refusal.detail) && isObject(refusal.detail.dialog))
/** The same, of anything that was thrown. */
export const isDialogRefusal = (error: unknown): error is ScreenRefusal => error instanceof ScreenRefusal && ofDialog(error)

/** The answers a dialog of a kind takes, as a refusal names them. */
const answersTo = (kind: PageDialog['type'] | undefined): string =>
  kind === 'beforeunload' ? 'accept to leave the page or dismiss to stay on it' : `accept or dismiss${kind === 'prompt' ? ', and text to fill it in' : ''}`

/**
 * The sentence of a refusal that a JavaScript dialog gave rise to, for a caller that is not given the page's text.
 * It is written from the refusal's code, its reason and the kind of the dialog, each one of this tool's own words,
 * and from nothing the refusal said: the sentence that was thrown may quote the dialog. It says what the code and
 * the reason stand for (what is open, whether anything was answered, whether input had gone out), the way on, and
 * that the dialog's words are withheld. A refusal whose code and reason are not known here says that much less:
 * what it is about, and that the rest of it is withheld too.
 */
function dialogSaid(refusal: Refused, kind: PageDialog['type'] | undefined, word: string): string {
  const reason = isObject(refusal.detail) ? refusal.detail.reason : undefined
  const a = `a JavaScript ${kind ?? 'dialog'}`
  const why = `this caller is not given the text of the window's accessibility tree (${word})`
  const said = refusal.code === 'dialog_open'
    ? `The page is showing ${a}, and nothing else reaches the page until it is answered: act dialog with name ${answersTo(kind)}.${reason === 'delivery_unknown'
      ? ' It opened part-way through this call, which is not one to send again whole: detail says what went out before it, and the rest was not sent. Answer the dialog, then check the page before anything is sent again.' : ''}`
    : reason === 'dialog_changed' ? `Nothing was answered: the page shows ${a} now, which is not the dialog, or not the kind, that this answer was for. An answer to the one it shows is an act dialog of its own, with name ${answersTo(kind)}.`
    : reason === 'no_dialog' ? `Nothing was answered now: the dialog this answer was for, ${a}, was no longer open. It was answered before this answer arrived, by an earlier answer whose reply was lost or by a person in the browser window, and the page is not held by it.`
    : undefined
  return said ? `${codeAndReason(refusal)}. ${said} What the dialog says is withheld: ${why}.`
    : `${codeAndReason(refusal)}. This refusal is about ${a} on the page. What else it says is withheld, and so is what the dialog says: ${why}.`
}

/**
 * A refusal that a JavaScript dialog gave rise to, for such a caller: its sentence written from the kind
 * (dialogSaid), the dialog in its detail told by its kind, the rest of the detail held to the rule above, and
 * `axWithheld` in it. Its code, and whether it can be sent again, are what they were.
 */
function dialogRefused<T extends Refused>(refusal: T, word: string): T {
  const { dialog, ...rest }: Record<string, unknown> = refusal.detail ?? {}
  const told = dialogKept(dialog, word)
  return { ...refusal, message: dialogSaid(refusal, told?.type, word), detail: { ...entries(rest, { any: false }, AS_IT_IS), ...(told ? { dialog: told } : {}), axWithheld: word } }
}

/**
 * A refusal's sentence and detail for a caller that is not given the tree's text. A sentence that core wrote from
 * what the caller sent, what the policy says and who holds a lease stays whole with its detail, by the rule that
 * keeps it on the trail (act-audit.ts, OWN_WORDS). Any other can name what is on the screen: it is said as its code
 * and its reason, the detail keeps what the rule above keeps, and `axWithheld` is in it.
 */
function refusedWithout(refusal: Refused, word: string, left: Left): Refused {
  // One that a dialog gave rise to is said from the dialog's kind, whatever its sentence was.
  if (ofDialog(refusal)) { left.any = true; return dialogRefused(refusal, word) }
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
  const given: Record<string, unknown> = named
  const said = entries(given, left, AS_IT_IS)
  // The dialog the page shows after the act, and the one the act answered: its kind, and not what it says, which
  // the walk above has left out and counted as left out.
  for (const key of DIALOG_KEYS) {
    const told = dialogKept(given[key], word)
    if (told) said[key] = told
  }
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
  if (!word || !(error instanceof ScreenRefusal) || (ownWords(error) && !ofDialog(error))) return error
  const held = refusedWithout(error, word, { any: false })
  return new ScreenRefusal(error.code, held.message, {
    ...(error.retryable !== undefined ? { retryable: error.retryable } : {}),
    ...(error.sent !== undefined ? { sent: error.sent } : {}),
    ...(error.expected !== undefined ? { expected: error.expected } : {}),
    ...(held.detail ? { detail: held.detail } : {}),
  })
}

/**
 * What a call that is not an act threw, for its caller: a call to a page by its method, a look at a page, a
 * pointer model on one. Where a JavaScript dialog gave rise to it and the caller is not given the page's text
 * (`word`), it is said from the dialog's kind and its detail is held to the rule above, as an act's refusal of
 * that kind is. These calls name no element, so a refusal that no dialog gave rise to is passed on as it came.
 */
export function refusalWithoutDialogWords(error: unknown, word: string | undefined): unknown {
  if (!word || !isDialogRefusal(error)) return error
  const held = dialogRefused(error, word)
  return new ScreenRefusal(error.code, held.message, {
    ...(error.retryable !== undefined ? { retryable: error.retryable } : {}),
    ...(error.sent !== undefined ? { sent: error.sent } : {}),
    ...(error.expected !== undefined ? { expected: error.expected } : {}),
    ...(held.detail ? { detail: held.detail } : {}),
  })
}

/** The same for a refusal that an answer carries (an intent's `error`): as it is, unless a dialog gave rise to it. */
export function refusedWithoutDialogWords<T extends Refused>(refusal: T, word: string): T {
  return ofDialog(refusal) ? dialogRefused(refusal, word) : refusal
}

/**
 * The same for one attempt of an intent, which keeps a refusal's code and sentence and not its detail: a route that
 * a dialog ended says so from the kind of the dialog the page shows (`kind`), or of none where that is not known.
 */
export function attemptWithoutDialogWords<T extends { code?: string; message?: string }>(attempt: T, kind: PageDialog['type'] | undefined, word: string): T {
  return attempt.code === 'dialog_open' ? { ...attempt, message: dialogSaid({ code: attempt.code, message: '' }, kind, word) } : attempt
}
